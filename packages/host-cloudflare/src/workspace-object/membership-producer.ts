import {
  addDuration,
  DUE_RETRY,
  type Instant,
  instant,
  RoleBindings,
  type StorageTransaction,
  type StoredEvent,
  Topology,
} from "@politburo/core";
import type { DurableObjectStorageAdapter } from "../durable-object-storage/durable-object-storage.ts";
import { askInTransaction, WAKE_RETRY_KEY } from "../object-wake/object-wake.ts";
import { type WorkspaceId, workspaceId } from "../workspace-id/workspace-id.ts";
import { type MembershipReport, readMembership } from "./membership-report.ts";

// Host-owned work shares the durable alarm and due table. The core leaves
// unfamiliar kinds alone, including when it is too old to send reports.
const MARK = "kind='membership' AND stream_id='workspace'";

async function schedule(tx: StorageTransaction, workspace: WorkspaceId, revision: number, now: Instant) {
  await tx.exec(
    `INSERT INTO membership_report (only,workspace,scheduled_revision) VALUES (1,?,?)
    ON CONFLICT(only) DO UPDATE SET scheduled_revision=excluded.scheduled_revision`,
    [workspace, revision],
  );
  await markDue(tx, now);
}

async function markDue(tx: StorageTransaction, now: Instant) {
  await tx.exec(
    `INSERT INTO due(kind,stream_id,due_at) VALUES ('membership','workspace',?)
    ON CONFLICT(kind,stream_id) DO UPDATE SET due_at=excluded.due_at`,
    [now],
  );
}

/** Includes policy events on first apply and reassignments on takeover. */
export async function markMembership(
  tx: StorageTransaction,
  native: DurableObjectTransaction,
  workspace: WorkspaceId | undefined,
  events: readonly StoredEvent[],
): Promise<void> {
  const change = events.findLast((event) => event.stream.kind === RoleBindings.streamKind);
  if (!change) return;
  if (workspace) await schedule(tx, workspace, change.sequence, change.recordedAt);
  else {
    // An unnamed object may use only the identity a named open already kept.
    await tx.exec("UPDATE membership_report SET scheduled_revision=? WHERE only=1", [change.sequence]);
    await markDue(tx, change.recordedAt);
  }
  await askInTransaction(native, change.recordedAt);
}

/** Catch an applied workspace predating reports or changed by an earlier binary. */
export async function reconcileMembership(
  storage: DurableObjectStorageAdapter,
  named: WorkspaceId | undefined,
  now: Instant,
  alarm: boolean,
): Promise<void> {
  await storage.transaction(async (tx, native) => {
    const workspace = named ?? (await retainedWorkspace(tx));
    if (!workspace) return;
    // Seek the next stream id, then its last version in the unique
    // (stream_kind, stream_id, stream_version) index. Sequence is the rowid.
    // Grouping by stream or taking MAX over the kind reads every role event.
    const [row] = await tx.query(
      `WITH RECURSIVE roles(id) AS (
         SELECT MIN(stream_id) FROM events WHERE stream_kind=?1
         UNION ALL
         SELECT (SELECT MIN(stream_id) FROM events WHERE stream_kind=?1 AND stream_id>roles.id)
         FROM roles WHERE id IS NOT NULL
       )
       SELECT (SELECT scheduled_revision FROM membership_report WHERE only=1) AS scheduled,
              (SELECT due_at FROM due WHERE ${MARK}) AS due_at,
              COALESCE(MAX((SELECT sequence FROM events WHERE stream_kind=?1 AND stream_id=roles.id
                ORDER BY stream_version DESC LIMIT 1)),0) AS revision
       FROM roles WHERE id IS NOT NULL
       HAVING EXISTS (SELECT 1 FROM events WHERE stream_kind=?2)`,
      [RoleBindings.streamKind, Topology.streamKind],
    );
    if (!row) return;
    if (typeof row.revision !== "number" || !Number.isSafeInteger(row.revision) || row.revision < 0)
      throw new Error("Invalid membership revision");
    if (typeof row.scheduled === "number" && row.scheduled >= row.revision) {
      // A previous binary may have spent the wake without knowing this
      // kind of work. Preserve any backoff and leave settled opens alone.
      if (!alarm && row.due_at !== null) {
        // During delivery, spend has already armed a safety retry. Asking
        // for the old time here would survive settle, even after success.
        if ((await native.get(WAKE_RETRY_KEY)) === undefined || (await native.getAlarm()) === null)
          await askInTransaction(native, dueTime(row.due_at));
      }
      return;
    }
    await schedule(tx, workspace, row.revision, now);
    // The current alarm will read the mark itself. Asking it again here
    // would leave a spurious wake even after a successful acknowledgement.
    if (!alarm) await askInTransaction(native, now);
  });
}

async function retainedWorkspace(tx: StorageTransaction) {
  const [row] = await tx.query("SELECT workspace FROM membership_report WHERE only=1", []);
  return validWorkspace(row?.workspace);
}

function validWorkspace(value: unknown) {
  const parsed = typeof value === "string" ? workspaceId(value) : undefined;
  return parsed?.ok ? parsed.value : undefined;
}

function dueTime(value: unknown) {
  const at = typeof value === "number" ? instant(value) : undefined;
  if (!at?.ok) throw new Error("Invalid membership due time");
  return at.value;
}

async function pending(tx: StorageTransaction) {
  const [row] = await tx.query(
    `SELECT due_at,workspace,scheduled_revision FROM due LEFT JOIN membership_report ON only=1 WHERE ${MARK}`,
    [],
  );
  if (!row) return undefined;
  return { at: dueTime(row.due_at), revision: row.scheduled_revision, workspace: validWorkspace(row.workspace) };
}

/** The directory can fail or answer late. No local transaction spans its call. */
export async function sendMembership(
  storage: DurableObjectStorageAdapter,
  now: Instant,
  send: (report: MembershipReport) => Promise<number>,
): Promise<void> {
  const attempt = await storage.transaction(async (tx, native) => {
    const mark = await pending(tx);
    if (!mark) return;
    if (mark.at > now) {
      await askInTransaction(native, mark.at);
      return;
    }
    const report = mark.workspace === undefined ? undefined : await readMembership(tx, mark.workspace);
    return { mark, report };
  });
  if (!attempt) return;
  const { mark, report } = attempt;
  let acknowledged = false;
  if (report && report.revision === mark.revision) {
    // Timeout cannot cancel an RPC. Only the race winner can acknowledge
    // this attempt, so a late answer never touches a subsequent mark.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 2_000);
      });
      acknowledged = (await Promise.race([send(report), timeout])) === report.revision;
    } catch {
      // An unavailable directory and a lost answer both leave work due.
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  await storage.transaction(async (tx, native) => {
    const current = await pending(tx);
    if (!current) return;
    if (current.revision !== mark.revision || current.at !== mark.at) {
      await askInTransaction(native, current.at);
      return;
    }
    if (acknowledged) {
      await tx.exec(`DELETE FROM due WHERE ${MARK}`, []);
    } else {
      const retry = addDuration(now, DUE_RETRY);
      await tx.exec(`UPDATE due SET due_at=? WHERE ${MARK}`, [retry]);
      await askInTransaction(native, retry);
    }
  });
}
