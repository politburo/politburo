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
];
