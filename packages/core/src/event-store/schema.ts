import type { MigrationStep } from "../storage/migrations.ts";

/**
 * The core's schema, as the steps that built it. A released step is never
 * edited: a store that already ran it would refuse to open.
 *
 * Step 1 is the event log. `sequence` is the event's place in the workspace's
 * one log; the store assigns it, so nothing depends on how SQLite picks a
 * rowid. Times are integers in milliseconds; `asserted_by` and `payload` are
 * JSON text.
 *
 * The log is append-only in the database itself. Two triggers refuse UPDATE
 * and DELETE. A third refuses an INSERT that would collide with a stored row,
 * because `INSERT OR REPLACE` removes the row it collides with without firing
 * a DELETE trigger.
 *
 * Step 2 holds the outcome of every command handled, keyed by its command id,
 * so a retried command returns the first outcome and appends nothing. It is
 * written in the same transaction as the command's events. `outcome` is JSON
 * text: the sequence numbers of the events the command appended, or the
 * domain error it returned. See `handle`.
 *
 * Step 3 holds the body of every message sent, keyed by the message's id,
 * outside the log so that bodies can be kept for less time than the log and
 * deleted. A send writes it in the transaction that stores the message; the
 * log records only its size. The body is its UTF-8, as a BLOB: a TEXT value
 * read through some SQLite bindings stops at an embedded NUL. See
 * `message-body`.
 */
export const SCHEMA_STEPS: readonly MigrationStep[] = [
  {
    step: 1,
    name: "events",
    statements: [
      `CREATE TABLE events (
  sequence INTEGER PRIMARY KEY,
  stream_kind TEXT NOT NULL,
  stream_id TEXT NOT NULL,
  stream_version INTEGER NOT NULL,
  type TEXT NOT NULL,
  v INTEGER NOT NULL,
  asserted_by TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  recorded_at INTEGER NOT NULL,
  command_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  UNIQUE (stream_kind, stream_id, stream_version)
)`,
      `CREATE TRIGGER events_refuse_update BEFORE UPDATE ON events
BEGIN
  SELECT RAISE(ABORT, 'events is append-only: UPDATE refused');
END`,
      `CREATE TRIGGER events_refuse_delete BEFORE DELETE ON events
BEGIN
  SELECT RAISE(ABORT, 'events is append-only: DELETE refused');
END`,
      `CREATE TRIGGER events_refuse_replace BEFORE INSERT ON events
WHEN EXISTS (
  SELECT 1 FROM events
  WHERE sequence = NEW.sequence
     OR (stream_kind = NEW.stream_kind AND stream_id = NEW.stream_id AND stream_version = NEW.stream_version)
)
BEGIN
  SELECT RAISE(ABORT, 'events is append-only: an INSERT may not replace a stored event');
END`,
    ],
  },
  {
    step: 2,
    name: "command_outcomes",
    statements: [
      `CREATE TABLE command_outcomes (
  command_id TEXT PRIMARY KEY,
  command_name TEXT NOT NULL,
  outcome TEXT NOT NULL,
  recorded_at INTEGER NOT NULL
)`,
    ],
  },
  {
    step: 3,
    name: "message_bodies",
    statements: [
      `CREATE TABLE message_bodies (
  message_id TEXT PRIMARY KEY,
  body BLOB NOT NULL,
  recorded_at INTEGER NOT NULL
)`,
    ],
  },
];
