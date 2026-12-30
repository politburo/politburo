import { z } from "zod";
import type { Issuer } from "../enrolment-code/enrolment-code.ts";
import type { Host } from "../host/host.ts";
import type { EventBody } from "../model/model.ts";
import { load } from "../model/model.ts";
import type { PositionId } from "../position-id/position-id.ts";
import type { Projector } from "../projection/projection.ts";
import { err, ok, type Result } from "../result/result.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import { mayDirect, StandingInvite } from "../standing-invite/standing-invite.ts";
import {
  type StandingInviteEvent,
  type StandingInviteTarget,
  storedStandingInviteCovers,
} from "../standing-invite/standing-invite-events.ts";
import { type StandingInviteId, standingInviteId } from "../standing-invite-id/standing-invite-id.ts";
import type { StorageRow, StorageTransaction } from "../storage/storage.ts";
import { type Instant, storedInstant } from "../time/time.ts";
import { Topology } from "../topology/topology.ts";
import { storedRoleName, storedTeamPath, storedTopologyName } from "../topology-document/topology-document.ts";
import type { TopologyName } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// The owner's list of standing invites: every invite a topology was issued,
// in the order they were issued, each with what its issue recorded, when it
// last bound a session, how many sessions it bound, when its owner revoked it
// and when a later invite replaced it.
// A query model over standing invite streams alone; whether a `direct` grant
// refuses an invite's joins is judged at read time, against the topology as
// it stands then and, for an invite of one position, the position list's
// row of it. No decision reads it, and it never holds an invite's text,
// which is computed from its id under the credential key and kept nowhere.

/** The most invites one read of the list returns. */
export const STANDING_INVITE_LIST_PAGE_MAX = 100;

/** One standing invite as the owner's list gives it. */
export type StandingInviteListEntry = {
  /** The log sequence number of the invite's `StandingInviteIssued`: a read after it returns the invites that follow. */
  readonly cursor: number;
  readonly invite: StandingInviteId;
  readonly topology: TopologyName;
  readonly covers: StandingInviteTarget;
  readonly issuedAt: Instant;
  readonly issuedBy: string;
  readonly expiresAt: Instant;
  /** How many sessions it bound. */
  readonly joins: number;
  /** When it last bound a session; absent while it has bound none. */
  readonly lastJoinedAt?: Instant;
  /**
   * When an owner revoked it; absent while none has. A replacement is not an
   * owner's revoke, and may follow one.
   */
  readonly revokedAt?: Instant;
  /** When the issue of a later invite replaced it, and which; absent while none has. */
  readonly replaced?: { readonly at: Instant; readonly by: StandingInviteId };
  /**
   * Present when the role it covers holds a `direct` grant in the topology as
   * it stands and the invite was not issued with the owner's word that it
   * may cover one, so a join the invite would otherwise admit is refused. It
   * stands beside `revokedAt`, `replaced` and an expiry that has passed,
   * which a join is refused for first.
   */
  readonly refused?: "direct_not_allowed";
};

/** One read of the list: `topology`'s invites from the cursor `after`, at most `limit`. */
export type StandingInviteListRead = {
  readonly topology: TopologyName;
  readonly after: number;
  readonly limit: number;
};

/** One read of the list: the invites after the cursor given, the cursor to read the next page from, and whether more follow. */
export type StandingInviteListPage = {
  readonly entries: readonly StandingInviteListEntry[];
  readonly next: number;
  readonly more: boolean;
};

/**
 * Keeps the `standing_invites` table: one row per invite issued, keyed by
 * the log sequence number of its issue. A join adds one to its count and
 * sets its last join; an owner's revoke sets when, and a replacement when
 * and by which invite. Version 2 tells the two apart (#493): version 1 kept
 * a replacement's time as `revoked_at`, so the table is rebuilt from the log.
 */
export const standingInviteListProjector: Projector<EventBody<StandingInviteEvent>> = {
  name: "standing_invites",
  version: 2,
  source: StandingInvite,
  tables: ["standing_invites"],
  async project(tx, event) {
    switch (event.type) {
      case "StandingInviteIssued": {
        const { topology, covers, expiresAt, issuedBy } = event.payload;
        const row = {
          sequence: event.sequence,
          invite: event.stream.id,
          topology,
          covers: JSON.stringify(covers),
          expires_at: expiresAt,
          issued_at: event.recordedAt,
          issued_by: issuedBy.id,
          last_joined_at: null,
          joins: 0,
          revoked_at: null,
          replaced_at: null,
          replaced_by: null,
        } satisfies Readonly<Record<Column, string | number | null>>;
        // Through the reader's parser first, so no row is written that could not be read.
        parseRow(row);
        await tx.exec(
          `INSERT INTO standing_invites (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map(() => "?").join(", ")})`,
          COLUMNS.map((column) => row[column]),
        );
        return;
      }
      case "StandingInviteRedeemed":
        storedInstant.parse(event.recordedAt);
        await tx.exec("UPDATE standing_invites SET joins = joins + 1, last_joined_at = ? WHERE invite = ?", [
          event.recordedAt,
          event.stream.id,
        ]);
        return;
      case "StandingInviteRevoked":
        storedInstant.parse(event.recordedAt);
        if (event.payload.replacedBy === undefined) {
          await tx.exec("UPDATE standing_invites SET revoked_at = ? WHERE invite = ?", [
            event.recordedAt,
            event.stream.id,
          ]);
          return;
        }
        await tx.exec("UPDATE standing_invites SET replaced_at = ?, replaced_by = ? WHERE invite = ?", [
          event.recordedAt,
          event.payload.replacedBy,
          event.stream.id,
        ]);
        return;
      default:
        return unreachable(event);
    }
  },
};

/**
 * The invites of `topology` after `after`, in the order they were issued, at
 * most `limit`. Start at 0, then pass the page's `next` while `more` is true.
 *
 * Throws when `after` is not an integer of zero or more, or `limit` is not an
 * integer from 1 to {@link STANDING_INVITE_LIST_PAGE_MAX}: the operation that
 * reads the list parses what its caller asked for first. Throws on a row that
 * does not parse: only the list's projector writes the table.
 */
export async function readStandingInviteList(
  tx: StorageTransaction,
  read: StandingInviteListRead,
): Promise<StandingInviteListPage> {
  const { topology, after, limit } = read;
  if (!Number.isSafeInteger(after) || after < 0) {
    throw new RangeError(`Standing invite list cursor out of range: after ${after}`);
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > STANDING_INVITE_LIST_PAGE_MAX) {
    throw new RangeError(
      `Standing invite list limit out of range: ${limit}, not 1 to ${STANDING_INVITE_LIST_PAGE_MAX}`,
    );
  }
  // One more than the page, to tell whether more follow it.
  const rows = await tx.query(
    `SELECT ${COLUMNS.join(", ")} FROM standing_invites WHERE topology = ? AND sequence > ? ORDER BY sequence LIMIT ?`,
    [topology, after, limit + 1],
  );
  const page = rows.slice(0, limit).map(parseRow);
  const { model: applied } = await load(tx, Topology, topology);
  const entries: StandingInviteListEntry[] = [];
  // One after another: calls on one storage transaction are never made together.
  for (const entry of page) {
    const held = await coveredRole(tx, entry.covers);
    const refused = entry.covers.direct === "not_allowed" && mayDirect(applied, held);
    entries.push(refused ? { ...entry, refused: "direct_not_allowed" } : entry);
  }
  return { entries, next: entries.at(-1)?.cursor ?? after, more: rows.length > limit };
}

/**
 * The role an invite covers: its own for a role or group (the group key ends
 * with the entry name after the team path), and for one position
 * that position's, which the position list holds while the position has a
 * row. A position retired with no session has none, and so no role to judge.
 */
async function coveredRole(
  tx: StorageTransaction,
  covers: StandingInviteTarget,
): Promise<
  { readonly team: z.output<typeof storedTeamPath>; readonly role: z.output<typeof storedRoleName> } | undefined
> {
  if (covers.kind === "role") return covers;
  if (covers.kind === "group")
    return { team: storedTeamPath.parse(covers.group.slice(0, covers.group.lastIndexOf("/"))), role: covers.role };
  return positionRole(tx, covers.position);
}

async function positionRole(tx: StorageTransaction, position: PositionId) {
  const [row] = await tx.query("SELECT team, role FROM position_list WHERE position_id = ?", [position]);
  if (row === undefined) return undefined;
  return z.strictObject({ team: storedTeamPath, role: storedRoleName }).parse(row);
}

const COLUMNS = [
  "sequence",
  "invite",
  "topology",
  "covers",
  "expires_at",
  "issued_at",
  "issued_by",
  "last_joined_at",
  "joins",
  "revoked_at",
  "replaced_at",
  "replaced_by",
] as const;

type Column = (typeof COLUMNS)[number];

const standingInviteRow = z.strictObject({
  sequence: z.int().min(1),
  invite: z.string().transform((input, context) => {
    const made = standingInviteId(input);
    if (made.ok) return made.value;
    context.issues.push({ code: "custom", input, message: made.error.code });
    return z.NEVER;
  }),
  topology: storedTopologyName,
  covers: z.string().transform((input, context) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(input);
    } catch {
      context.issues.push({ code: "custom", input, message: "covers is not JSON" });
      return z.NEVER;
    }
    const covers = storedStandingInviteCovers.safeParse(parsed);
    if (covers.success) return covers.data;
    context.issues.push({ code: "custom", input, message: z.prettifyError(covers.error) });
    return z.NEVER;
  }),
  expires_at: storedInstant,
  issued_at: storedInstant,
  issued_by: z.string().min(1),
  last_joined_at: z.union([z.null(), storedInstant]),
  joins: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
  revoked_at: z.union([z.null(), storedInstant]),
  replaced_at: z.union([z.null(), storedInstant]),
  replaced_by: z.union([z.null(), z.string()]).transform((input, context) => {
    if (input === null) return null;
    const made = standingInviteId(input);
    if (made.ok) return made.value;
    context.issues.push({ code: "custom", input, message: made.error.code });
    return z.NEVER;
  }),
});

function parseRow(row: StorageRow): StandingInviteListEntry {
  const parsed = standingInviteRow.safeParse(row);
  if (!parsed.success) throw new Error(`A standing invite list row does not parse:\n${z.prettifyError(parsed.error)}`);
  const columns = parsed.data;
  return {
    cursor: columns.sequence,
    invite: columns.invite,
    topology: columns.topology,
    covers: columns.covers,
    issuedAt: columns.issued_at,
    issuedBy: columns.issued_by,
    expiresAt: columns.expires_at,
    joins: columns.joins,
    ...(columns.last_joined_at === null ? {} : { lastJoinedAt: columns.last_joined_at }),
    ...(columns.revoked_at === null ? {} : { revokedAt: columns.revoked_at }),
    ...replacedOf(columns.replaced_at, columns.replaced_by),
  };
}

// A replacement's two columns are written together, so one without the other is a bug.
function replacedOf(at: Instant | null, by: StandingInviteId | null): Pick<StandingInviteListEntry, "replaced"> {
  if (at === null && by === null) return {};
  if (at === null || by === null) throw new Error("A standing invite list row has half a replacement");
  return { replaced: { at, by } };
}

/** Why an owner's list is refused. */
export type StandingInviteListError =
  /**
   * The person is neither an owner nor an admin of the topology, or the topology was never
   * applied: one code for both, so a person learns nothing of a topology
   * they do not own.
   */
  { readonly code: "standing_invite_list_not_owner" };

/**
 * A page of `topology`'s standing invites for `caller`, an owner or admin of it now,
 * from the cursor `after`, at most {@link STANDING_INVITE_LIST_PAGE_MAX}.
 * The caller is judged from the topology's role bindings, in the same
 * transaction as the read. Throws as {@link readStandingInviteList} does
 * for a cursor out of range.
 */
export function listStandingInvites(
  host: Pick<Host, "storage">,
  request: { readonly topology: TopologyName; readonly caller: Issuer; readonly after: number },
): Promise<Result<StandingInviteListPage, StandingInviteListError>> {
  const { topology, caller, after } = request;
  return host.storage.transaction(async (tx) => {
    const { model: bindings } = await load(tx, RoleBindings, topology);
    if (!bindings.mayManage(caller.id)) return err({ code: "standing_invite_list_not_owner" });
    return ok(await readStandingInviteList(tx, { topology, after, limit: STANDING_INVITE_LIST_PAGE_MAX }));
  });
}
