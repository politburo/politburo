import { z } from "zod";
import type { NewEvent, StoredEvent, StreamRef } from "../event/event.ts";
import { parsePlainJsonObject } from "../json/plain-json.ts";
import { err, ok, type Result } from "../result/result.ts";
import { migrate } from "../storage/migrations.ts";
import type { SqlValue, Storage, StorageTransaction } from "../storage/storage.ts";
import type { Instant } from "../time/time.ts";
import { EVENT_COLUMNS, type EventRow, eventRowValues, parseEventRow } from "./event-row.ts";
import { SCHEMA_STEPS } from "./schema.ts";

export type AppendError = {
  /** The stream is not at the version the caller expected. Nothing was written. */
  readonly code: "stream_version_conflict";
  readonly stream: StreamRef;
  readonly expectedVersion: number;
  readonly actualVersion: number;
};

/**
 * Opens the event store: brings the schema up to date, in one transaction.
 * `at` is recorded against each step that runs. A host opens a workspace with
 * `openWorkspace`, which calls this and then brings the query models up to
 * date; this alone leaves them as they were.
 */
export function openEventStore(storage: Storage, options: { readonly at: Instant }): Promise<void> {
  return migrate(storage, { steps: SCHEMA_STEPS, at: options.at });
}

/**
 * Appends events to one stream, inside the caller's transaction, so a handler
 * can load, decide and append as one unit.
 *
 * `expectedVersion` is the stream's version when the caller read it: 0 for a
 * stream that does not exist yet. If the stream is at any other version the
 * result is `stream_version_conflict` and nothing is written. The events get
 * the next stream versions and the next sequence numbers in the log, in order, and
 * `recordedAt`. An empty list is a no-op that returns ok, whatever the
 * expected version.
 *
 * Calls on one transaction are made one after another, each awaited before
 * the next. Two appends started together in one transaction may both read
 * the same end of the log; the second then collides on its sequence number,
 * the table refuses it, and the transaction rolls back.
 *
 * Throws, before writing anything, on an event the compiler could not refuse
 * and the store could not read back unchanged: one that names another stream,
 * an empty `type` or stream key, a `type`, stream key or asserter id that is
 * not well-formed UTF-16 (SQLite would store a lone surrogate as U+FFFD), a
 * `v` that is not a positive integer, and a
 * payload that is not plain JSON at run time (see `parsePlainJson`: `NaN`, an
 * infinity, negative zero, a `__proto__` key and the rest). Those are bugs in
 * the caller, not failures to report.
 */
export async function appendEvents(
  tx: StorageTransaction,
  append: {
    readonly stream: StreamRef;
    readonly expectedVersion: number;
    readonly recordedAt: Instant;
    readonly events: readonly NewEvent[];
  },
): Promise<Result<readonly StoredEvent[], AppendError>> {
  const { stream, expectedVersion, recordedAt, events } = append;
  if (events.length === 0) return ok([]);

  const actualVersion = await readCount(
    tx,
    "SELECT COALESCE(MAX(stream_version), 0) AS count FROM events WHERE stream_kind = ? AND stream_id = ?",
    [stream.kind, stream.id],
  );
  if (actualVersion !== expectedVersion) {
    return err({ code: "stream_version_conflict", stream, expectedVersion, actualVersion });
  }
  // The store assigns the sequence number, one past the last, so the log has no gaps
  // and nothing depends on how SQLite picks a rowid. One writer per workspace
  // and the caller's transaction make the read and the insert one step.
  const head = await readCount(tx, "SELECT COALESCE(MAX(sequence), 0) AS count FROM events", []);

  const rows = events.map((event, index) =>
    toRow(event, { stream, streamVersion: actualVersion + index + 1, sequence: head + index + 1, recordedAt }),
  );
  // Every row is read back through the parser before any is written, so the
  // store never writes a row it could not read, and returns what it stored.
  const stored = rows.map(parseEventRow);
  for (const row of rows) {
    await tx.exec(
      `INSERT INTO events (${EVENT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      eventRowValues(row),
    );
  }
  return ok(stored);
}

/** The last event alone, for streams whose latest event holds a complete document. */
export async function lastEvent(tx: StorageTransaction, stream: StreamRef): Promise<StoredEvent | undefined> {
  const [row] = await tx.query(
    `SELECT ${EVENT_COLUMNS} FROM events WHERE stream_kind = ? AND stream_id = ? ORDER BY stream_version DESC LIMIT 1`,
    [stream.kind, stream.id],
  );
  return row === undefined ? undefined : parseEventRow(row);
}

/** The events of one stream, in stream order. Empty for a stream that does not exist. */
export async function readStream(tx: StorageTransaction, stream: StreamRef): Promise<readonly StoredEvent[]> {
  const rows = await tx.query(
    `SELECT ${EVENT_COLUMNS} FROM events WHERE stream_kind = ? AND stream_id = ? ORDER BY stream_version`,
    [stream.kind, stream.id],
  );
  return rows.map(parseEventRow);
}

/**
 * The workspace's log in log order, from a cursor: at most `limit` events
 * whose sequence number is greater than `after`. Start with `after: 0`, then pass the
 * sequence of the last event returned. This is what the outbox reads.
 *
 * Throws when `after` is not an integer of zero or more, or `limit` is not an
 * integer of one or more: SQLite reads a negative limit as no limit.
 */
export async function readLog(
  tx: StorageTransaction,
  cursor: { readonly after: number; readonly limit: number },
): Promise<readonly StoredEvent[]> {
  const { after, limit } = cursor;
  if (!Number.isSafeInteger(after) || after < 0) throw new RangeError(`Log cursor out of range: after ${after}`);
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError(`Log limit out of range: ${limit}`);
  const rows = await tx.query(`SELECT ${EVENT_COLUMNS} FROM events WHERE sequence > ? ORDER BY sequence LIMIT ?`, [
    after,
    limit,
  ]);
  return rows.map(parseEventRow);
}

function toRow(
  event: NewEvent,
  assigned: {
    readonly stream: StreamRef;
    readonly streamVersion: number;
    readonly sequence: number;
    readonly recordedAt: Instant;
  },
): EventRow {
  const { stream, streamVersion, sequence, recordedAt } = assigned;
  if (event.stream.kind !== stream.kind || event.stream.id !== stream.id) {
    throw new Error(
      `Event ${event.type} is for stream ${event.stream.kind}/${event.stream.id}, not ${stream.kind}/${stream.id}`,
    );
  }
  // JSON.stringify would hide what this refuses: NaN stored as null, and so on.
  const payload = parsePlainJsonObject(event.payload);
  if (!payload.ok) {
    throw new Error(
      `Event ${event.type} has a payload that is not plain JSON: ${payload.error.reason} at ${payload.error.path}`,
    );
  }
  return {
    sequence,
    stream_kind: stream.kind,
    stream_id: stream.id,
    stream_version: streamVersion,
    type: event.type,
    v: event.v,
    asserted_by: JSON.stringify(event.assertedBy),
    occurred_at: event.occurredAt,
    recorded_at: recordedAt,
    command_id: event.commandId,
    payload: JSON.stringify(payload.value),
  };
}

const countRow = z.object({ count: z.int().min(0) });

async function readCount(tx: StorageTransaction, sql: string, params: readonly SqlValue[]): Promise<number> {
  const [row] = await tx.query(sql, params);
  return countRow.parse(row).count;
}
