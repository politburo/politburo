import { z } from "zod";
import type { StoredEvent } from "../event/event.ts";
import type { EventBody } from "../model/model.ts";
import { Position, type PositionCreated, type PositionEvent } from "../position/position.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import type { Projector } from "../projection/projection.ts";
import type { SqlValue, StorageRow, StorageTransaction } from "../storage/storage.ts";
import {
  storedPositionKey,
  storedRoleName,
  storedTeamPath,
  storedTopologyName,
} from "../topology-document/topology-document.ts";
import type { PositionKey, RoleName, TeamPath, TopologyName } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// The position list: every topology's positions, in the order their apply
// created them, each with the generation of its current binding. A query
// model over position streams alone; who was last heard from is joined at
// read time, by the operation that lists them. No decision reads it.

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
 * creation named and the generation of its latest binding, until the
 * position is retired, when its row goes.
 */
export const positionListProjector: Projector<EventBody<PositionEvent>> = {
  name: "position_list",
  version: 1,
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
        storedGeneration.parse(event.payload.generation);
        await tx.exec("UPDATE position_list SET generation = ? WHERE position_id = ?", [
          event.payload.generation,
          event.stream.id,
        ]);
        return;
      case "PositionVersionApplied":
        // The list holds no topology version: what it shows of a position is the same at every version.
        return;
      case "CharterHandedOver":
        // The list holds no charter: a handover leaves the position's binding as it was.
        return;
      case "PositionRetired":
        // A retired position is in no one's list, so its row goes. Before this case the projector threw on a
        // retirement, so no workspace's list was built from a log that holds one, and the version stays.
        await tx.exec("DELETE FROM position_list WHERE position_id = ?", [event.stream.id]);
        return;
      // Nothing writes a drain yet, so no log holds one: step 8a's later pull requests show a draining position in
      // the list, and since when, and the projector throws until then rather than list it as bound.
      case "PositionDrainApplied":
        throw new Error(
          `The position list met a drain of position ${event.stream.id}, which step 8a does not show yet`,
        );
      default:
        return unreachable(event);
    }
  },
};

/**
 * The positions of `topology` after `after`, in the order of their
 * `PositionCreated` sequence numbers, which is the order of the keys in the
 * apply that created them, at most `limit`. Start at 0, then pass the page's
 * `next` while `more` is true.
 *
 * Throws when `after` is not an integer of zero or more, or `limit` is not an
 * integer from 1 to {@link POSITION_LIST_PAGE_MAX}: the operation that reads
 * the list parses what its caller asked for first. Throws on a row that does
 * not parse: only the list's projector writes the table.
 */
export async function readPositionList(tx: StorageTransaction, read: PositionListRead): Promise<PositionListPage> {
  const { topology, after, limit } = read;
  if (!Number.isSafeInteger(after) || after < 0) {
    throw new RangeError(`Position list cursor out of range: after ${after}`);
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > POSITION_LIST_PAGE_MAX) {
    throw new RangeError(`Position list limit out of range: ${limit}, not 1 to ${POSITION_LIST_PAGE_MAX}`);
  }
  // One more than the page, to tell whether more follow it.
  const rows = await tx.query(
    `SELECT ${COLUMNS.join(", ")} FROM position_list WHERE topology = ? AND sequence > ? ORDER BY sequence LIMIT ?`,
    [topology, after, limit + 1],
  );
  const entries = rows.slice(0, limit).map(parseRow);
  return { entries, next: entries.at(-1)?.cursor ?? after, more: rows.length > limit };
}

const COLUMNS = ["sequence", "position_id", "topology", "key", "team", "role", "generation"] as const;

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
  };
  // Through the reader's parser first, so no row is written that could not be read.
  parseRow(row);
  await tx.exec(
    `INSERT INTO position_list (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map(() => "?").join(", ")})`,
    COLUMNS.map((column) => row[column]),
  );
}

const storedGeneration = z.int().min(1).max(Number.MAX_SAFE_INTEGER);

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
  };
}
