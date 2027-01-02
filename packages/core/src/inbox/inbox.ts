import { z } from "zod";
import { type ReliedGrant, reliedGrant, storedReliedGrant } from "../authority/authority.ts";
import {
  checkCollectionTime,
  Delivery,
  type DeliveryCreated,
  type DeliveryEvent,
  type DeliveryReturned,
  GIVEN_RETURN_REASONS,
  type GivenReturnReason,
} from "../delivery/delivery.ts";
import { type DeliveryId, deliveryId } from "../delivery-id/delivery-id.ts";
import type { StoredEvent } from "../event/event.ts";
import { jsonText } from "../json/json-text.ts";
import { MESSAGE_BODY_MAX_BYTES } from "../message-body/message-body.ts";
import { type MessageId, messageId } from "../message-id/message-id.ts";
import { type MessageKind, storedMessageKind } from "../message-kind/message-kind.ts";
import {
  type DeliveryRecipient,
  type MessageSender,
  storedDeliveryRecipient,
  storedMessageSender,
  storedPositionId,
} from "../message-party/message-party.ts";
import { storedMessageReference } from "../message-reference/message-reference.ts";
import type { EventBody } from "../model/model.ts";
import type { PositionId } from "../position-id/position-id.ts";
import type { Projector } from "../projection/projection.ts";
import type { Result } from "../result/result.ts";
import type { SqlValue, StorageRow, StorageTransaction } from "../storage/storage.ts";
import { type Instant, storedInstant } from "../time/time.ts";
import { storedTopologyName } from "../topology-document/topology-document.ts";
import type { TopologyName } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// The inbox: every mailbox's deliveries, in the order they were created. A
// mailbox is a query model, not a model: the set of one recipient's
// deliveries, built from delivery streams alone. One decision is given what
// was read of it, `lapseAsk`, which records a position's unread mail as the
// owners approved on #14; no other decision reads it. An operation may, to
// find which delivery streams a command should name.

/** The most deliveries one read of the inbox returns. */
export const INBOX_PAGE_MAX = 100;

/**
 * One recipient's mailbox: a position's, or a person's across every role
 * they received mail under. A position's mailbox also holds the mail for one
 * session of it (#360), which a read gives only when it names that session:
 * with `session`, the generation of the session reading, a read gives the
 * position's mail and that session's own; without it, the position's mail
 * alone, so a read that names no session never gives one session's mail to
 * another, or a session's mail to a count or a return that does not know of it.
 */
export type Mailbox =
  | { readonly kind: "position"; readonly position: PositionId; readonly session?: number }
  | { readonly kind: "person"; readonly person: string };

/**
 * Where a delivery is in its lifecycle, as its events report it: `created`,
 * then `handed_over` from its first handover on, `receipt_acked` from its
 * first receipt, and `done` from its processing ack, by which the recipient
 * says it is done with the message, which ends it. A handover after an ack
 * leaves it as it is.
 */
export type InboxState = "created" | "handed_over" | "receipt_acked" | "done";

/**
 * A state a row of the inbox can hold: one a mailbox shows, or `returned`,
 * for a delivery returned to its sender once its position's drain ended or,
 * for one session's mail, once a later session was bound. No
 * read of a mailbox gives a returned delivery: it is no longer the
 * recipient's, and the sender's mailbox lists the return instead.
 */
type StoredState = InboxState | "returned";

/** One delivery as its recipient's mailbox shows it. The body and the authority stamp are fetched, not listed. */
export type InboxEntry = {
  /** The log sequence number of the delivery's `DeliveryCreated`: a read after it returns the deliveries that follow. */
  readonly cursor: number;
  readonly delivery: DeliveryId;
  readonly message: MessageId;
  /** The mailbox's owner, with the role a person received it under. */
  readonly recipient: DeliveryRecipient;
  readonly sender: MessageSender;
  readonly kind: MessageKind;
  readonly bodyBytes: number;
  readonly reference?: string;
  /** When the delivery was created: when its message was stored. */
  readonly createdAt: Instant;
  readonly collectBy?: Instant;
  readonly state: InboxState;
};

/**
 * A directive to a position with no processing ack, with the grant its stamp
 * says it was sent under. Only a plan reads it, to judge whether that grant
 * outlives an apply; no inbox answer carries the grant.
 */
export type OpenDirective = {
  readonly delivery: DeliveryId;
  readonly message: MessageId;
  readonly sender: MessageSender;
  readonly createdAt: Instant;
  readonly relied: ReliedGrant;
};

/**
 * One read of a mailbox: its deliveries after the cursor given, in order, and
 * the cursor to read the next page from. `next` is the cursor of the last
 * entry, or the cursor given when there is none.
 */
export type InboxPage = { readonly entries: readonly InboxEntry[]; readonly next: number };

/**
 * One delivery returned to its sender, as the sender's mailbox will list it:
 * a position's that retired with the delivery uncollected, by a drain's end
 * or an apply that found no session bound, or one session's that a later
 * binding or the position's retiring found not done, never a person's.
 */
export type ReturnEntry = {
  /** The log sequence number of the delivery's `DeliveryReturned`. */
  readonly cursor: number;
  readonly delivery: DeliveryId;
  readonly message: MessageId;
  /** The position the delivery was to, or whose session it was to: one whose drain ended, or a later session of which was bound. */
  readonly recipient: PositionId;
  readonly sender: MessageSender;
  readonly kind: MessageKind;
  readonly reason: GivenReturnReason;
  /** When the control plane returned it. */
  readonly returnedAt: Instant;
};

/** A return as {@link readReturn} reads it: the entry, and when the message was sent and what it referred to. */
export type ReturnedEntry = ReturnEntry & {
  /** When its delivery was created, as the inbox row recorded it. */
  readonly sentAt: Instant;
  readonly reference?: string;
};

/** One read of a sender's returns: those after the cursor given, in order, and the cursor to read the next page from. */
export type ReturnPage = { readonly entries: readonly ReturnEntry[]; readonly next: number };

/**
 * Keeps the `inbox` table: one row per delivery, keyed by the log sequence
 * number of its `DeliveryCreated`, with its mailbox, its state and the grant
 * its stamp names. Version 2 added the grant, so a workspace written before
 * it rebuilds the table and finds every earlier delivery's. Version 3 added
 * the generation of the session whose receipt the row last took, so an
 * owner's list can count mail an earlier session acked as unread by the
 * session now bound (second review of #256). Version 4 moves a returned
 * delivery's row to `returned`, which no read of the recipient's mailbox
 * gives, and keeps the `inbox_returns` table: one row per return, keyed by
 * the log sequence number of its `DeliveryReturned`, in the sender's
 * mailbox (#259). Version 5 calls the state a
 * processing ack leaves `done`, where it was `processing_acked`, so a
 * workspace written before it rebuilds the table on the open that runs
 * schema step 15, which moves the partial index to the new word (#296).
 * Version 6 keeps the mailbox and the session generation of each delivery's
 * sender in columns of their own, which schema step 19 adds and indexes, so a
 * session can list the mail it sent (#348); a workspace written before it
 * rebuilds the table on the open that runs that step. Version 7 keeps, in a
 * column of its own that schema step 21 adds, the generation of the one
 * session a delivery is for, or NULL for mail to a position or a person, so a
 * read of a position's mailbox gives a session's mail to that session alone
 * (#360); a workspace written before it rebuilds the table on the open that
 * runs that step. Version 8 projects the optional collection limit added by step 32.
 */
export const inboxProjector: Projector<EventBody<DeliveryEvent>> = {
  name: "inbox",
  version: 8,
  source: Delivery,
  tables: ["inbox", "inbox_returns"],
  async project(tx, event) {
    switch (event.type) {
      case "DeliveryCreated":
        await insertEntry(tx, event);
        return;
      case "DeliveryHandedOver":
        // Only from created: a later handover leaves the state, and so does one after an ack.
        await updateState(tx, { delivery: event.stream.id, from: "created", to: "handed_over" });
        return;
      // From whatever the row is: the delivery decided the acks' order, and a
      // later session's receipt leaves it receipt acked.
      case "ReceiptAcked":
        await takeReceipt(tx, { delivery: event.stream.id, generation: event.payload.generation });
        return;
      case "ProcessingAcked":
        await updateState(tx, { delivery: event.stream.id, to: "done" });
        return;
      // A named session or a group's position can also return mail after
      // receipt. A numbered position returns only uncollected mail.
      case "DeliveryReturned":
        if (event.payload.recipient.kind === "group_position") {
          // Sent shows the session the group position returned mail from.
          // The return ends the delivery, so no open mail changes hands.
          const { position, generation } = event.payload.recipient;
          const recipient: DeliveryRecipient = { kind: "session", position, generation };
          await tx.exec(
            "UPDATE inbox SET state = 'returned', recipient = ?, recipient_generation = ? WHERE delivery_id = ?",
            [JSON.stringify(recipient), generation, event.stream.id],
          );
        } else {
          await updateState(tx, { delivery: event.stream.id, to: "returned" });
        }
        await insertReturn(tx, event);
        return;
      default:
        return unreachable(event);
    }
  },
};

/**
 * The deliveries in `mailbox` after `after`, in the order of their
 * `DeliveryCreated` sequence numbers, whatever their state, at most `limit`.
 * Start at 0, then pass the page's `next`: an old cursor returns the same
 * deliveries in the same order, with their states as they are now.
 *
 * Throws when `after` is not an integer of zero or more, or `limit` is not an
 * integer from 1 to {@link INBOX_PAGE_MAX}: the operation that reads the
 * inbox parses what its caller asked for first. Throws on a row that does not
 * parse: only the inbox's projector writes the table.
 */
export function readInbox(tx: StorageTransaction, read: InboxRead): Promise<InboxPage> {
  return readPage(tx, { read, where: NOT_RETURNED });
}

// Only mail without a receipt can expire. A later session may still read
// mail its predecessor collected, even after the deadline.
const AVAILABLE = " AND (collect_by IS NULL OR collect_by >= ? OR state IN ('receipt_acked', 'done'))";
export const COLLECTION_BATCH = 16;

/** Read a visible page and bounded expiry candidates together. Expiry ignores the cursor, including
 * mail already offered. Filter the whole mailbox before limiting the page. */
export async function readForReceive(
  tx: StorageTransaction,
  read: InboxRead & { readonly now: Instant; readonly openOnly?: boolean },
): Promise<{
  readonly entries: readonly InboxEntry[];
  readonly next: number;
  readonly expired: readonly DeliveryId[];
}> {
  checkPage(read);
  const { mailbox, after, limit, now } = read;
  const session = sessionCondition(mailbox);
  const params = [mailboxKey(mailbox), ...session.params];
  const open = read.openOnly ? " AND state <> 'done'" : "";
  const select = `SELECT ${COLUMNS.join(", ")} FROM inbox WHERE mailbox = ?${session.sql}`;
  // Seek by equality in each recipient's deadline index. The unary plus
  // in the partial index and here prevents SQLite turning IS NOT NULL into
  // a range seek, which costs a row even on an empty index. Test the time
  // outside the limit: once a deadline is in the future, so is every later
  // one. This also avoids walking another session's private mail.
  const generations =
    mailbox.kind !== "position" ? [] : mailbox.session === undefined ? [null] : [null, mailbox.session];
  const expiredPart = `UNION ALL SELECT * FROM (
    SELECT ${COLUMNS.join(", ")} FROM inbox INDEXED BY inbox_collection
    WHERE mailbox = ? AND recipient_generation IS ? AND +collect_by IS NOT NULL AND ${UNRECEIPTED}
    ORDER BY collect_by, sequence LIMIT ${COLLECTION_BATCH}
  ) WHERE collect_by < ?`;
  const rows = await tx.query(
    `SELECT * FROM (${select} AND sequence > ?${open}${NOT_RETURNED}${AVAILABLE} ORDER BY sequence LIMIT ?)
     ${generations.map(() => expiredPart).join(" ")}`,
    [...params, after, now, limit, ...generations.flatMap((generation) => [mailboxKey(mailbox), generation, now])],
  );
  const entries: InboxEntry[] = [];
  const expired: InboxEntry[] = [];
  for (const row of rows) {
    const entry = parseRow(row);
    if (
      entry.collectBy !== undefined &&
      entry.collectBy < now &&
      (entry.state === "created" || entry.state === "handed_over")
    )
      expired.push(entry);
    else entries.push(entry);
  }
  // UNION ALL promises no order. Sort just the bounded results here so
  // the SQL engine need not materialize another sorted table on every ask.
  entries.sort((a, b) => a.cursor - b.cursor);
  expired.sort((a, b) => a.cursor - b.cursor);
  return {
    entries,
    expired: expired.slice(0, COLLECTION_BATCH).map((entry) => entry.delivery),
    next: entries.at(-1)?.cursor ?? after,
  };
}

const NOT_RETURNED = ` AND state <> '${"returned" satisfies StoredState}'`;

/**
 * The open mail in `mailbox` after `after`: its deliveries with no
 * processing ack, whatever else they have, in the order of their
 * `DeliveryCreated` sequence numbers, at most `limit`, read and paged as
 * {@link readInbox} reads and pages. A page's `next` is the cursor of its
 * last entry, or the cursor given when there is none, so a delivery
 * processed between two reads is not returned by the second and moves no
 * cursor.
 *
 * Throws as {@link readInbox} does.
 */
export function readOpenDeliveries(tx: StorageTransaction, read: InboxRead): Promise<InboxPage> {
  // The state is a constant of the code written into the text, not a bound
  // value, so SQLite can match the condition of the partial index
  // `inbox_open` when it prepares the statement, on any build.
  return readPage(tx, { read, where: ` AND state <> '${INBOX_STATES.done}'${NOT_RETURNED}` });
}

/**
 * The directives in a position's mailbox with no processing ack, in the
 * order of their `DeliveryCreated` sequence numbers, each with the grant its
 * stamp names. Every one is read: a plan judges them all, and a directive
 * leaves the list only by its recipient's processing ack.
 *
 * Throws on a row that does not parse.
 */
export async function readOpenDirectives(
  tx: StorageTransaction,
  position: PositionId,
  now?: Instant,
): Promise<readonly OpenDirective[]> {
  // The state and the kind are constants of the code written into the text,
  // as readOpenDeliveries writes the state, so the partial index serves the read.
  // Every session's directives are read with the position's, whatever their
  // generation, since each relies on a grant as the position's own do (#360).
  const rows = await tx.query(
    `SELECT ${COLUMNS.join(", ")} FROM inbox WHERE mailbox = ? AND state <> '${INBOX_STATES.done}'${NOT_RETURNED} AND kind = '${DIRECT}'${now === undefined ? "" : AVAILABLE} ORDER BY sequence`,
    [mailboxKey({ kind: "position", position }), ...(now === undefined ? [] : [now])],
  );
  return rows.map((row) => {
    const { entry, relied } = parseStoredRow(row);
    return {
      delivery: entry.delivery,
      message: entry.message,
      sender: entry.sender,
      createdAt: entry.createdAt,
      relied,
    };
  });
}

const DIRECT = "direct" satisfies MessageKind;

/**
 * The cursor of the last delivery in `mailbox`, whatever its state, or 0 for
 * a mailbox with none: a read from it returns only deliveries created later.
 *
 * Throws on a row that does not parse, as {@link readInbox} does.
 */
export async function lastCursor(tx: StorageTransaction, mailbox: Mailbox): Promise<number> {
  const session = sessionCondition(mailbox);
  const rows = await tx.query(
    `SELECT ${COLUMNS.join(", ")} FROM inbox WHERE mailbox = ?${session.sql}${NOT_RETURNED} ORDER BY sequence DESC LIMIT 1`,
    [mailboxKey(mailbox), ...session.params],
  );
  return rows.map(parseRow).at(0)?.cursor ?? 0;
}

/**
 * How many deliveries in `mailbox` are open: those with no processing
 * ack, whatever else they have, as {@link readOpenDeliveries} reads them.
 *
 * Throws on a row that does not parse.
 */
export async function countOpenDeliveries(tx: StorageTransaction, mailbox: Mailbox): Promise<number> {
  // The state is written into the text as readOpenDeliveries writes it, so the partial index serves the count.
  const session = sessionCondition(mailbox);
  const rows = await tx.query(
    `SELECT COUNT(*) AS open FROM inbox WHERE mailbox = ?${session.sql} AND state <> '${INBOX_STATES.done}'${NOT_RETURNED}`,
    [mailboxKey(mailbox), ...session.params],
  );
  return countRow.parse(rows[0]).open;
}

const countRow = z.strictObject({ open: z.int().min(0) });

/**
 * The open mail to `position` and to any of its sessions, whichever is
 * current: what a plan tells an owner the position holds, which every count
 * of what goes back is within (#360, part 4).
 */
export async function countOpenToPosition(tx: StorageTransaction, position: PositionId, now: Instant): Promise<number> {
  const rows = await tx.query(
    `SELECT COUNT(*) AS open FROM inbox WHERE mailbox = ? AND state <> '${INBOX_STATES.done}'${NOT_RETURNED}${AVAILABLE}`,
    [mailboxKey({ kind: "position", position }), now],
  );
  return countRow.parse(rows[0]).open;
}

// What goes back to its senders when a position or one of its sessions
// ends (#360): the deliveries the recipient is not done with that went back
// to nobody yet. A position's mail goes back only where no session collected
// it, acking its receipt: a receipt keeps it, its sender's to follow up. One
// session's mail goes back whenever that session ends before it is done with
// it, a receipt included, which the return records as `taken` (26 Dec 2026,
// the maintainer's ruling on #360): no later session can see it, so kept it
// would stay open where nobody could ever close it. It is the one rule a
// return, a plan's count and an apply's count of what it left all read, so
// the three cannot disagree; a state added to the inbox is a key the
// compiler asks for here, under each kind. The decision that returns one,
// `Delivery.returnToSender`, holds the same rule over the delivery's own
// states and throws for any other, so a change here changes it too. `done`
// and `returned` are held false by the type: the reads keep the partial
// index's own condition beside the list, so a done row could never be read
// back, and a mailbox's page refuses a returned row, which is its sender's to
// read as a return.
const GOES_BACK: {
  readonly [Recipient in "position" | "session"]: {
    readonly [State in StoredState]: State extends "done" | "returned" ? false : boolean;
  };
} = {
  position: { created: true, handed_over: true, receipt_acked: false, done: false, returned: false },
  session: { created: true, handed_over: true, receipt_acked: true, done: false, returned: false },
};

// The states of a kind that stay, written into the text as constants of the
// code. The list names the states that stay, not those that go back, so a
// row in a state this code does not know, which a later server rolled back
// from may have written, is read and refused rather than passed over: a
// return then throws and keeps the mark that it is due for the server that
// knows the state, and a count counts it.
function staying(recipient: keyof typeof GOES_BACK): string {
  return Object.entries(GOES_BACK[recipient])
    .filter(([state, back]) => !back && state !== "done")
    .map(([state]) => `'${state}'`)
    .join(", ");
}

// The partial index's own condition first, so `inbox_open` serves the read.
const OPEN = ` AND state <> '${"done" satisfies StoredState}'`;
const POSITION_GOING_BACK = `recipient_generation IS NULL AND state NOT IN (${staying("position")})`;
const SESSION_GOING_BACK = `recipient_generation IS NOT NULL AND state NOT IN (${staying("session")})`;

/**
 * Whose end sends mail back: a position's, which retired, and every one of
 * its sessions' with it, whichever generation each delivery is for, since
 * none of them holds the position now; or the sessions of a position bound
 * before `generation`, which a later binding replaced while the position
 * stays held.
 */
export type GoingBack =
  | { readonly kind: "position_ended"; readonly position: PositionId }
  | { readonly kind: "group_ended"; readonly position: PositionId }
  | { readonly kind: "sessions_before"; readonly position: PositionId; readonly generation: number };

function goingBackCondition(from: GoingBack): { readonly sql: string; readonly params: readonly SqlValue[] } {
  switch (from.kind) {
    case "group_ended":
      // The same states go back for mail addressed to the group position and to one generation.
      return { sql: `${OPEN} AND state NOT IN (${staying("session")})`, params: [] };
    case "position_ended":
      return { sql: `${OPEN} AND ((${POSITION_GOING_BACK}) OR (${SESSION_GOING_BACK}))`, params: [] };
    case "sessions_before":
      if (!Number.isSafeInteger(from.generation) || from.generation < 1) {
        throw new RangeError(`A generation out of range: ${from.generation}`);
      }
      return { sql: `${OPEN} AND ${SESSION_GOING_BACK} AND recipient_generation < ?`, params: [from.generation] };
    default:
      return unreachable(from);
  }
}

/** What a read of the mail going back asks for: whose end, and a page of it as {@link InboxRead} gives one. */
export type GoingBackRead = { readonly from: GoingBack; readonly after: number; readonly limit: number };

/**
 * The deliveries that go back to their senders at the end `from` names, in
 * the order of their `DeliveryCreated` sequence numbers, at most `limit`,
 * read and paged as {@link readInbox} reads and pages: the page holds only
 * such deliveries, so a full page may have more after it, and a short one is
 * the last.
 *
 * Throws as {@link readInbox} does.
 */
export async function readGoingBack(tx: StorageTransaction, read: GoingBackRead): Promise<InboxPage> {
  const { from, after, limit } = read;
  checkPage({ after, limit });
  const condition = goingBackCondition(from);
  const rows = await tx.query(
    `SELECT ${COLUMNS.join(", ")} FROM inbox WHERE mailbox = ? AND sequence > ?${condition.sql} ORDER BY sequence LIMIT ?`,
    [mailboxKey({ kind: "position", position: from.position }), after, ...condition.params, limit],
  );
  const entries = rows.map(parseRow);
  return { entries, next: entries.at(-1)?.cursor ?? after };
}

/**
 * How many deliveries go back to their senders at the end `from` names: the
 * rows {@link readGoingBack} reads, counted without reading them (#326). A
 * row in a state this code does not know is counted, as it is still to go
 * back: the read refuses it, and the return's mark stays for the server that
 * knows the state.
 */
export async function countGoingBack(tx: StorageTransaction, from: GoingBack, now?: Instant): Promise<number> {
  const condition = goingBackCondition(from);
  const rows = await tx.query(
    `SELECT COUNT(*) AS open FROM inbox WHERE mailbox = ?${condition.sql}${now === undefined ? "" : AVAILABLE}`,
    [
      mailboxKey({ kind: "position", position: from.position }),
      ...condition.params,
      ...(now === undefined ? [] : [now]),
    ],
  );
  return countRow.parse(rows[0]).open;
}

/**
 * The mail in a position's mailbox that the session now bound has not read:
 * how many deliveries have no receipt ack from that session, whether handed
 * over or not, and when the oldest of them was created. A listener `--once`
 * prints a notice and ends, so a session gone after its listener printed
 * leaves a delivery handed over and unacknowledged, which is unread as much
 * as one never handed over; and a session replaced after it acked a receipt
 * leaves mail its successor has not read, which the core treats as unread
 * too, refusing that successor's processing ack until it acks the receipt.
 */
export type Unread =
  | { readonly kind: "none" }
  | {
      readonly kind: "waiting";
      readonly count: number;
      readonly earliestCollectBy?: Instant;
      readonly oldestAt: Instant;
    };

/**
 * A retired position has no successor to read another session's receipts.
 * Count uncollected copies across generations, but keep only receipts that
 * stay after returns. Group and session copies go back even when taken.
 */
export async function readRetiredMail(
  tx: StorageTransaction,
  read: { readonly position: PositionId; readonly origin: "numbered" | "group"; readonly now: Instant },
): Promise<{ readonly unread: Unread; readonly takenUnfinished: number }> {
  const rows = await tx.query(
    `SELECT COUNT(*) FILTER (WHERE ${UNRECEIPTED}) AS unread,
       MIN(created_at) FILTER (WHERE ${UNRECEIPTED}) AS oldest,
       MIN(collect_by) FILTER (WHERE ${UNRECEIPTED}) AS earliest,
       COUNT(*) FILTER (WHERE recipient_generation IS NULL AND ${RECEIPTED}) AS taken
     FROM inbox WHERE mailbox = ?${OPEN}${NOT_RETURNED}${AVAILABLE}`,
    [mailboxKey({ kind: "position", position: read.position }), read.now],
  );
  const { taken, ...waiting } = z.looseObject({ taken: z.int().min(0) }).parse(rows[0]);
  return { unread: unreadRow.parse(waiting), takenUnfinished: read.origin === "group" ? 0 : taken };
}

/**
 * The unread mail in `position`'s mailbox for the session of `generation`,
 * the binding now current, or none when no session is bound: its deliveries
 * in state `created` or `handed_over`, and those in state `receipt_acked`
 * whose receipt came from another session, counted, with the creation time
 * of the oldest. With no session bound every receipt is another's.
 *
 * Throws on a row that does not parse.
 */
export async function readUnread(
  tx: StorageTransaction,
  read: { readonly position: PositionId; readonly generation: number | undefined; readonly now: Instant },
): Promise<Unread> {
  const mailbox: Mailbox = {
    kind: "position",
    position: read.position,
    ...(read.generation === undefined ? {} : { session: read.generation }),
  };
  const session = sessionCondition(mailbox);
  const unread = unreadCondition(read.generation);
  const rows = await tx.query(
    `SELECT COUNT(*) AS unread, MIN(created_at) AS oldest, MIN(CASE WHEN ${UNRECEIPTED} THEN collect_by END) AS earliest FROM inbox WHERE mailbox = ?${session.sql}${unread.sql}${AVAILABLE}`,
    [mailboxKey(mailbox), ...session.params, ...unread.params, read.now],
  );
  return unreadRow.parse(rows[0]);
}

/**
 * The mail the session of `generation` has not read, as {@link readUnread}
 * counts it: not yet done, and either
 * no receipt was acked for it or another session acked the receipt, since a
 * receipt an earlier session of the position acked is not this one's. The
 * states are constants of the code written into the text, as each partial
 * index's condition is. With no session bound, every receipt is another's.
 * `state <> 'done'` comes first so the index of open mail serves a count.
 * {@link readUnacked} lists the same mail from the same two states, by parts
 * rather than by this condition, so the two agree only while every receipt
 * names its generation, which a row acked with none would break: this
 * counts it and no part lists it (#523).
 */
function unreadCondition(generation: number | undefined): {
  readonly sql: string;
  readonly params: readonly SqlValue[];
} {
  return {
    sql: ` AND state <> '${INBOX_STATES.done}' AND (${UNRECEIPTED} OR (${RECEIPTED} AND receipt_generation IS NOT ?))`,
    params: [generation ?? null],
  };
}

/**
 * A read of the notices a session was given and has not acked receipt of:
 * the session's position and generation, and the cursors (`after`,
 * `through`] it covers, at most `limit` of them.
 */
export type UnackedRead = {
  readonly now: Instant;
  readonly position: PositionId;
  readonly generation: number;
  readonly after: number;
  readonly through: number;
  readonly limit: number;
};

/**
 * The deliveries in the mailbox of `position`'s session of `generation`,
 * the position's mail and that session's own, whose cursors are after
 * `after` and no later than `through`, that the session has not read as
 * {@link readUnread} counts: still created or handed over, or acked by
 * another session, so a receipt an earlier session of the position acked is
 * not this one's (#523). Oldest first, at most `limit`, paged as
 * {@link readInbox} pages. It records nothing: a delivery never handed over
 * is listed as it stands, and listing it hands nothing over.
 *
 * Each part of the mail is read through its own partial index, and the
 * parts merged, so the read never passes over mail the session acked receipt
 * of, however much of it waits to be done (the owners' comment on #523): the
 * mail no receipt was acked for, and the receipts of each other generation,
 * one part each, found by {@link receiptGenerations}. A receipt in a
 * position's mailbox always names the generation of the session that acked
 * it, since step 11's rebuild, so none is left out for naming none. Each
 * part reads at most `limit` rows, besides any of the session's own mail
 * between them for another session, so a page reads at most `limit` rows
 * for each generation besides this one with a receipt not done, and one more
 * part's worth: an earlier session's run of receipts left open costs no more
 * than one page of it.
 *
 * Throws as {@link readInbox} does, and on a `through` before `after` or not
 * a safe integer.
 */
export async function readUnacked(tx: StorageTransaction, read: UnackedRead): Promise<InboxPage> {
  const { after, through, limit } = read;
  checkPage({ after, limit });
  if (!Number.isSafeInteger(through) || through < after) {
    throw new RangeError(`Inbox cursor out of range: through ${through}, after ${after}`);
  }
  const mailbox: Mailbox = { kind: "position", position: read.position, session: read.generation };
  const key = mailboxKey(mailbox);
  const session = sessionCondition(mailbox);
  // `INDEXED BY` holds each part to its index: with no statistics the
  // planner reads a part through the mailbox's whole index instead.
  const part = async (index: "inbox_unreceipted" | "inbox_receipted", condition: string, params: readonly SqlValue[]) =>
    (
      await tx.query(
        `SELECT ${COLUMNS.join(", ")} FROM inbox INDEXED BY ${index} WHERE mailbox = ? AND ${condition}${session.sql} AND sequence > ? AND sequence <= ? ORDER BY sequence LIMIT ?`,
        [key, ...params, ...session.params, after, through, limit],
      )
    ).map(parseRow);
  const others = (await receiptGenerations(tx, key)).filter((generation) => generation !== read.generation);
  const parts = [
    await part("inbox_unreceipted", `${UNRECEIPTED} AND (collect_by IS NULL OR collect_by >= ?)`, [read.now]),
  ];
  for (const generation of others) {
    parts.push(await part("inbox_receipted", `${RECEIPTED} AND receipt_generation = ?`, [generation]));
  }
  const entries = parts
    .flat()
    .sort((one, other) => one.cursor - other.cursor)
    .slice(0, limit);
  return { entries, next: entries.at(-1)?.cursor ?? after };
}

/**
 * The generations of the sessions whose acked receipts in mailbox `key` are
 * not yet done, smallest first: one seek of `inbox_receipted` for each, so
 * finding them reads no receipt but the first of each generation.
 */
async function receiptGenerations(tx: StorageTransaction, key: string): Promise<readonly number[]> {
  const next = (bound: string) =>
    `SELECT MIN(receipt_generation) FROM inbox INDEXED BY inbox_receipted WHERE mailbox = ? AND ${RECEIPTED} AND receipt_generation ${bound}`;
  const rows = await tx.query(
    `WITH RECURSIVE generations(generation) AS (${next("IS NOT NULL")} UNION ALL SELECT (${next("> generations.generation")}) FROM generations WHERE generation IS NOT NULL) SELECT generation FROM generations WHERE generation IS NOT NULL`,
    [key, key],
  );
  return rows.map((row) => z.int().parse(row.generation));
}

const unreadRow = z
  .union([
    z.strictObject({ unread: z.literal(0), oldest: z.null(), earliest: z.null() }),
    z.strictObject({
      unread: z.int().min(1),
      oldest: storedInstant,
      earliest: storedInstant.nullable(),
    }),
  ])
  .transform(
    (row): Unread =>
      row.oldest === null
        ? { kind: "none" }
        : {
            kind: "waiting",
            count: row.unread,
            oldestAt: row.oldest,
            ...(row.earliest === null ? {} : { earliestCollectBy: row.earliest }),
          },
  );

/**
 * The returns in the sender's mailbox `mailbox` after `after`, in the order
 * of their `DeliveryReturned` sequence numbers, at most `limit`, paged as
 * {@link readInbox} pages. A position's returns are every session's of that
 * position, as its mailbox is, whichever generation sent the message.
 *
 * Throws as {@link readInbox} does.
 */
export async function readReturns(tx: StorageTransaction, read: InboxRead): Promise<ReturnPage> {
  const { mailbox, after, limit } = read;
  checkPage(read);
  const rows = await tx.query(
    `SELECT ${RETURN_COLUMNS.join(", ")} FROM inbox_returns WHERE mailbox = ? AND sequence > ? ORDER BY sequence LIMIT ?`,
    [mailboxKey(mailbox), after, limit],
  );
  const entries = rows.map(parseReturnRow);
  return { entries, next: entries.at(-1)?.cursor ?? after };
}

/**
 * The cursor of the last return in the sender's mailbox `mailbox`, the log
 * sequence number of its `DeliveryReturned`, or 0 for a mailbox with none.
 *
 * Throws on a row that does not parse, as {@link readReturns} does.
 */
export async function lastReturnCursor(tx: StorageTransaction, mailbox: Mailbox): Promise<number> {
  const rows = await tx.query(
    `SELECT ${RETURN_COLUMNS.join(", ")} FROM inbox_returns WHERE mailbox = ? ORDER BY sequence DESC LIMIT 1`,
    [mailboxKey(mailbox)],
  );
  return rows.map(parseReturnRow).at(0)?.cursor ?? 0;
}

/**
 * One return in the sender's mailbox `mailbox`, with what its delivery's
 * row recorded of the send, or `undefined` when no return of that delivery
 * is in that mailbox: one that does not exist and one in another sender's
 * mailbox read alike, so a caller learns nothing of returns that are not
 * its own.
 *
 * Throws on a row that does not parse, as {@link readReturns} does, and on a
 * return whose delivery has no row of its own, which the projector always
 * keeps.
 */
export async function readReturn(
  tx: StorageTransaction,
  read: { readonly mailbox: Mailbox; readonly delivery: DeliveryId },
): Promise<ReturnedEntry | undefined> {
  const { mailbox, delivery } = read;
  const rows = await tx.query(
    `SELECT ${RETURN_COLUMNS.join(", ")} FROM inbox_returns WHERE delivery_id = ? AND mailbox = ?`,
    [delivery, mailboxKey(mailbox)],
  );
  const entry = rows.map(parseReturnRow).at(0);
  if (entry === undefined) return undefined;
  const sent = await tx.query("SELECT created_at, reference FROM inbox WHERE delivery_id = ?", [delivery]);
  const parsed = sentRow.safeParse(sent.at(0));
  if (!parsed.success) {
    throw new Error(`The inbox row of returned delivery ${delivery} does not parse:\n${z.prettifyError(parsed.error)}`);
  }
  const { created_at: sentAt, reference } = parsed.data;
  return { ...entry, sentAt, ...(reference === null ? {} : { reference }) };
}

/** One descending conversation batch, scoped to the person's own copies before any grouping. */
export async function personalCopies(
  tx: StorageTransaction,
  read: { readonly person: string; readonly through: number; readonly limit: number },
): Promise<
  readonly { readonly entry: InboxEntry; readonly topology: TopologyName; readonly otherRecipients: number }[]
> {
  const rows = await tx.query(
    `SELECT i.*, ${personalTopology} AS topology, o.others
 FROM inbox i ${creation}
 LEFT JOIN message_others o ON o.message=i.message_id
 WHERE i.mailbox=? AND i.sequence<=? AND i.state<>'returned'
 ORDER BY i.sequence DESC LIMIT ?`,
    [mailboxKey({ kind: "person", person: read.person }), read.through, read.limit],
  );
  return rows.map((row) => {
    const entry = parseRow(row);
    if (entry.recipient.kind !== "person" || entry.recipient.person !== read.person)
      throw new Error("Inconsistent personal copy");
    return {
      entry,
      topology: storedTopologyName.parse(row.topology),
      otherRecipients: z.int().nonnegative().parse(row.others),
    };
  });
}

/** Seek the copies a person's message recorded, including returns, in one query per displayed send. */
export async function personalOutcomes(
  tx: StorageTransaction,
  read: { readonly person: string; readonly message: MessageId; readonly deliveries: readonly DeliveryId[] },
): Promise<ReadonlyMap<DeliveryId, SentEntry>> {
  const rows = await tx.query(
    `${SENT_SELECT} WHERE inbox.delivery_id IN (SELECT value FROM json_each(?)) AND inbox.message_id=? AND inbox.sender_mailbox=?`,
    [JSON.stringify(read.deliveries), read.message, mailboxKey({ kind: "person", person: read.person })],
  );
  return new Map(rows.map(parseSentRow).map((copy) => [copy.delivery, copy]));
}

/** The most deliveries one read of a session's sent mail returns (#348). */
export const SENT_PAGE_MAX = 20;

/** The session whose sent mail is read: a position and its generation. */
export type SentBy = { readonly position: PositionId; readonly generation: number };

/**
 * Which of a session's sent deliveries a read gives: all, or those still
 * created or handed over, whose receipt no session acked and which did not
 * come back.
 */
export type SentFilter = "all" | "receipt_not_acked";

/**
 * A delivery as its sender reads it: what the send recorded and the state the
 * delivery stands in, with the reason it came back when it did. No time a
 * state was reached is kept here, only the state (the lead's ruling on #348).
 */
export type SentEntry = {
  readonly collectBy?: Instant;
  readonly cursor: number;
  readonly delivery: DeliveryId;
  readonly message: MessageId;
  readonly recipient: DeliveryRecipient;
  readonly kind: MessageKind;
  readonly reference?: string;
} & ({ readonly state: InboxState } | { readonly state: "returned"; readonly reason: GivenReturnReason });

/** A page of sent mail, newest first, and whether one more delivery follows it. */
export type SentPage = { readonly entries: readonly SentEntry[]; readonly more: boolean };

/**
 * The deliveries `read.by` sent, newest first: those before the cursor
 * `before`, or the newest when it is absent, at most `limit`, and only those
 * the filter gives. Only that session's: an earlier session's of the same
 * position are not its own. The filter is in the query, so a page is full
 * whenever enough deliveries the filter gives follow, and `more` says one
 * more of them does.
 *
 * Throws when `before` is not a positive integer or `limit` is not an integer
 * from 1 to {@link SENT_PAGE_MAX}, and on a row that does not parse.
 */
export async function readSent(
  tx: StorageTransaction,
  read: {
    readonly by: SentBy;
    readonly before: number | undefined;
    readonly limit: number;
    readonly filter: SentFilter;
  },
): Promise<SentPage> {
  const { by, before, limit, filter } = read;
  if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) {
    throw new RangeError(`Sent cursor out of range: before ${before}`);
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > SENT_PAGE_MAX) {
    throw new RangeError(`Sent limit out of range: ${limit}, not 1 to ${SENT_PAGE_MAX}`);
  }
  // Created and handed over are the states with no receipt acked; returned is
  // left out, since a return is no longer the sender's to wait on.
  const waiting =
    filter === "receipt_not_acked"
      ? ` AND inbox.state IN ('${INBOX_STATES.created}', '${INBOX_STATES.handed_over}')`
      : "";
  const rows = await tx.query(
    `${SENT_SELECT} WHERE inbox.sender_mailbox = ? AND inbox.sender_generation = ? AND inbox.sequence < ?${waiting} ORDER BY inbox.sequence DESC LIMIT ?`,
    [senderKey(by), by.generation, before ?? Number.MAX_SAFE_INTEGER, limit + 1],
  );
  const entries = rows.map(parseSentRow);
  return { entries: entries.slice(0, limit), more: entries.length > limit };
}

/**
 * One delivery `by` sent, or `undefined` when it did not send it: one that
 * does not exist, another position's and an earlier session's of the same
 * position read alike, so a session learns nothing of mail not its own.
 *
 * Throws on a row that does not parse.
 */
export async function readSentDelivery(
  tx: StorageTransaction,
  read: { readonly by: SentBy; readonly delivery: DeliveryId },
): Promise<SentEntry | undefined> {
  const { by, delivery } = read;
  const rows = await tx.query(
    `${SENT_SELECT} WHERE inbox.delivery_id = ? AND inbox.sender_mailbox = ? AND inbox.sender_generation = ?`,
    [delivery, senderKey(by), by.generation],
  );
  return rows.map(parseSentRow).at(0);
}

function senderKey(by: SentBy): string {
  return mailboxKey({ kind: "position", position: by.position });
}

const returnReasonColumn = z.union([z.null(), z.enum(GIVEN_RETURN_REASONS)]);

function parseSentRow(row: StorageRow): SentEntry {
  const { return_reason: reasonColumn, ...inboxColumns } = row;
  const columns = parseColumns(inboxColumns);
  const reason = returnReasonColumn.parse(reasonColumn ?? null);
  const sent = {
    ...(columns.collect_by !== null && (columns.state === "created" || columns.state === "handed_over")
      ? { collectBy: columns.collect_by }
      : {}),
    cursor: columns.sequence,
    delivery: columns.delivery_id,
    message: columns.message_id,
    recipient: columns.recipient,
    kind: columns.kind,
    ...(columns.reference === null ? {} : { reference: columns.reference }),
  };
  // A returned row has its return, which the projector writes with the state; any other has none.
  if (columns.state === "returned") {
    if (reason === null) throw new Error(`The returned delivery ${columns.delivery_id} has no return row`);
    return { ...sent, state: "returned", reason };
  }
  if (reason !== null) throw new Error(`The delivery ${columns.delivery_id} has a return and is ${columns.state}`);
  return { ...sent, state: columns.state };
}

/** One read of a mailbox: from the cursor `after`, at most `limit` deliveries. */
export type InboxRead = {
  readonly now?: Instant;
  readonly mailbox: Mailbox;
  readonly after: number;
  readonly limit: number;
};

async function readPage(
  tx: StorageTransaction,
  page: { readonly read: InboxRead; readonly where: string },
): Promise<InboxPage> {
  const { mailbox, after, limit } = page.read;
  checkPage(page.read);
  const session = sessionCondition(mailbox);
  const { now } = page.read;
  const rows = await tx.query(
    `SELECT ${COLUMNS.join(", ")} FROM inbox WHERE mailbox = ?${session.sql} AND sequence > ?${page.where}${now === undefined ? "" : AVAILABLE} ORDER BY sequence LIMIT ?`,
    [mailboxKey(mailbox), ...session.params, after, ...(now === undefined ? [] : [now]), limit],
  );
  const entries = rows.map(parseRow);
  return { entries, next: entries.at(-1)?.cursor ?? after };
}

function checkPage({ after, limit }: { readonly after: number; readonly limit: number }): void {
  if (!Number.isSafeInteger(after) || after < 0) throw new RangeError(`Inbox cursor out of range: after ${after}`);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > INBOX_PAGE_MAX) {
    throw new RangeError(`Inbox limit out of range: ${limit}, not 1 to ${INBOX_PAGE_MAX}`);
  }
}

const COLUMNS = [
  "sequence",
  "delivery_id",
  "mailbox",
  "message_id",
  "recipient",
  "sender",
  "kind",
  "body_bytes",
  "reference",
  "created_at",
  "collect_by",
  "state",
  "relied",
  "receipt_generation",
  "sender_mailbox",
  "sender_generation",
  "recipient_generation",
] as const;

type Column = (typeof COLUMNS)[number];

// Each column named as the inbox's own, so a row parses as an inbox row does.
const SENT_SELECT = `SELECT ${COLUMNS.map((column) => `inbox.${column} AS ${column}`).join(", ")}, inbox_returns.reason AS return_reason FROM inbox LEFT JOIN inbox_returns ON inbox_returns.delivery_id = inbox.delivery_id`;

// JSON, so no choice of separator can make two mailboxes share a key, a
// position and a person of the same id never do, and a person's id holding a
// NUL is escaped rather than cut short by a binding that stops at one.
function mailboxKey(mailbox: Mailbox): string {
  switch (mailbox.kind) {
    case "position":
      return JSON.stringify([mailbox.kind, mailbox.position]);
    case "person":
      return JSON.stringify([mailbox.kind, mailbox.person]);
    default:
      return unreachable(mailbox);
  }
}

/**
 * The condition a read of `mailbox` adds after `mailbox = ?`, with its bound
 * values: for a position's mailbox read by a session, the position's mail
 * and that session's own; read by no session, the position's mail alone. A
 * person's mailbox holds no session's mail, so its reads add nothing.
 */
function sessionCondition(mailbox: Mailbox): { readonly sql: string; readonly params: readonly SqlValue[] } {
  switch (mailbox.kind) {
    case "position":
      return mailbox.session === undefined
        ? { sql: " AND recipient_generation IS NULL", params: [] }
        : { sql: " AND (recipient_generation IS NULL OR recipient_generation = ?)", params: [mailbox.session] };
    case "person":
      return { sql: "", params: [] };
    default:
      return unreachable(mailbox);
  }
}

/** The generation of the one session a delivery is for, or none for mail to a position or a person. */
function recipientGeneration(recipient: DeliveryRecipient): number | null {
  switch (recipient.kind) {
    case "session":
      return recipient.generation;
    case "position":
    case "person":
      return null;
    default:
      return unreachable(recipient);
  }
}

/**
 * The mailbox of a party to a message: the recipient's, or the sender's,
 * where its returns are listed. One session's mail is in its position's
 * mailbox, where only that session reads it (#360).
 */
function mailboxOf(party: DeliveryRecipient | MessageSender): Mailbox {
  switch (party.kind) {
    case "position":
    case "session":
      return { kind: "position", position: party.position };
    case "person":
      return { kind: "person", person: party.person };
    default:
      return unreachable(party);
  }
}

/** The generation of the session that sent, or none for a person, who has no sessions. */
function senderGeneration(sender: MessageSender): number | null {
  switch (sender.kind) {
    case "position":
      return sender.generation;
    case "person":
      return null;
    default:
      return unreachable(sender);
  }
}

async function insertEntry(tx: StorageTransaction, event: StoredEvent & EventBody<DeliveryCreated>): Promise<void> {
  checkCollectionTime(event);
  const { payload } = event;
  const row: Readonly<Record<Column, SqlValue>> = {
    sequence: event.sequence,
    delivery_id: event.stream.id,
    mailbox: mailboxKey(mailboxOf(payload.recipient)),
    message_id: payload.message,
    recipient: JSON.stringify(payload.recipient),
    sender: JSON.stringify(payload.sender),
    kind: payload.kind,
    body_bytes: payload.bodyBytes,
    reference: payload.reference ?? null,
    created_at: event.occurredAt,
    collect_by: event.v === 4 ? (event.payload.collectBy ?? null) : null,
    state: "created",
    relied: JSON.stringify(reliedGrant(payload.stamp)),
    receipt_generation: null,
    sender_mailbox: mailboxKey(mailboxOf(payload.sender)),
    sender_generation: senderGeneration(payload.sender),
    recipient_generation: recipientGeneration(payload.recipient),
  };
  // Through the reader's parser first, so no row is written that could not be read.
  parseRow(row);
  await tx.exec(
    `INSERT INTO inbox (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map(() => "?").join(", ")})`,
    COLUMNS.map((column) => row[column]),
  );
}

const RETURN_COLUMNS = [
  "sequence",
  "delivery_id",
  "mailbox",
  "message_id",
  "recipient",
  "sender",
  "kind",
  "reason",
  "returned_at",
] as const;

type ReturnColumn = (typeof RETURN_COLUMNS)[number];

async function insertReturn(tx: StorageTransaction, event: StoredEvent & EventBody<DeliveryReturned>): Promise<void> {
  const { payload } = event;
  const row: Readonly<Record<ReturnColumn, SqlValue>> = {
    sequence: event.sequence,
    delivery_id: event.stream.id,
    mailbox: mailboxKey(mailboxOf(payload.sender)),
    message_id: payload.message,
    recipient: payload.recipient.position,
    sender: JSON.stringify(payload.sender),
    kind: payload.kind,
    reason: payload.recipient.reason,
    returned_at: event.occurredAt,
  };
  // Through the reader's parser first, as an inbox row is.
  parseReturnRow(row);
  await tx.exec(
    `INSERT INTO inbox_returns (${RETURN_COLUMNS.join(", ")}) VALUES (${RETURN_COLUMNS.map(() => "?").join(", ")})`,
    RETURN_COLUMNS.map((column) => row[column]),
  );
}

/** Moves a delivery's row to `to`: only from `from` when it is given, and from any state otherwise. */
async function updateState(
  tx: StorageTransaction,
  change: { readonly delivery: string; readonly from?: InboxState; readonly to: StoredState },
): Promise<void> {
  // Through the reader's parser first, as a row inserted is, so no state is written that could not be read.
  storedState.parse(change.to);
  if (change.from === undefined) {
    await tx.exec("UPDATE inbox SET state = ? WHERE delivery_id = ?", [change.to, change.delivery]);
    return;
  }
  await tx.exec("UPDATE inbox SET state = ? WHERE delivery_id = ? AND state = ?", [
    change.to,
    change.delivery,
    change.from,
  ]);
}

/**
 * Moves a delivery's row to `receipt_acked` from whatever it is, keeping the
 * generation of the session whose receipt it is, or none for a person's.
 * The delivery decided the acks' order: a later session's receipt replaces
 * an earlier one's.
 */
async function takeReceipt(
  tx: StorageTransaction,
  receipt: { readonly delivery: string; readonly generation: number | undefined },
): Promise<void> {
  storedReceiptGeneration.parse(receipt.generation ?? null);
  await tx.exec("UPDATE inbox SET state = ?, receipt_generation = ? WHERE delivery_id = ?", [
    INBOX_STATES.receipt_acked,
    receipt.generation ?? null,
    receipt.delivery,
  ]);
}

function branded<T>(make: (text: string) => Result<T, { readonly code: string }>): z.ZodType<T, string> {
  return z.string().transform((input, context) => {
    const made = make(input);
    if (made.ok) return made.value;
    context.issues.push({ code: "custom", input, message: made.error.code });
    return z.NEVER;
  });
}

// Each state keyed by itself, so the compiler refuses a state missing or misspelled.
const INBOX_STATES: { readonly [State in InboxState]: State } = {
  created: "created",
  handed_over: "handed_over",
  receipt_acked: "receipt_acked",
  done: "done",
};

/** Mail no receipt was acked for: the condition of the partial index `inbox_unreceipted`. */
const UNRECEIPTED = `state IN ('${INBOX_STATES.created}', '${INBOX_STATES.handed_over}')`;

/** Mail whose receipt was acked and is not done: the condition of the partial index `inbox_receipted`. */
const RECEIPTED = `state = '${INBOX_STATES.receipt_acked}'`;

const STORED_STATES: { readonly [State in StoredState]: State } = { ...INBOX_STATES, returned: "returned" };

// A text column, not a CHECK constraint, so a later state needs no new schema step.
const storedState: z.ZodType<StoredState> = z.enum(STORED_STATES);

const storedReceiptGeneration = z.union([z.null(), z.int().min(1)]);

const inboxRow = z.object({
  sequence: z.int().min(1),
  delivery_id: branded(deliveryId),
  mailbox: z.string(),
  message_id: branded(messageId),
  recipient: jsonText.pipe(storedDeliveryRecipient),
  sender: jsonText.pipe(storedMessageSender),
  kind: storedMessageKind,
  body_bytes: z.int().min(0).max(MESSAGE_BODY_MAX_BYTES),
  reference: z.union([z.null(), storedMessageReference]),
  created_at: storedInstant,
  collect_by: storedInstant.nullable(),
  state: storedState,
  relied: jsonText.pipe(storedReliedGrant),
  receipt_generation: storedReceiptGeneration,
  sender_mailbox: z.string(),
  sender_generation: z.union([z.null(), z.int().min(1)]),
  recipient_generation: z.union([z.null(), z.int().min(1)]),
});

type InboxColumns = z.output<typeof inboxRow>;

function parseRow(row: StorageRow): InboxEntry {
  return parseStoredRow(row).entry;
}

function parseColumns(row: StorageRow): InboxColumns {
  const parsed = inboxRow.safeParse(row);
  if (!parsed.success) throw new Error(`An inbox row does not parse:\n${z.prettifyError(parsed.error)}`);
  const columns = parsed.data;
  // The key is derived from the recipient, so a row whose two disagree is corrupt.
  if (columns.mailbox !== mailboxKey(mailboxOf(columns.recipient))) {
    throw new Error(
      `The inbox row of delivery ${columns.delivery_id} is keyed to another mailbox than its recipient's`,
    );
  }
  // The sender's columns are derived from the sender, as the key is from the recipient.
  if (
    columns.sender_mailbox !== mailboxKey(mailboxOf(columns.sender)) ||
    columns.sender_generation !== senderGeneration(columns.sender)
  ) {
    throw new Error(`The inbox row of delivery ${columns.delivery_id} names another sender than its own`);
  }
  // The session's column is derived from the recipient too.
  if (columns.recipient_generation !== recipientGeneration(columns.recipient)) {
    throw new Error(`The inbox row of delivery ${columns.delivery_id} names another session than its recipient's`);
  }
  return columns;
}

function parseStoredRow(row: StorageRow): { readonly entry: InboxEntry; readonly relied: ReliedGrant } {
  const columns = parseColumns(row);
  // Every read of a mailbox passes over a returned row, so reading one is a bug in the read.
  const { state } = columns;
  if (state === "returned") throw new Error(`The inbox read the returned delivery ${columns.delivery_id}`);
  const entry: InboxEntry = {
    cursor: columns.sequence,
    delivery: columns.delivery_id,
    message: columns.message_id,
    recipient: columns.recipient,
    sender: columns.sender,
    kind: columns.kind,
    bodyBytes: columns.body_bytes,
    ...(columns.reference === null ? {} : { reference: columns.reference }),
    createdAt: columns.created_at,
    ...(columns.collect_by === null ? {} : { collectBy: columns.collect_by }),
    state,
  };
  return { entry, relied: columns.relied };
}

const returnRow = z.object({
  sequence: z.int().min(1),
  delivery_id: branded(deliveryId),
  mailbox: z.string(),
  message_id: branded(messageId),
  recipient: storedPositionId,
  sender: jsonText.pipe(storedMessageSender),
  kind: storedMessageKind,
  reason: z.enum(GIVEN_RETURN_REASONS),
  returned_at: storedInstant,
});

const sentRow = z.object({ created_at: storedInstant, reference: z.union([z.null(), storedMessageReference]) });

function parseReturnRow(row: StorageRow): ReturnEntry {
  const parsed = returnRow.safeParse(row);
  if (!parsed.success) throw new Error(`An inbox return row does not parse:\n${z.prettifyError(parsed.error)}`);
  const columns = parsed.data;
  // The key is derived from the sender, so a row whose two disagree is corrupt.
  if (columns.mailbox !== mailboxKey(mailboxOf(columns.sender))) {
    throw new Error(`The return row of delivery ${columns.delivery_id} is keyed to another mailbox than its sender's`);
  }
  return {
    cursor: columns.sequence,
    delivery: columns.delivery_id,
    message: columns.message_id,
    recipient: columns.recipient,
    sender: columns.sender,
    kind: columns.kind,
    reason: columns.reason,
    returnedAt: columns.returned_at,
  };
}

export type PersonalSegment = "open" | "done";

/** A person's incoming mail and notices of their own sends coming back, newest first. */
export type PersonalRow = {
  readonly topology: TopologyName;
  readonly at: Instant;
  readonly sequence: number;
  readonly item:
    | { readonly kind: "incoming"; readonly entry: InboxEntry }
    | { readonly kind: "return"; readonly sentAt: Instant; readonly entry: ReturnEntry };
};

const personalTopology = "json_extract(e.payload, '$.stamp.topology')";
const creation = "JOIN events e ON e.sequence = i.sequence";

const incomingMail = `SELECT i.*, ${personalTopology} AS topology FROM inbox i ${creation}
 WHERE i.mailbox = ? AND i.state != 'returned'`;
const returnedMail = `SELECT r.*, i.created_at AS sent_at, ${personalTopology} AS topology FROM inbox_returns r JOIN inbox i ON i.delivery_id = r.delivery_id ${creation}
 WHERE r.mailbox = ?`;

/** Select by delivery and mailbox together. Only the sender sees a return. */
export async function personalRow(
  tx: StorageTransaction,
  read: { readonly person: string; readonly delivery: DeliveryId },
): Promise<PersonalRow | undefined> {
  const params = [mailboxKey({ kind: "person", person: read.person }), read.delivery];
  const [incoming] = await tx.query(`${incomingMail} AND i.delivery_id = ?`, params);
  if (incoming !== undefined) return incomingRow(incoming, read.person);
  const [returned] = await tx.query(`${returnedMail} AND r.delivery_id = ?`, params);
  return returned === undefined ? undefined : returnedRow(returned, read.person);
}

/**
 * The creation stamp has carried topology since DeliveryCreated v1. A return
 * takes the topology of that same creation but its own time and sequence.
 * Both use the same event log, even if the clock steps back.
 * Apply the filter before limiting either source. The count covers the full
 * filter even on an older page. A returned copy cannot be acknowledged.
 */
export async function personalRows(
  tx: StorageTransaction,
  read: {
    readonly person: string;
    readonly topology?: TopologyName;
    readonly segment?: PersonalSegment;
    readonly before?: { readonly at: Instant; readonly sequence: number };
    readonly limit: number;
  },
): Promise<{ readonly rows: readonly PersonalRow[]; readonly unread: number }> {
  const mailbox = mailboxKey({ kind: "person", person: read.person });
  const filter = read.topology === undefined ? "" : ` AND ${personalTopology} = ?`;
  const scope = [mailbox, ...(read.topology === undefined ? [] : [read.topology])];
  const [count] = await tx.query(
    `SELECT COUNT(*) AS unread FROM (
       SELECT 1 FROM inbox i ${filter ? creation : ""} WHERE i.mailbox = ? AND i.${UNRECEIPTED}${filter} LIMIT 100
     )`,
    scope,
  );
  const unread = z.object({ unread: z.int().nonnegative() }).parse(count).unread;
  const params = [...scope, ...(read.before === undefined ? [] : [read.before.sequence]), read.limit];
  // Match the partial inbox_open index literally. The count above spans both segments.
  const state =
    read.segment === "open" ? " AND i.state <> 'done'" : read.segment === "done" ? " AND i.state = 'done'" : "";
  const entries = await tx.query(
    `${incomingMail}${state}${filter}${read.before === undefined ? "" : " AND i.sequence < ?"}
 ORDER BY i.sequence DESC LIMIT ?`,
    params,
  );
  const returns =
    read.segment === "done"
      ? []
      : await tx.query(
          `${returnedMail}${filter}${read.before === undefined ? "" : " AND r.sequence < ?"}
 ORDER BY r.sequence DESC LIMIT ?`,
          params,
        );
  const rows = [
    ...entries.map((row) => incomingRow(row, read.person)),
    ...returns.map((row) => returnedRow(row, read.person)),
  ];
  rows.sort((a, b) => b.sequence - a.sequence);
  return { rows: rows.slice(0, read.limit), unread };
}

function incomingRow(row: StorageRow, person: string): PersonalRow {
  const entry = parseRow(row);
  if (entry.recipient.kind !== "person" || entry.recipient.person !== person)
    throw new Error("Unexpected personal inbox recipient");
  return {
    topology: storedTopologyName.parse(row.topology),
    at: entry.createdAt,
    sequence: entry.cursor,
    item: { kind: "incoming", entry },
  };
}

function returnedRow(row: StorageRow, person: string): PersonalRow {
  const entry = parseReturnRow(row);
  if (entry.sender.kind !== "person" || entry.sender.person !== person)
    throw new Error("Unexpected personal return sender");
  return {
    topology: storedTopologyName.parse(row.topology),
    at: entry.returnedAt,
    sequence: entry.cursor,
    item: { kind: "return", sentAt: storedInstant.parse(row.sent_at), entry },
  };
}

/**
 * One indexed mailbox lookup per position in one statement. The left side
 * of CROSS JOIN is the admitted page. Keep the open-mail condition outside
 * the alternatives so SQLite can use the partial index even on a long log.
 * Retired positions count uncollected copies across all generations.
 */
export async function pageMail(
  tx: StorageTransaction,
  positions: readonly {
    readonly position: PositionId;
    readonly generation?: number;
    readonly retiredIn?: number;
  }[],
  now: Instant,
): Promise<ReadonlyMap<PositionId, { readonly unread: Unread; readonly taken: number }>> {
  const keys = positions.map(({ position, generation, retiredIn }) => [
    mailboxKey({ kind: "position", position }),
    generation ?? null,
    retiredIn !== undefined,
  ]);
  const unread = `(${UNRECEIPTED} OR (NOT retired AND ${RECEIPTED} AND receipt_generation IS NOT current_generation))`;
  const rows = await tx.query(
    `WITH wanted AS (
       SELECT key AS slot, json_extract(value,'$[0]') AS box, json_extract(value,'$[1]') AS current_generation,
              json_extract(value,'$[2]') AS retired FROM json_each(?)
     )
     SELECT slot, COUNT(*) FILTER (WHERE ${unread}) AS unread,
       MIN(created_at) FILTER (WHERE ${unread}) AS oldest,
       MIN(collect_by) FILTER (WHERE ${UNRECEIPTED}) AS earliest,
       COUNT(*) FILTER (WHERE recipient_generation IS NULL AND ${RECEIPTED}) AS taken
     FROM wanted CROSS JOIN inbox
     WHERE mailbox = box${OPEN}${NOT_RETURNED}${AVAILABLE}
       AND (retired OR recipient_generation IS NULL OR recipient_generation = current_generation)
     GROUP BY slot`,
    [JSON.stringify(keys), now],
  );
  return new Map(
    rows.map(({ slot, taken, ...counts }) => {
      const entry = positions[z.int().min(0).parse(slot)];
      if (!entry) throw new Error("Mailbox outside the requested page");
      return [entry.position, { unread: unreadRow.parse(counts), taken: z.int().min(0).parse(taken) }] as const;
    }),
  );
}
