import { z } from "zod";
import type { StoredEvent } from "../event/event.ts";
import { readLog } from "../event-store/event-store.ts";
import { ID_MAX_LENGTH } from "../id/id.ts";
import type { Addressee, DeliveryRecipient, MessageSender } from "../message-party/message-party.ts";
import type { PositionId } from "../position-id/position-id.ts";
import type { PersonRole } from "../role-bindings/role-bindings.ts";
import { type Counted, LIMIT_DAY, LIMIT_MINUTE, type LimitedAddressee } from "../send-limit/send-limit.ts";
import type { Storage, StorageTransaction } from "../storage/storage.ts";
import { type Instant, storedInstant } from "../time/time.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// The counts the limits on sending are judged from (#381, part 2): a
// write-side index, kept in the command's transaction by the three handlers
// whose events change it (a send, a receipt ack and a return), and read in
// the send's transaction for its decision (part 3). The tables and their reader are here; each
// model's folder reads its own events into them (`message/message-counts.ts`
// and `delivery/delivery-counts.ts`), as a policy sits beside the events it
// reads, so this folder imports neither of those models, and the folders
// form no cycle; it imports only the role bindings' type of a person role. It holds no fact the log does not: every row
// follows from the events, and a rebuild from the log writes the same rows
// but those of minutes that had left the last day.

/** The version of what the index writes for an event. Bump it when that changes, and the next open rebuilds it. */
export const SEND_COUNTS_VERSION = 1;

/** The index's name in `index_versions`. */
const NAME = "send_counts";

/** A key the index keeps: an id of the log, or a person role's name. */
const key = z
  .string()
  .min(1)
  .max(ID_MAX_LENGTH)
  .refine((text) => text.isWellFormed());

/** A row of `send_counts` as it is written. */
const sendCountRow = z.strictObject({
  sender: key,
  recipient_kind: z.enum(["position", "person_role"]),
  recipient: key,
  minute: z.int().min(0),
  messages: z.int().min(1),
  deliveries: z.int().min(0),
});

/** A row of `send_not_taken` as it is written. */
const notTakenWriteRow = z.strictObject({ sender: key, recipient: key, delivery_id: key });

/** How many events of the log a rebuild reads at a time, unless told otherwise. Only memory depends on it, not the result. */
const REBUILD_PAGE = 500;

/**
 * Adds a position's message to its minute's row for the recipient it
 * addressed, and takes away its rows of minutes that have left the last day,
 * so a position's rows are at most a day's. A person's message counts for
 * nothing, since a person's sends are never limited.
 */
export async function countMessage(
  tx: StorageTransaction,
  message: { readonly sender: MessageSender; readonly to: Addressee; readonly at: Instant },
): Promise<void> {
  const { sender, to, at } = message;
  if (sender.kind === "person") return;
  const recipient = recipientOf(to);
  // Through a parser of the rows first, so no row is written that could not be read.
  const row = sendCountRow.parse({
    sender: sender.position,
    recipient_kind: recipient.kind,
    recipient: recipient.key,
    minute: Math.floor(at / LIMIT_MINUTE),
    messages: 1,
    deliveries: recipient.kind === "position" ? 1 : 0,
  });
  await tx.exec(
    `INSERT INTO send_counts (sender, recipient_kind, recipient, minute, messages, deliveries) VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT (sender, recipient_kind, recipient, minute) DO UPDATE SET messages = messages + excluded.messages, deliveries = deliveries + excluded.deliveries`,
    [row.sender, row.recipient_kind, row.recipient, row.minute, row.messages, row.deliveries],
  );
  await tx.exec("DELETE FROM send_counts WHERE sender = ? AND minute < ?", [sender.position, firstMinuteOfDay(at)]);
}

/** The recipient a message's counts are kept under: a session's are its position's, since the limits count pairs of positions. */
function recipientOf(to: Addressee): { readonly kind: "position" | "person_role"; readonly key: string } {
  switch (to.kind) {
    case "position":
    case "session":
      return { kind: "position", key: to.position };
    case "person_role":
      return { kind: "person_role", key: to.role };
    default:
      return unreachable(to);
  }
}

/** What a delivery's creation records of its pair, as the index reads it. */
export type DeliveryPair = {
  readonly sender: MessageSender;
  readonly recipient: DeliveryRecipient;
  readonly delivery: string;
};

/** Takes a place among the pair's mail not taken, for a delivery created. */
export async function placeTaken(tx: StorageTransaction, created: DeliveryPair): Promise<void> {
  const pair = notTakenPair(created);
  if (pair === undefined) return;
  // Through a parser of the rows first, so no row is written that could not be read.
  const row = notTakenWriteRow.parse({ sender: pair.sender, recipient: pair.recipient, delivery_id: created.delivery });
  await tx.exec("INSERT INTO send_not_taken (sender, recipient, delivery_id) VALUES (?, ?, ?)", [
    row.sender,
    row.recipient,
    row.delivery_id,
  ]);
}

/**
 * Frees the place a delivery took, at its first receipt ack or its return,
 * given what its creation recorded; a delivery whose place was already freed
 * frees nothing.
 */
export async function placeFreed(tx: StorageTransaction, created: DeliveryPair): Promise<void> {
  const pair = notTakenPair(created);
  if (pair === undefined) return;
  await tx.exec("DELETE FROM send_not_taken WHERE sender = ? AND recipient = ? AND delivery_id = ?", [
    pair.sender,
    pair.recipient,
    created.delivery,
  ]);
}

/** The pair a delivery takes a place of, when a position sent it to a position or a session; none for a person's. */
function notTakenPair(
  created: DeliveryPair,
): { readonly sender: PositionId; readonly recipient: PositionId } | undefined {
  const { sender, recipient } = created;
  if (sender.kind === "person") return undefined;
  switch (recipient.kind) {
    case "position":
    case "session":
      return { sender: sender.position, recipient: recipient.position };
    case "person":
      return undefined;
    default:
      return unreachable(recipient);
  }
}

/** The first minute whose row still counts at `at`: the minute holding the first instant of the day that ends at `at`. */
function firstMinuteOfDay(at: Instant): number {
  return Math.floor((at - LIMIT_DAY + 1) / LIMIT_MINUTE);
}

/**
 * What the index counts for one recipient of a send: the judge's counts but
 * how the sender stands to it, which the topology says and the index does
 * not, so the decision adds it.
 */
export type RecipientCountsRead =
  | {
      readonly kind: "position";
      readonly position: PositionId;
      readonly notTaken: number;
      readonly sent: readonly Counted[];
      readonly received: readonly Counted[];
    }
  | { readonly kind: "person_role"; readonly role: PersonRole; readonly sent: readonly Counted[] };

/** The counts the index gives for one send of a position, read in the send's transaction. */
export type SendCounts = {
  readonly recipients: readonly RecipientCountsRead[];
  readonly deliveries: readonly Counted[];
};

/** A recipient whose counts are read, as the send addresses it. */
export type CountedRecipient = LimitedAddressee;

const countRow = z.strictObject({ minute: z.int().min(0), count: z.int().min(1) });
const notTakenRow = z.strictObject({ count: z.int().min(0) });

/**
 * Reads what the judge counts for a send by `sender` to each recipient at
 * `at`: rows of minutes that left the last day are passed over, whether or
 * not their sender has sent since to take them away. A row's sends are
 * counted at the minute's last instant, so they leave a window no earlier
 * than the last of them does.
 */
export async function readSendCounts(
  tx: Pick<StorageTransaction, "query">,
  query: { readonly sender: PositionId; readonly recipients: readonly CountedRecipient[]; readonly at: Instant },
): Promise<SendCounts> {
  const { sender, recipients, at } = query;
  const from = firstMinuteOfDay(at);
  const counted = async (sql: string, parameters: readonly (string | number)[]): Promise<readonly Counted[]> =>
    (await tx.query(sql, parameters)).map((row) => {
      const { minute, count } = countRow.parse(row);
      return { at: storedInstant.parse((minute + 1) * LIMIT_MINUTE - 1), count };
    });
  const messages = (from_: string, kind: string, to: string): Promise<readonly Counted[]> =>
    counted(
      `SELECT minute, messages AS count FROM send_counts
WHERE sender = ? AND recipient_kind = ? AND recipient = ? AND minute >= ? ORDER BY minute`,
      [from_, kind, to, from],
    );
  const read: RecipientCountsRead[] = [];
  for (const recipient of recipients) {
    if (recipient.kind === "person_role") {
      read.push({
        kind: "person_role",
        role: recipient.role,
        sent: await messages(sender, "person_role", recipient.role),
      });
      continue;
    }
    const [row] = await tx.query("SELECT COUNT(*) AS count FROM send_not_taken WHERE sender = ? AND recipient = ?", [
      sender,
      recipient.position,
    ]);
    read.push({
      kind: "position",
      position: recipient.position,
      notTaken: notTakenRow.parse(row).count,
      sent: await messages(sender, "position", recipient.position),
      // A position that writes to itself, which a topology may allow, would find each message in both lists,
      // and the pair's day, which adds the two, would count it twice: it is counted once, as sent.
      received: recipient.position === sender ? [] : await messages(recipient.position, "position", sender),
    });
  }
  const deliveries = await counted(
    `SELECT minute, SUM(deliveries) AS count FROM send_counts
WHERE sender = ? AND minute >= ? GROUP BY minute HAVING SUM(deliveries) > 0 ORDER BY minute`,
    [sender, from],
  );
  return { recipients: read, deliveries };
}

const dayRow = z.strictObject({ count: z.int().min(0) });

/**
 * How many deliveries `sender` made to positions in the 24 hours that end at
 * `at`, counted as its day's limit counts them, directives and its own sends
 * to itself included and mail to a person role left out: the rows of minutes
 * still in the day, whose last instants are all within it, so this is the sum
 * the judge makes of {@link SendCounts}' `deliveries`. An owner's list shows
 * it (#381, step 4), so a person can see a slow ring that no bound ends.
 */
export async function readDeliveriesInDay(
  tx: Pick<StorageTransaction, "query">,
  query: { readonly sender: PositionId; readonly at: Instant },
): Promise<number> {
  const [row] = await tx.query(
    "SELECT COALESCE(SUM(deliveries), 0) AS count FROM send_counts WHERE sender = ? AND minute >= ?",
    [query.sender, firstMinuteOfDay(query.at)],
  );
  return dayRow.parse(row).count;
}

const versionRow = z.strictObject({ name: z.literal(NAME), version: z.int().min(1), rebuilt_at: storedInstant });

/**
 * Brings the index up to date when a workspace is opened: when the version
 * recorded differs from {@link SEND_COUNTS_VERSION}, or none is recorded, as
 * in a workspace written before step 22, it is emptied and counted again from
 * the whole log, in one transaction, and its version recorded as rebuilt at
 * `at`. Rows of minutes that left the last day before `at` are not kept.
 */
export async function openSendCounts(
  storage: Storage,
  options: {
    readonly at: Instant;
    /** Keeps the counts for some events of the log, as the handlers do: the message model's `countSending`. */
    readonly count: (tx: StorageTransaction, events: readonly StoredEvent[]) => Promise<void>;
    /** How many events a page of the rebuild reads; a test gives fewer than its log holds, so more than one page is read. */
    readonly pageSize?: number;
  },
): Promise<void> {
  const { at, count, pageSize = REBUILD_PAGE } = options;
  await storage.transaction(async (tx) => {
    const [recorded] = await tx.query("SELECT name, version, rebuilt_at FROM index_versions WHERE name = ?", [NAME]);
    if (recorded !== undefined && versionRow.parse(recorded).version === SEND_COUNTS_VERSION) return;
    await tx.exec("DELETE FROM send_counts", []);
    await tx.exec("DELETE FROM send_not_taken", []);
    for (let after = 0; ; ) {
      const page = await readLog(tx, { after, limit: pageSize });
      const last = page.at(-1);
      if (last === undefined) break;
      await count(tx, page);
      after = last.sequence;
    }
    await tx.exec("DELETE FROM send_counts WHERE minute < ?", [firstMinuteOfDay(at)]);
    const row = { name: NAME, version: SEND_COUNTS_VERSION, rebuilt_at: at };
    // Through the reader's parser first, so no row is written that could not be read.
    versionRow.parse(row);
    await tx.exec(
      `INSERT INTO index_versions (name, version, rebuilt_at) VALUES (?, ?, ?)
ON CONFLICT (name) DO UPDATE SET version = excluded.version, rebuilt_at = excluded.rebuilt_at`,
      [row.name, row.version, row.rebuilt_at],
    );
  });
}
