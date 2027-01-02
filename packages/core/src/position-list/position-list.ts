import { z } from "zod";
import type { StoredEvent } from "../event/event.ts";
import type { EventBody } from "../model/model.ts";
import { Position, type PositionCreated, type PositionEvent } from "../position/position.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import type { Projector } from "../projection/projection.ts";
import { type StandingInviteId, standingInviteId } from "../standing-invite-id/standing-invite-id.ts";
import type { SqlValue, StorageRow, StorageTransaction } from "../storage/storage.ts";
import { type Instant, storedInstant } from "../time/time.ts";
import {
  storedPositionKey,
  storedRoleName,
  storedTeamPath,
  storedTopologyName,
} from "../topology-document/topology-document.ts";
import type { PositionKey, RoleName, TeamPath, TopologyName } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// The position list: every topology's positions, in the order their apply
// created them, each with the generation of its current binding, the version
// it is at, when it began to drain if it drains, and the version it retired
// in if its drain ended. A query model over position streams alone; who was
// last heard from is joined at read time, by the operation that lists them,
// and so is whether a later position of a retired row's key has a row. No
// decision reads it.

/** The most positions one read of the list returns. */
export const POSITION_LIST_PAGE_MAX = 100;

/** One position as the list holds it. */
export type PositionListEntry = {
  /** The log sequence number of the position's `PositionCreated`: a read after it returns the positions that follow. */
  readonly cursor: number;
  readonly position: PositionId;
  readonly topology: TopologyName;
  readonly key: PositionKey;
  readonly team: TeamPath;
  readonly role: RoleName;
  /** The generation of the position's current binding; absent while no session is bound. */
  readonly generation?: number;
  /** The version of its topology the position is at: for a draining one, the version it last held. */
  readonly topologyVersion: number;
  /** When the position began to drain, the `recordedAt` of its `PositionDrainApplied`; absent while it does not. */
  readonly drainingSince?: Instant;
  /** The last instant of its drain, where the apply gave the drain a limit; absent for a drain with none, and while it does not drain (#297). */
  readonly drainEndsBy?: Instant;
  /**
   * For a position whose drain ended, by its session's hand-over, an owner's
   * end or its limit running out, the version whose apply began the drain, which it retired
   * in; absent for one not retired. Such a position has no session, so no
   * generation and no drain either.
   */
  readonly retiredIn?: number;
  /**
   * The lapse recorded for its current binding, its `PositionAskLapsed`: the
   * binding's generation and the ask kept it recorded, absent within it when
   * the binding had never asked. Absent while no lapse is recorded for the
   * binding; a new binding or a retirement ends it. Whether it still stands
   * is judged when the list is read, against the ask kept then, as
   * `lapseStands` judges it for the telling (#14, step 2, change 4).
   */
  readonly lapse?: { readonly generation: number; readonly askedAt?: Instant };
  /**
   * The standing invite the current binding joined by, from its
   * `SessionBound`; absent for a binding by an enrolment code or a role
   * invite, and while no session is bound (#490).
   */
  readonly joinedBy?: StandingInviteId;
};

/**
 * One read of a topology's positions: those after the cursor given, in
 * order, the cursor to read the next page from, and whether more follow it.
 * `next` is the cursor of the last entry, or the cursor given when there is
 * none.
 */
export type PositionListPage = {
  readonly entries: readonly PositionListEntry[];
  readonly next: number;
  readonly more: boolean;
};

/** One read of the list: `topology`'s positions from the cursor `after`, at most `limit`. */
export type PositionListRead = { readonly topology: TopologyName; readonly after: number; readonly limit: number };

/**
 * Keeps the `position_list` table: one row per position, keyed by the log
 * sequence number of its `PositionCreated`, with what the position's
 * creation named, the generation of its latest binding, the version it is at
 * and when it began to drain. A position retired with no session loses its
 * row; one whose drain ended keeps it, with the version it retired in, so an
 * owner sees where its session went. Whether a later position of its key
 * has a row is judged when the list is read, since that position's creation
 * is in another stream and may be projected first.
 */
export const positionListProjector: Projector<EventBody<PositionEvent>> = {
  name: "position_list",
  // Version 2 keeps the version each position is at and when it began to drain (#257); version 3 keeps the row of a
  // position whose drain ended, with the version it retired in (#258); version 4 keeps the last instant of a drain
  // given a limit (#297); version 5 keeps the lapse recorded for the current binding, so the list calls its mail
  // unattended while the telling still names it (#14, step 2, change 4); version 6 keeps the standing invite the
  // current binding joined by, so an owner sees which sessions joined by one (#490).
  version: 6,
  source: Position,
  tables: ["position_list"],
  async project(tx, event) {
    switch (event.type) {
      case "PositionCreated":
        await insertEntry(tx, event);
        return;
      case "SessionBound":
        // A position's own events arrive in its stream's order, so the latest binding is the last one projected.
        // A binding with no row is left alone, as the inbox leaves a handover: a test world's given creation,
        // appended without a projection, is followed by bindings through `handle`.
        // A new binding ends the lapse of the one before it.
        storedGeneration.parse(event.payload.generation);
        await tx.exec(
          "UPDATE position_list SET generation = ?, lapse_generation = NULL, lapse_asked_at = NULL, joined_by = ? WHERE position_id = ?",
          [
            event.payload.generation,
            event.payload.boundBy.kind === "standing_invite" ? event.payload.boundBy.id : null,
            event.stream.id,
          ],
        );
        return;
      case "PositionVersionApplied":
        // A kept position moves to the version applied; a session's list judges a draining row at the version its
        // position last held, so the row keeps the version it is at.
        storedVersion.parse(event.payload.topologyVersion);
        await tx.exec("UPDATE position_list SET topology_version = ? WHERE position_id = ?", [
          event.payload.topologyVersion,
          event.stream.id,
        ]);
        return;
      case "CharterHandedOver":
        // The list holds no charter: a handover leaves the position's binding as it was.
        return;
      case "PositionRetired":
        // A draining position's row holds when it began to drain, and its stream's own drain comes before its
        // retirement, so the row alone says which retirement this is: the end of a drain keeps the row, with no
        // session and no drain left, and a retirement with no session takes it away, as before.
        storedVersion.parse(event.payload.topologyVersion);
        await tx.exec(
          "UPDATE position_list SET retired_in = ?, generation = NULL, draining_since = NULL, drain_ends_by = NULL, lapse_generation = NULL, lapse_asked_at = NULL, joined_by = NULL WHERE position_id = ? AND draining_since IS NOT NULL",
          [event.payload.topologyVersion, event.stream.id],
        );
        await tx.exec("DELETE FROM position_list WHERE position_id = ? AND retired_in IS NULL", [event.stream.id]);
        return;
      case "PositionDrainApplied":
        // When the drain began is the event's own time, which the payload does not repeat. A draining position
        // keeps its binding and the version it last held, so only the times change: when it began, and when it
        // ends where the apply gave it a limit.
        storedInstant.parse(event.recordedAt);
        await tx.exec("UPDATE position_list SET draining_since = ?, drain_ends_by = ? WHERE position_id = ?", [
          event.recordedAt,
          event.payload.drainEndsBy === undefined ? null : storedInstant.parse(event.payload.drainEndsBy),
          event.stream.id,
        ]);
        return;
      case "PositionHandOverDeclared":
      case "PositionDrainExpired":
        // The retirement that follows it in the same command is what changes the list.
        return;
      case "PositionAskLapsed": {
        // Recorded for the binding the list holds, since a position's events arrive in its stream's order. Whether
        // the lapse still stands, and whether mail is unattended, is judged at each read, with the functions that
        // decided this event.
        const { generation, askedAt } = event.payload;
        storedGeneration.parse(generation);
        await tx.exec("UPDATE position_list SET lapse_generation = ?, lapse_asked_at = ? WHERE position_id = ?", [
          generation,
          askedAt === undefined ? null : storedInstant.parse(askedAt),
          event.stream.id,
        ]);
        return;
      }
      case "WakeRequested":
      case "WakeAccepted":
      case "WakeRejected":
      case "WakeExpired":
        // The list shows no wake yet (#14, step 3): the telling says what became of one.
        return;
      default:
        return unreachable(event);
    }
  },
};

/**
 * The positions of `topology` after `after`, in the order of their
 * `PositionCreated` sequence numbers, which is the order of the keys in the
 * apply that created them, at most `limit`. Start at 0, then pass the page's
 * `next` while `more` is true. A position whose drain ended is listed only
 * while it is its key's last row in the topology: once a later position of
 * the same key has a row, whether it holds the key now or its own drain has
 * ended, the earlier is left out, or a team that shrinks and grows would
 * collect them (the owners' ruling on #281, 23 Dec 2026). A key is held by one
 * position at a time, so the later row is the one whose key the later version
 * removed. A later position an apply retired with no session has no row, so
 * the earlier is listed again: the last row kept, not the last position. One
 * left out is passed over as if it had no row, so `next` is never its cursor.
 *
 * Throws when `after` is not an integer of zero or more, or `limit` is not an
 * integer from 1 to {@link POSITION_LIST_PAGE_MAX}: the operation that reads
 * the list parses what its caller asked for first. Throws on a row that does
 * not parse: only the list's projector writes the table.
 */
export async function readPositionList(tx: StorageTransaction, read: PositionListRead): Promise<PositionListPage> {
  const { topology, after, limit } = read;
  checkPage(after, limit);
  // One more than the page, to tell whether more follow it.
  const rows = await tx.query(
    `SELECT ${COLUMNS.join(", ")} FROM position_list AS listed WHERE topology = ? AND sequence > ? AND NOT (retired_in IS NOT NULL AND EXISTS (SELECT 1 FROM position_list AS later WHERE later.topology = listed.topology AND later.key = listed.key AND later.sequence > listed.sequence)) ORDER BY sequence LIMIT ?`,
    [topology, after, limit + 1],
  );
  const entries = rows.slice(0, limit).map(parseRow);
  return { entries, next: entries.at(-1)?.cursor ?? after, more: rows.length > limit };
}

/** One read of every topology's positions that holds a session or may: from the cursor `after`, at most `limit`. */
export type WorkspacePositionListRead = { readonly after: number; readonly limit: number };

/**
 * The positions of every topology of the workspace after `after`, in the
 * order of their `PositionCreated` sequence numbers, at most `limit`, for the
 * deployment's owner before a close (#455, part 3). The sequence is the log's,
 * one across the workspace, so one cursor pages every topology. A position
 * whose drain ended is left out: it holds no session, and a close stops
 * none there. Throws as {@link readPositionList} does on a cursor or limit
 * out of range, and on a row that does not parse.
 */
export async function readWorkspacePositionList(
  tx: StorageTransaction,
  read: WorkspacePositionListRead,
): Promise<PositionListPage> {
  const { after, limit } = read;
  checkPage(after, limit);
  const rows = await tx.query(
    `SELECT ${COLUMNS.join(", ")} FROM position_list WHERE retired_in IS NULL AND sequence > ? ORDER BY sequence LIMIT ?`,
    [after, limit + 1],
  );
  const entries = rows.slice(0, limit).map(parseRow);
  return { entries, next: entries.at(-1)?.cursor ?? after, more: rows.length > limit };
}

/** A position of a topology that drains: its key, and when it began to drain. */
export type DrainingEntry = { readonly key: PositionKey; readonly since: Instant };

/**
 * Every position of `topology` that drains, in the order of the list. A
 * drain ends with the position's retirement, which clears its row's time, so
 * a row that holds a time is a position that drains now. Throws on a row that
 * does not parse, as a read of the list does.
 */
export async function readDraining(tx: StorageTransaction, topology: TopologyName): Promise<readonly DrainingEntry[]> {
  const rows = await tx.query(
    `SELECT ${COLUMNS.join(", ")} FROM position_list WHERE topology = ? AND draining_since IS NOT NULL ORDER BY sequence`,
    [topology],
  );
  return rows.map((row) => {
    const { key, drainingSince } = parseRow(row);
    if (drainingSince === undefined) throw new Error(`A draining row of topology ${topology} holds no time`);
    return { key, since: drainingSince };
  });
}

// The bounds both reads of the list throw at: a cursor of zero or more that a number holds exactly, and a limit
// from 1 to the page's most.
function checkPage(after: number, limit: number): void {
  if (!Number.isSafeInteger(after) || after < 0) {
    throw new RangeError(`Position list cursor out of range: after ${after}`);
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > POSITION_LIST_PAGE_MAX) {
    throw new RangeError(`Position list limit out of range: ${limit}, not 1 to ${POSITION_LIST_PAGE_MAX}`);
  }
}

const COLUMNS = [
  "sequence",
  "position_id",
  "topology",
  "key",
  "team",
  "role",
  "generation",
  "topology_version",
  "draining_since",
  "drain_ends_by",
  "retired_in",
  "lapse_generation",
  "lapse_asked_at",
  "joined_by",
] as const;

type Column = (typeof COLUMNS)[number];

async function insertEntry(tx: StorageTransaction, event: StoredEvent & EventBody<PositionCreated>): Promise<void> {
  const { payload } = event;
  const row: Readonly<Record<Column, SqlValue>> = {
    sequence: event.sequence,
    position_id: event.stream.id,
    topology: payload.topology,
    key: payload.key,
    team: payload.team,
    role: payload.role,
    generation: null,
    topology_version: payload.topologyVersion,
    draining_since: null,
    drain_ends_by: null,
    retired_in: null,
    lapse_generation: null,
    lapse_asked_at: null,
    joined_by: null,
  };
  // Through the reader's parser first, so no row is written that could not be read.
  parseRow(row);
  await tx.exec(
    `INSERT INTO position_list (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map(() => "?").join(", ")})`,
    COLUMNS.map((column) => row[column]),
  );
}

const storedGeneration = z.int().min(1).max(Number.MAX_SAFE_INTEGER);

const storedVersion = z.int().min(1).max(Number.MAX_SAFE_INTEGER);

const positionListRow = z.strictObject({
  sequence: z.int().min(1),
  position_id: z.string().transform((input, context) => {
    const made = positionId(input);
    if (made.ok) return made.value;
    context.issues.push({ code: "custom", input, message: made.error.code });
    return z.NEVER;
  }),
  topology: storedTopologyName,
  key: storedPositionKey,
  team: storedTeamPath,
  role: storedRoleName,
  generation: z.union([z.null(), storedGeneration]),
  topology_version: storedVersion,
  draining_since: z.union([z.null(), storedInstant]),
  drain_ends_by: z.union([z.null(), storedInstant]),
  retired_in: z.union([z.null(), storedVersion]),
  lapse_generation: z.union([z.null(), storedGeneration]),
  lapse_asked_at: z.union([z.null(), storedInstant]),
  joined_by: z.union([
    z.null(),
    z.string().transform((input, context) => {
      const made = standingInviteId(input);
      if (made.ok) return made.value;
      context.issues.push({ code: "custom", input, message: made.error.code });
      return z.NEVER;
    }),
  ]),
});

function parseRow(row: StorageRow): PositionListEntry {
  const parsed = positionListRow.safeParse(row);
  if (!parsed.success) throw new Error(`A position list row does not parse:\n${z.prettifyError(parsed.error)}`);
  const columns = parsed.data;
  return {
    cursor: columns.sequence,
    position: columns.position_id,
    topology: columns.topology,
    key: columns.key,
    team: columns.team,
    role: columns.role,
    ...(columns.generation === null ? {} : { generation: columns.generation }),
    topologyVersion: columns.topology_version,
    ...(columns.draining_since === null ? {} : { drainingSince: columns.draining_since }),
    ...(columns.drain_ends_by === null ? {} : { drainEndsBy: columns.drain_ends_by }),
    ...(columns.retired_in === null ? {} : { retiredIn: columns.retired_in }),
    ...lapseOf(columns),
    ...(columns.joined_by === null ? {} : { joinedBy: columns.joined_by }),
  };
}

function lapseOf(columns: {
  readonly lapse_generation: number | null;
  readonly lapse_asked_at: Instant | null;
}): Pick<PositionListEntry, "lapse"> {
  const { lapse_generation: generation, lapse_asked_at: askedAt } = columns;
  if (generation === null) {
    if (askedAt !== null) throw new Error("A position list row holds a lapse's ask and no lapse");
    return {};
  }
  return { lapse: askedAt === null ? { generation } : { generation, askedAt } };
}

/** Unlike the CLI list, the tree keeps earlier retirements when a key is reused. */
export async function treePositionPage(
  tx: StorageTransaction,
  topology: TopologyName,
  after: number,
): Promise<PositionListPage> {
  checkPage(after, POSITION_LIST_PAGE_MAX);
  const rows = await tx.query(
    `SELECT ${COLUMNS.join(", ")} FROM position_list WHERE topology = ? AND sequence > ? ORDER BY sequence LIMIT ?`,
    [topology, after, POSITION_LIST_PAGE_MAX + 1],
  );
  const entries = rows.slice(0, POSITION_LIST_PAGE_MAX).map(parseRow);
  return { entries, next: entries.at(-1)?.cursor ?? after, more: rows.length > POSITION_LIST_PAGE_MAX };
}
