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
 *
 * Step 4 records the version of each query model's projector, and when it was
 * last rebuilt. Opening a workspace rebuilds a projector whose version differs
 * from the one recorded here. See `projection`.
 *
 * Step 5 is the inbox: one row per delivery, keyed by the log sequence number
 * of its `DeliveryCreated`, with the mailbox it is in as JSON text (so a
 * position and a person of the same id never share one) and its state as
 * text that the reader parses, not a CHECK constraint, so a later state needs
 * no new step. See `inbox`.
 *
 * Step 6 is a partial index over the inbox's open mail, under the name
 * `inbox_outstanding`, which a released step cannot change; step 15 replaces it
 * with `inbox_open`.
 *
 * Step 7 is when each position's session was last heard from: one row per
 * position, with the generation of the binding heard from and the time, to
 * which step 10 adds the time of its last ask for mail. It is
 * a plain table, not an event: a contact changes no model. The HTTP boundary
 * writes it for every call it accepts under a session token or a mailbox
 * token, and for report-in. See `last-heard`.
 *
 * Step 8 is the position list: one row per position, keyed by the log
 * sequence number of its `PositionCreated`, with its topology, key, team and
 * role, and the generation of its latest binding, null while none is bound.
 * See `position-list`.
 *
 * Step 9 adds to each inbox row the grant its directive's stamp relied on,
 * as JSON, which a plan judges a standing directive by. The column is
 * nullable only because a column added to a table that has rows needs a
 * default or none: the inbox's projector moved to version 2 with this step,
 * so the open that runs it rebuilds the inbox with every row's grant, and the
 * inbox's reader refuses a row without one. See `inbox`.
 *
 * Step 10 adds to each `last_heard` row when the binding's session last
 * asked for mail, NULL until it asks, beside when it was last heard from;
 * the one statement that writes the row moves both (issue #256). See
 * `last-heard`.
 *
 * Step 11 adds to each inbox row the generation of the session whose
 * receipt it last took, NULL before any receipt and for a person's: the
 * inbox's projector moved to version 3 with this step, so the open that runs
 * it rebuilds the inbox with every receipt's generation (second review of
 * #256). See `inbox`.
 *
 * Step 12 adds to each position list row the topology version the position
 * is at, which a draining row is judged at, and when a draining one began to
 * drain, NULL for one that does not: the position list's projector moved to
 * version 2 with this step, so the open that runs it rebuilds the list with
 * every row's version, and the list's reader refuses a row without one
 * (#257). See `position-list`.
 *
 * Step 13 adds the version a position whose drain ended retired in, and an
 * index by topology and key (#258). See `position-list`.
 *
 * Step 14 is the inbox's returns: one row per delivery returned to its
 * sender once its position's drain ended, keyed by the log sequence number of
 * its `DeliveryReturned`, in the sender's mailbox, keyed as the inbox keys a
 * mailbox. The inbox's projector moved to version 4 with this step, which
 * also moves a returned delivery's own row to `returned` (#259). See `inbox`.
 *
 * Step 15 moves the inbox's partial index to `done`, the word the inbox's
 * version 5 writes where it wrote `processing_acked` (#296). See `inbox`.
 *
 * Step 16 adds to each `last_heard` row the web address its binding's
 * session gave, NULL until it gives one and for every row written before the
 * step (#309). See `last-heard`.
 *
 * Step 17 is the marks of work due: one row per piece of work that falls
 * due at a time, by its kind and stream, written with the command that makes
 * it due and taken away once the work is done (#297). See `due`.
 *
 * Step 18 adds to each `position_list` row the last instant of its drain,
 * where the apply gave it a limit, NULL otherwise and for every row written
 * before the step; the position list's version 4 rebuilds it (#297). See
 * `position-list`.
 *
 * Step 19 adds to each inbox row the mailbox and the generation of the
 * session that sent it, and a partial index over them, so a session lists
 * the mail it sent. The inbox's projector moved to version 6 with this step,
 * so the open that runs it rebuilds the inbox and fills both for every
 * delivery already made; a person's send has no generation and is left out
 * of the index (#348). See `inbox`.
 *
 * Step 20 adds to each `position_list` row the lapse recorded for its current
 * binding, the generation and the ask kept, which stands until the position
 * asks, a new session binds it or it retires; the position list's version 5
 * rebuilds it, so the owner's list keeps the mark after the lapse's mail is
 * read (#14, step 2, change 4). See `position-list`.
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
  {
    step: 4,
    name: "projector_versions",
    statements: [
      `CREATE TABLE projector_versions (
  projector TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  rebuilt_at INTEGER NOT NULL
)`,
    ],
  },
  {
    step: 5,
    name: "inbox",
    statements: [
      `CREATE TABLE inbox (
  sequence INTEGER PRIMARY KEY,
  delivery_id TEXT NOT NULL UNIQUE,
  mailbox TEXT NOT NULL,
  message_id TEXT NOT NULL,
  recipient TEXT NOT NULL,
  sender TEXT NOT NULL,
  kind TEXT NOT NULL,
  body_bytes INTEGER NOT NULL,
  reference TEXT,
  created_at INTEGER NOT NULL,
  state TEXT NOT NULL
)`,
      "CREATE INDEX inbox_by_mailbox ON inbox (mailbox, sequence)",
    ],
  },
  {
    step: 6,
    name: "inbox_outstanding",
    statements: [
      // Partial, so a mailbox's open mail is found without passing the
      // deliveries already processed, which only grow in number.
      "CREATE INDEX inbox_outstanding ON inbox (mailbox, sequence) WHERE state <> 'processing_acked'",
    ],
  },
  {
    step: 7,
    name: "last_heard",
    statements: [
      `CREATE TABLE last_heard (
  position_id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  heard_at INTEGER NOT NULL
)`,
    ],
  },
  {
    step: 8,
    name: "position_list",
    statements: [
      `CREATE TABLE position_list (
  sequence INTEGER PRIMARY KEY,
  position_id TEXT NOT NULL UNIQUE,
  topology TEXT NOT NULL,
  key TEXT NOT NULL,
  team TEXT NOT NULL,
  role TEXT NOT NULL,
  generation INTEGER
)`,
      "CREATE INDEX position_list_by_topology ON position_list (topology, sequence)",
    ],
  },
  {
    step: 9,
    name: "inbox_relied_grant",
    statements: [
      // Nullable only because a column added to a table with rows needs a
      // default or none: the inbox's version 2 rebuilds the table on the open
      // that runs this step, and its reader refuses a row without the grant.
      "ALTER TABLE inbox ADD COLUMN relied TEXT",
    ],
  },
  {
    step: 10,
    name: "last_heard_asked_at",
    statements: [
      // When the binding's session last asked for mail, beside when it was
      // last heard from: NULL until it asks, and for every row written
      // before the step, since no ask was kept then (issue #256).
      "ALTER TABLE last_heard ADD COLUMN asked_at INTEGER",
    ],
  },
  {
    step: 11,
    name: "inbox_receipt_generation",
    statements: [
      // The generation of the session whose receipt the row last took: NULL
      // before any receipt and for a person's. The inbox's version 3
      // rebuilds the table on the open that runs this step (second review
      // of #256).
      "ALTER TABLE inbox ADD COLUMN receipt_generation INTEGER",
    ],
  },
  {
    step: 12,
    name: "position_list_drain",
    statements: [
      // The version each position is at, and when a draining one began to
      // drain: nullable only because a column added to a table with rows
      // needs a default or none. The position list's version 2 rebuilds the
      // table on the open that runs this step, and its reader refuses a row
      // without the version (#257).
      "ALTER TABLE position_list ADD COLUMN topology_version INTEGER",
      "ALTER TABLE position_list ADD COLUMN draining_since INTEGER",
    ],
  },
  {
    step: 13,
    name: "position_list_drain_end",
    statements: [
      // The version a position whose drain ended retired in: NULL for every
      // position not retired, the only rows before the step. The position
      // list's version 3 rebuilds the table on the open that runs this step.
      // The index serves the read that leaves such a row out once a later
      // position of its topology and key has a row (#258).
      "ALTER TABLE position_list ADD COLUMN retired_in INTEGER",
      "CREATE INDEX position_list_by_key ON position_list (topology, key)",
    ],
  },
  {
    step: 14,
    name: "inbox_returns",
    statements: [
      `CREATE TABLE inbox_returns (
  sequence INTEGER PRIMARY KEY,
  delivery_id TEXT NOT NULL UNIQUE,
  mailbox TEXT NOT NULL,
  message_id TEXT NOT NULL,
  recipient TEXT NOT NULL,
  sender TEXT NOT NULL,
  kind TEXT NOT NULL,
  reason TEXT NOT NULL,
  returned_at INTEGER NOT NULL
)`,
      "CREATE INDEX inbox_returns_by_mailbox ON inbox_returns (mailbox, sequence)",
    ],
  },
  {
    step: 15,
    name: "inbox_open",
    statements: [
      // The partial index of step 6, under the word the inbox's version 5
      // writes for a delivery its recipient is done with, where it wrote
      // `processing_acked`. That version rebuilds the table on the open that
      // runs this step (#296).
      "DROP INDEX inbox_outstanding",
      "CREATE INDEX inbox_open ON inbox (mailbox, sequence) WHERE state <> 'done'",
    ],
  },
  {
    step: 16,
    name: "last_heard_link",
    statements: [
      // The web address the binding's session gave with its calls, where its
      // harness has one: NULL until it gives one, for a session that gives
      // none, and for every row written before the step (#309).
      "ALTER TABLE last_heard ADD COLUMN link TEXT",
    ],
  },
  {
    step: 17,
    name: "due",
    statements: [
      // Work that falls due at a time, one row for each piece, written in the
      // transaction of the command that makes it due and taken away once it is
      // done (#297). It only says where to look: what is due is decided from
      // the streams it names.
      `CREATE TABLE due (
  kind TEXT NOT NULL,
  stream_id TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  PRIMARY KEY (kind, stream_id)
)`,
      "CREATE INDEX due_by_time ON due (due_at)",
    ],
  },
  {
    step: 18,
    name: "position_list_drain_limit",
    statements: [
      // The last instant of a draining position's drain, where the apply
      // gave it a limit: NULL for a drain with none and for every row
      // written before the step. The position list's version 4 rebuilds the
      // table on the open that runs this step (#297).
      "ALTER TABLE position_list ADD COLUMN drain_ends_by INTEGER",
    ],
  },
  {
    step: 19,
    name: "inbox_by_sender",
    statements: [
      // The mailbox and session that sent each delivery, so a session finds
      // the mail it sent without reading every mailbox (#348). Both are set
      // once, when the delivery is created, so the index costs a row per
      // delivery and nothing at a handover or an ack. The inbox's version 6
      // rebuilds the table on the open that runs this step, which fills them
      // for every delivery already made. A person's send has no generation,
      // and no read lists a person's sends, so the index leaves its rows out;
      // `sender_generation = ?` implies the index's condition, so SQLite uses it.
      "ALTER TABLE inbox ADD COLUMN sender_mailbox TEXT",
      "ALTER TABLE inbox ADD COLUMN sender_generation INTEGER",
      "CREATE INDEX inbox_by_sender ON inbox (sender_mailbox, sender_generation, sequence) WHERE sender_generation IS NOT NULL",
    ],
  },
  {
    step: 20,
    name: "position_list_lapse",
    statements: [
      // The lapse recorded for each position's current binding: its
      // generation, and the ask kept it recorded, NULL when the binding had
      // never asked; both NULL while none is recorded, and for every row
      // written before the step. The position list's version 5 rebuilds the
      // table on the open that runs this step (#14, step 2, change 4).
      "ALTER TABLE position_list ADD COLUMN lapse_generation INTEGER",
      "ALTER TABLE position_list ADD COLUMN lapse_asked_at INTEGER",
    ],
  },
  {
    step: 21,
    name: "inbox_recipient_generation",
    statements: [
      // The generation of the one session each delivery is for, NULL for
      // mail to a position or a person, and for every row written before the
      // step, so a read of a position's mailbox gives a session's mail to
      // that session alone (#360). It is set once, when the delivery is
      // created. No index yet: every read today is by mailbox, which the
      // inbox's indexes serve, and the read of one session's mail alone that
      // its returns will make adds its own. The inbox's version 7 rebuilds the
      // table on the open that runs this step.
      "ALTER TABLE inbox ADD COLUMN recipient_generation INTEGER",
    ],
  },
  {
    step: 22,
    name: "send_counts",
    statements: [
      // What a position sent in each minute to each recipient it addressed, a
      // position or a person role, as the limits on sending count it (#381,
      // part 2): its messages, and its deliveries to positions. Rows of
      // minutes that left the last day go when their sender next sends.
      // Without a rowid the key is the table, so a send writes one row here,
      // whether it adds the minute's row or adds to it, and one more for
      // each of its sender's rows out of the day that it takes away.
      `CREATE TABLE send_counts (
  sender TEXT NOT NULL,
  recipient_kind TEXT NOT NULL,
  recipient TEXT NOT NULL,
  minute INTEGER NOT NULL,
  messages INTEGER NOT NULL,
  deliveries INTEGER NOT NULL,
  PRIMARY KEY (sender, recipient_kind, recipient, minute)
) WITHOUT ROWID`,
      // A position's deliveries to another with no receipt acked and not
      // returned, one row each, written when the delivery is created and
      // taken away at its first receipt ack or its return, so a second ack
      // takes nothing and the count is the rows of the pair, however old.
      `CREATE TABLE send_not_taken (
  sender TEXT NOT NULL,
  recipient TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  PRIMARY KEY (sender, recipient, delivery_id)
) WITHOUT ROWID`,
      // The version each write-side index was last rebuilt at from the log,
      // as `projector_versions` is for the query models.
      `CREATE TABLE index_versions (
  name TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  rebuilt_at INTEGER NOT NULL
)`,
    ],
  },
  {
    step: 23,
    name: "send_limit_told",
    statements: [
      // The first refusal at a limit on sending in a day, one row for each
      // thing a limit counts (#381, step 2): a sender and a position or a
      // person role it sent to, for the pair's limits, or a sender and
      // `positions`, with an empty addressee, for its own. A refusal under a
      // day after the row's writes nothing; one at a day or later writes the
      // row anew, untold. The telling marks it told once the host has taken
      // it. It holds no fact of the log and no rebuild makes it again: a
      // workspace restored without it tells each such refusal once more.
      `CREATE TABLE send_limit_told (
  sender TEXT NOT NULL,
  addressee_kind TEXT NOT NULL,
  addressee TEXT NOT NULL,
  refused_at INTEGER NOT NULL,
  limit_name TEXT NOT NULL,
  bound INTEGER NOT NULL,
  told INTEGER NOT NULL,
  PRIMARY KEY (sender, addressee_kind, addressee)
) WITHOUT ROWID`,
    ],
  },
  {
    step: 24,
    name: "workspace_closed",
    statements: [
      // Whether the workspace is closed, a write-side index of its one
      // workspace stream (#455): one row while it is, holding when it was
      // closed, none while it is open, so a session's call is refused in a
      // closed workspace by one read before `handle`. A rebuild writes it
      // again from the stream.
      `CREATE TABLE workspace_closed (
  only INTEGER PRIMARY KEY CHECK (only = 1),
  closed_at INTEGER NOT NULL
)`,
    ],
  },
  {
    step: 25,
    name: "standing_invites",
    statements: [
      // The standing invite each position's current binding joined by, NULL
      // for a binding by an enrolment code or a role invite, while none is
      // bound, and for every row written before the step. The position
      // list's version 6 rebuilds the table on the open that runs this step
      // (#490).
      "ALTER TABLE position_list ADD COLUMN joined_by TEXT",
      // The owner's list of standing invites, a query model over the
      // standing invite streams alone (#490): one row for each invite issued,
      // keyed by the log sequence number of its issue, with what its issue
      // recorded, when it last bound a session and when it was revoked. It
      // never holds an invite's text, which no table holds. Whether a
      // `direct` grant is refused is judged when it is read, against the
      // topology as it stands then.
      `CREATE TABLE standing_invites (
  sequence INTEGER PRIMARY KEY,
  invite TEXT NOT NULL UNIQUE,
  topology TEXT NOT NULL,
  covers TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  issued_at INTEGER NOT NULL,
  issued_by TEXT NOT NULL,
  last_joined_at INTEGER,
  joins INTEGER NOT NULL,
  revoked_at INTEGER
)`,
      "CREATE INDEX standing_invites_by_topology ON standing_invites (topology, sequence)",
    ],
  },
  {
    step: 26,
    name: "standing_invites_replaced",
    statements: [
      // When a standing invite was replaced and by which invite, NULL while
      // it is not, beside `revoked_at`, which since this step is an owner's
      // revoke alone. The list's version 2 rebuilds the table from the log on
      // the open that runs this step, so a replacement recorded before it
      // moves from `revoked_at` to these (#493).
      "ALTER TABLE standing_invites ADD COLUMN replaced_at INTEGER",
      "ALTER TABLE standing_invites ADD COLUMN replaced_by TEXT",
    ],
  },
  {
    step: 27,
    name: "inbox_unacked",
    statements: [
      // The two parts of a session's unread mail, each in the order a page
      // of its unacked notices reads it: the deliveries no receipt was acked
      // for, and those acked, by the generation whose receipt it is, so a
      // page passes over none of the session's own receipts (#523).
      "CREATE INDEX inbox_unreceipted ON inbox (mailbox, sequence) WHERE state IN ('created', 'handed_over')",
      "CREATE INDEX inbox_receipted ON inbox (mailbox, receipt_generation, sequence) WHERE state = 'receipt_acked'",
    ],
  },
  {
    step: 28,
    name: "message_others",
    statements: [
      // How many others each message went to besides one recipient, the
      // entries of its deliveries less one, a query model over the message
      // streams alone (#592). Without a rowid, so a send writes one row for
      // it, not two. Its projector has no version recorded before
      // this step, so the open that runs it fills the table from the log.
      `CREATE TABLE message_others (
  message TEXT PRIMARY KEY,
  others INTEGER NOT NULL CHECK (others >= 0)
) WITHOUT ROWID`,
    ],
  },
  {
    step: 29,
    name: "position_names",
    // One workspace owns the database. A name stays taken after retirement.
    statements: ["CREATE TABLE position_names (name TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID"],
  },
  {
    step: 30,
    name: "group_positions",
    statements: [
      `CREATE TABLE group_positions (
  topology TEXT NOT NULL,
  group_key TEXT NOT NULL,
  position_key TEXT NOT NULL,
  position_id TEXT NOT NULL UNIQUE,
  PRIMARY KEY (topology, group_key, position_key)
) WITHOUT ROWID`,
    ],
  },
  {
    step: 31,
    name: "request_fingerprint",
    // The new reader replays older outcome JSON. Rows from before this
    // step and commands without request binding have a null fingerprint (#641).
    statements: ["ALTER TABLE command_outcomes ADD COLUMN request_fingerprint TEXT"],
  },
  {
    step: 32,
    name: "inbox_collection",
    statements: [
      "ALTER TABLE inbox ADD COLUMN collect_by INTEGER",
      "CREATE INDEX inbox_collection ON inbox (mailbox, recipient_generation, collect_by, sequence) WHERE +collect_by IS NOT NULL AND state IN ('created', 'handed_over')",
    ],
  },
  {
    step: 33,
    name: "person_sent",
    // Every released MessageStored carries the sending person here, including
    // replies and multicast. One index entry per send, whatever its fan-out.
    statements: [
      "CREATE INDEX person_sent ON events(json_extract(payload,'$.sender.person'), sequence) WHERE type='MessageStored' AND json_extract(payload,'$.sender.kind')='person'",
    ],
  },
  {
    step: 34,
    name: "membership_report",
    // No row until a producer knows the object's own workspace name.
    // Revision zero is a valid initial snapshot, distinct from no report.
    statements: [
      `CREATE TABLE membership_report (
  only INTEGER PRIMARY KEY CHECK (only = 1),
  workspace TEXT NOT NULL CHECK (typeof(workspace) = 'text' AND length(workspace) > 0),
  scheduled_revision INTEGER NOT NULL CHECK (typeof(scheduled_revision) = 'integer' AND scheduled_revision >= 0)
) WITHOUT ROWID`,
    ],
  },
];
