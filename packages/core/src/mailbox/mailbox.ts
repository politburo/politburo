import { z } from "zod";
import type { AuthorityStamp } from "../authority/authority.ts";
import {
  type AckProcessing,
  type AckReceipt,
  asserter,
  collectionExpired,
  Delivery,
  type GivenReturnReason,
  type HandOverDelivery,
  type HandOverError,
  PROCESSING_OUTCOMES,
  type ProcessingAckError,
  type ProcessingOutcome,
  type ReceiptAckError,
  sessionOf,
} from "../delivery/delivery.ts";
import { countDeliveries } from "../delivery/delivery-counts.ts";
import { type DeliveryId, deliveryId } from "../delivery-id/delivery-id.ts";
import { expireCollection } from "../delivery-return/delivery-return.ts";
import { type AssertedBy, type CommandId, commandId, type StoredEvent } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import { type Command, type Handler, handle, type ModelLoader } from "../handler/handler.ts";
import type { Host } from "../host/host.ts";
import {
  COLLECTION_BATCH,
  INBOX_PAGE_MAX,
  type InboxEntry,
  lastCursor,
  lastReturnCursor,
  type Mailbox,
  readForReceive,
  readOpenDeliveries,
  readReturn,
  readReturns,
  readSent,
  readSentDelivery,
  readUnacked,
  SENT_PAGE_MAX,
  type SentEntry,
  type SentFilter,
} from "../inbox/inbox.ts";
import {
  type CallerError,
  type CallerReading,
  callerStream,
  judgeCaller,
  type MailboxCaller,
  type ReceiveCaller,
  readCaller,
  receivingAs,
} from "../mailbox-caller/mailbox-caller.ts";
import { readMessageBody } from "../message-body/message-body.ts";
import type { MessageId } from "../message-id/message-id.ts";
import type { MessageKind } from "../message-kind/message-kind.ts";
import { readMessageOthers } from "../message-others/message-others.ts";
import { type MessageSender, storedMessageSender } from "../message-party/message-party.ts";
import { load, parseEvent } from "../model/model.ts";
import { Position } from "../position/position.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import { sha256Hex } from "../sha256-hex/sha256-hex.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import type { Instant } from "../time/time.ts";
import type { PositionKey, TopologyName } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// Mail coming out again, and its recipient's acks. Receiving reads the
// caller's mailbox from the inbox and hands over each delivery it lists,
// each by a command of its own; fetching hands over one delivery and answers
// with its message and the body. Both answer at once: waiting for mail is the
// host's, which asks again when the notice for the mailbox comes. Neither is
// replayed from a stored outcome: every call takes new command ids from its
// context, so a message given twice would be handed over twice, but a
// handover is recorded only when it adds a fact (#417): `addingFact` asks
// each delivery first, and one already given to the caller runs no command. A return is
// something else: it goes to the sender's mailbox, and fetching one hands
// nothing over, so it is a read that takes no command id and stores nothing.
// An ack is a command the caller names, so a retry returns what the first
// call did.

/** What receiving, fetching and acking need of the host: its storage alone. */
export type MailboxHost = Pick<Host, "storage"> & Partial<Pick<Host, "notify">>;

/**
 * Receive the mail in `caller`'s mailbox after `after`, a cursor of zero or
 * more: 0 the first time, then the `next` the last receive returned. The
 * topology is where the caller is judged: a position of it, or a person who
 * holds a role in it. The caller may be a position's listener, which a
 * mailbox token proved: receive is the one operation that accepts it.
 */
export type ReceiveMail = {
  readonly topology: TopologyName;
  readonly caller: ReceiveCaller;
  readonly after: number;
  /**
   * What the receive does with the returns in the caller's mailbox, the mail
   * it sent that came back: `given`, beside its deliveries in cursor order,
   * or `passed_over`, given none, for a client that does not read them. A
   * receive that passes over returns still moves its cursor past them.
   */
  readonly returns: ReturnsRead;
};

/**
 * Whether a receive or a report-in gives the caller's returns or passes over
 * them. Passed over, a receive moves its cursor past them when it can, while
 * a report-in leaves the keys out, and its `next` comes from deliveries alone.
 */
export type ReturnsRead = "given" | "passed_over";

async function recipientCount(
  tx: StorageTransaction,
  message: MessageId,
): Promise<{ readonly otherRecipients?: number }> {
  const others = await readMessageOthers(tx, message);
  return others === undefined || others === 0 ? {} : { otherRecipients: others };
}

/** Only after the caller's mail is known. The count is fixed when stored, even if a delivery later comes back. */
export async function countedNotices(
  host: MailboxHost,
  notices: readonly MailNotice[],
  requested: boolean,
): Promise<readonly MailNotice[]> {
  if (!requested || notices.length === 0) return notices;
  return host.storage.transaction(async (tx) => {
    const counted: MailNotice[] = [];
    for (const notice of notices) counted.push({ ...notice, ...(await recipientCount(tx, notice.message)) });
    return counted;
  });
}

/** One delivery a receive returns: thin, so the body comes only through a fetch. */
export type MailNotice = {
  readonly collectBy?: Instant;
  readonly otherRecipients?: number;
  readonly delivery: DeliveryId;
  readonly message: MessageId;
  /** The cursor after this delivery: a receive from it returns the deliveries that follow. */
  readonly cursor: number;
};

/**
 * One return a receive gives: mail the caller sent that came back to it
 * because no session of its recipient's position said it had it. Thin, as a
 * notice is.
 */
export type ReturnNotice = {
  readonly delivery: DeliveryId;
  readonly message: MessageId;
  /** The cursor after this return: a receive from it returns what follows. */
  readonly cursor: number;
};

/**
 * What a receive returns: a notice of each delivery after the cursor and,
 * when it gives returns, each return, together at most
 * {@link INBOX_PAGE_MAX} in cursor order; and the cursor to receive from
 * next, which is the cursor given when there is nothing after it, but for a
 * receive that passes over returns, whose `next` also passes them once no
 * delivery before them is left.
 */
export type ReceivedMail = {
  readonly notices: readonly MailNotice[];
  /** Always empty for a receive that passes over returns. */
  readonly returns: readonly ReturnNotice[];
  readonly next: number;
};

export type ReceiveError =
  | CallerError
  /** The cursor is not an integer of zero or more that a number holds exactly. */
  | { readonly code: "receive_cursor_invalid" };

/**
 * The open mail a session is given when it reports in: a notice of
 * each delivery handed over, in cursor order, at most {@link INBOX_PAGE_MAX};
 * the cursor to receive from next; and whether more open mail waits
 * that the answer does not hold, which a receive from `next` returns among
 * the rest of the mailbox. `more` speaks of deliveries alone.
 *
 * Given to a report-in that reads returns, it also holds the mailbox's
 * returns, the first {@link INBOX_PAGE_MAX} by cursor, and `moreReturns`,
 * whether more follow them. A return asks no work, so it is listed again at
 * every report-in, and `next` is not moved for it: a cursor moved back to a
 * return would give again every delivery after it, processed ones included.
 */
export type WaitingMail = WaitingDeliveries | (WaitingDeliveries & WaitingReturns);

/** The deliveries a report-in hands over, and where the session receives from next. */
export type WaitingDeliveries = {
  readonly notices: readonly MailNotice[];
  readonly next: number;
  readonly more: boolean;
};

/** The returns a report-in that reads them lists, and whether more follow them. */
export type WaitingReturns = {
  readonly returns: readonly ReturnNotice[];
  readonly moreReturns: boolean;
};

/** Fetch the message of one delivery in `caller`'s mailbox, judged in `topology` as a receive is. */
export type FetchMessage = {
  readonly topology: TopologyName;
  readonly caller: MailboxCaller;
  readonly delivery: DeliveryId;
};

/** A message as its recipient fetches it: what its delivery records, and the body. */
export type FetchedMessage = {
  readonly collectBy?: Instant;
  readonly otherRecipients?: number;
  readonly kind: MessageKind;
  readonly sender: MessageSender;
  /** What the send relied on, as the authority check gave it. */
  readonly stamp: AuthorityStamp;
  readonly reference?: string;
  readonly body: string;
  /**
   * The key of the position that sent it, such as `team/builders-3`, for a
   * call that asked for names and a message a position sent: the name a
   * person knows a session by, where the sender's id alone made a recipient
   * keep a list of its own (25 Dec 2026, #348).
   */
  readonly senderKey?: PositionKey;
  /**
   * The generation of the one session of the recipient's position the
   * message was sent to, for a call that reads such mail and a message sent
   * to one session: it goes back to its sender if that session ends before
   * it is done with it, where mail to the position waits for whoever holds
   * it (26 Dec 2026, #360 part 5).
   */
  readonly forSession?: number;
};

/** Whether a call gives the names of the parties to the mail it reads: only a client that reads them asks. */
export type Names = "given" | "passed_over";

/** Whether a call gives what is particular to mail sent to one session: only a client that reads it asks (#360). */
export type Sessions = "given" | "passed_over";

// Keyed by itself, as the ack codes are, so a code the caller's judgement gains is a compile error here: a schema
// written as a union of literals compiled without one, and the handover threw on it as a refusal that does not parse.
const HAND_OVER_CODES: { readonly [Code in HandOverError["code"]]: Code } = {
  mailbox_unknown: "mailbox_unknown",
  mailbox_session_not_current: "mailbox_session_not_current",
  session_position_retired: "session_position_retired",
  delivery_unknown: "delivery_unknown",
  delivery_collection_expired: "delivery_collection_expired",
};

const handOverError: z.ZodType<HandOverError> = z.strictObject({ code: z.enum(HAND_OVER_CODES) });

/** Thin: the caller's standing and the delivery are read, and the delivery decides. */
const handOverHandler: Handler<HandOverDelivery, HandOverError> = {
  name: "HandOverDelivery",
  error: handOverError,
  streams: (command) => ({
    reads: [callerStream(command.caller, command.topology), Delivery.stream(command.delivery)],
    writes: [Delivery.stream(command.delivery)],
  }),
  async decide(models, command, context) {
    const reading = await readCaller(models, { caller: command.caller, topology: command.topology });
    const { model: delivery } = await models.load(Delivery, command.delivery);
    return delivery.handOver(command, reading, context);
  },
};

/**
 * What an ack was judged for: who acked which delivery. A refusal is stored with it, so a retry of the command is
 * checked against what it carries, as an ack recorded is through its event.
 * None of it is secret.
 */
type AckSubject = {
  readonly caller: MailboxCaller;
  readonly delivery: DeliveryId;
};

/**
 * The delivery a refusal was judged for, as it is stored: its id, when a delivery of the workspace has it, and the
 * digest of the id the request gave otherwise, since that id is the caller's own text and nothing checked it (#403).
 * A token pasted where a delivery's id goes has an id's shape, and would otherwise be kept. A refusal stored before
 * #403 keeps the id whatever it named, and is checked against it as before.
 */
type JudgedDelivery = { readonly delivery: DeliveryId } | { readonly deliveryDigest: string };

/** A receipt ack's refusal as it is stored: the error, with what it was judged for. */
type ReceiptAckRefusal = { readonly code: ReceiptAckError["code"]; readonly caller: MailboxCaller } & JudgedDelivery;

/**
 * A processing ack's refusal as it is stored: the error, with what it was
 * judged for. One stored before ProcessingAcked version 2 also holds the
 * outcome the ack named, which is read and passed over. The core's ack takes
 * no outcome: the HTTP route still accepts one from a CLI released before
 * #296, uses it only to scope the stored command id, and drops it before the
 * command.
 */
type ProcessingAckRefusal = {
  readonly code: ProcessingAckError["code"];
  readonly caller: MailboxCaller;
  readonly outcome?: ProcessingOutcome;
} & JudgedDelivery;

const storedDeliveryId: z.ZodType<DeliveryId, string> = z.string().transform((input, context) => {
  const made = deliveryId(input);
  if (made.ok) return made.value;
  context.issues.push({ code: "custom", input, message: made.error.code });
  return z.NEVER;
});

// Each code keyed by itself, so the compiler refuses a code missing or misspelled.
const RECEIPT_ACK_CODES: { readonly [Code in ReceiptAckError["code"]]: Code } = {
  mailbox_unknown: "mailbox_unknown",
  mailbox_session_not_current: "mailbox_session_not_current",
  session_position_retired: "session_position_retired",
  delivery_unknown: "delivery_unknown",
  delivery_collection_expired: "delivery_collection_expired",
  delivery_not_handed_over: "delivery_not_handed_over",
  delivery_receipt_already_acked: "delivery_receipt_already_acked",
  delivery_processing_already_acked: "delivery_processing_already_acked",
};

const PROCESSING_ACK_CODES: { readonly [Code in ProcessingAckError["code"]]: Code } = {
  mailbox_unknown: "mailbox_unknown",
  mailbox_session_not_current: "mailbox_session_not_current",
  session_position_retired: "session_position_retired",
  delivery_unknown: "delivery_unknown",
  delivery_collection_expired: "delivery_collection_expired",
  delivery_receipt_not_acked: "delivery_receipt_not_acked",
  delivery_processing_already_acked: "delivery_processing_already_acked",
};

const storedDeliveryDigest = z.string().regex(/^[0-9a-f]{64}$/);

const receiptAckRefusal: z.ZodType<ReceiptAckRefusal> = z.union([
  z.strictObject({ code: z.enum(RECEIPT_ACK_CODES), caller: storedMessageSender, delivery: storedDeliveryId }),
  z.strictObject({
    code: z.enum(RECEIPT_ACK_CODES),
    caller: storedMessageSender,
    deliveryDigest: storedDeliveryDigest,
  }),
]);

const processingAckRefusal: z.ZodType<ProcessingAckRefusal> = z.union([
  z.strictObject({
    code: z.enum(PROCESSING_ACK_CODES),
    caller: storedMessageSender,
    delivery: storedDeliveryId,
    outcome: z.enum(PROCESSING_OUTCOMES).exactOptional(),
  }),
  z.strictObject({
    code: z.enum(PROCESSING_ACK_CODES),
    caller: storedMessageSender,
    deliveryDigest: storedDeliveryDigest,
  }),
]);

/** What a refusal keeps of the delivery the command named: see {@link JudgedDelivery}. */
async function judgedDelivery(delivery: Delivery, id: DeliveryId): Promise<JudgedDelivery> {
  return delivery.state.status === "absent" ? { deliveryDigest: await digestOf(id) } : { delivery: id };
}

/** The SHA-256 of a delivery id a request gave, in hex. */
async function digestOf(id: DeliveryId): Promise<string> {
  return sha256Hex(`delivery:${id}`);
}

/** Whether a stored refusal was judged for the ack a retry asks for: its caller, in its session, and its delivery. */
async function judgedForAck(
  stored: { readonly caller: MailboxCaller } & JudgedDelivery,
  ack: AckSubject,
): Promise<boolean> {
  if (!sameCaller(stored.caller, ack.caller)) return false;
  return "delivery" in stored
    ? stored.delivery === ack.delivery
    : stored.deliveryDigest === (await digestOf(ack.delivery));
}

/** Thin: the caller's standing and the delivery are read, and the delivery decides; a refusal keeps what it was judged for. */
const ackReceiptHandler: Handler<AckReceipt, ReceiptAckRefusal> = {
  name: "AckReceipt",
  error: receiptAckRefusal,
  streams: (command) => ({
    reads: [callerStream(command.caller, command.topology), Delivery.stream(command.delivery)],
    writes: [Delivery.stream(command.delivery)],
  }),
  async decide(models, command, context) {
    const reading = await readCaller(models, { caller: command.caller, topology: command.topology });
    const { model: delivery } = await models.load(Delivery, command.delivery);
    const decided = delivery.ackReceipt(command, reading, context);
    if (decided.ok) return decided;
    return err({ ...decided.error, caller: command.caller, ...(await judgedDelivery(delivery, command.delivery)) });
  },
  // A first receipt ack frees the place the delivery took among its pair's mail not taken.
  async writeIndexes(tx, { events }) {
    await countDeliveries(tx, events, "append");
  },
  // A session's retry is judged by its token; a person's by whether they still hold a role in the topology.
  async judgeRetry(models, command) {
    if (command.caller.kind !== "person") return ok(undefined);
    const reading = await readCaller(models, { caller: command.caller, topology: command.topology });
    const judged = judgeCaller({ caller: command.caller, topology: command.topology, reading });
    return judged.ok ? judged : err({ ...judged.error, caller: command.caller, delivery: command.delivery });
  },
};

/** Thin, as acking receipt is. */
const ackProcessingHandler: Handler<AckProcessing, ProcessingAckRefusal> = {
  name: "AckProcessing",
  error: processingAckRefusal,
  streams: (command) => ({
    reads: [callerStream(command.caller, command.topology), Delivery.stream(command.delivery)],
    writes: [Delivery.stream(command.delivery)],
  }),
  async decide(models, command, context) {
    const reading = await readCaller(models, { caller: command.caller, topology: command.topology });
    const { model: delivery } = await models.load(Delivery, command.delivery);
    const decided = delivery.ackProcessing(command, reading, context);
    if (decided.ok) return decided;
    return err({ ...decided.error, caller: command.caller, ...(await judgedDelivery(delivery, command.delivery)) });
  },
  async judgeRetry(models, command) {
    if (command.caller.kind !== "person") return ok(undefined);
    const reading = await readCaller(models, { caller: command.caller, topology: command.topology });
    const judged = judgeCaller({ caller: command.caller, topology: command.topology, reading });
    return judged.ok ? judged : err({ ...judged.error, caller: command.caller, delivery: command.delivery });
  },
};

/**
 * Records that the caller has the delivery's message: `ReceiptAcked`,
 * asserted by the position or the person. The delivery must have been handed
 * over, by any route and to any session; a second receipt from the same
 * session or person is `delivery_receipt_already_acked`, and a delivery never
 * created and one in another mailbox are both `delivery_unknown`, with
 * nothing appended.
 *
 * The command id is the caller's, so a retry returns what the first call
 * did, and stores nothing. A retry by another caller, or for another
 * delivery, throws: a command id is not secret, and its stored outcome
 * belongs to the ack it was judged for, so another caller would otherwise be
 * told its receipt was recorded when it was not, or learn how someone else's
 * ack was judged. A later session of the same position counts as another
 * caller, since a receipt belongs to the session that sent it.
 */
export async function ackReceipt(
  host: MailboxHost,
  call: { readonly command: AckReceipt; readonly context: CallContext },
): Promise<Result<void, ReceiptAckError>> {
  const { command, context } = call;
  const handled = await handle(host.storage, { handler: ackReceiptHandler, command, context });
  if (!handled.ok) {
    if (!(await judgedForAck(handled.error, command))) throw ackedByAnother(command);
    if (handled.error.code === "delivery_collection_expired")
      await expireCollection(host, { delivery: command.delivery, context });
    return err({ code: handled.error.code });
  }
  if (!recordsAck(onlyEvent(handled.value, "AckReceipt"), command)) throw ackedByAnother(command);
  return ok(undefined);
}

/**
 * Records that the caller is done with the delivery's message:
 * `ProcessingAcked`, asserted by the position or the person. It needs
 * the delivery's current receipt to be from the caller's own session, or for
 * a person's delivery from the person, and is `delivery_receipt_not_acked`
 * otherwise. It ends the delivery, and every ack after it is
 * `delivery_processing_already_acked`. A delivery never created and one in
 * another mailbox are both `delivery_unknown`, with nothing appended.
 *
 * Retried as a receipt is: a retry returns what the first call did, and one
 * by another caller or for another delivery throws.
 */
export async function ackProcessing(
  host: MailboxHost,
  call: { readonly command: AckProcessing; readonly context: CallContext },
): Promise<Result<void, ProcessingAckError>> {
  const { command, context } = call;
  const handled = await handle(host.storage, { handler: ackProcessingHandler, command, context });
  if (!handled.ok) {
    if (!(await judgedForAck(handled.error, command))) throw ackedByAnother(command);
    if (handled.error.code === "delivery_collection_expired")
      await expireCollection(host, { delivery: command.delivery, context });
    return err({ code: handled.error.code });
  }
  if (!recordsAck(onlyEvent(handled.value, "AckProcessing"), command)) throw ackedByAnother(command);
  return ok(undefined);
}

/**
 * Receives the mail in the caller's mailbox after the cursor, and hands over
 * each delivery the page holds, then returns a notice of each. Returns at once,
 * with no notices when there is no mail: waiting is the host's.
 *
 * The caller is judged and the inbox read in one transaction; then each
 * delivery is handed over by a command of its own, with an id taken from the
 * call context, in a transaction of its own, so no command writes several
 * delivery streams. A receive that returns nothing appends nothing and stores
 * no outcome. An old cursor returns the same deliveries in the same order,
 * and hands over only those the caller was not given before (#417).
 *
 * A receive that gives returns reads them in the same transaction, and gives
 * the deliveries and the returns after the cursor in cursor order, a page of
 * at most {@link INBOX_PAGE_MAX} of both together; a return is given and
 * hands nothing over. One that passes over returns reads its page of
 * deliveries as before, and when that page holds every delivery after the
 * cursor, its `next` passes the mailbox's last return too, so a client that
 * never reads returns is not given them later from an old cursor
 * (23 Dec 2026, #259).
 *
 * A caller who loses its standing while a receive is handing over (a later
 * session binds the position, or the person's role is unbound) stops it at
 * the next handover: the receive returns the notices given before it, those
 * the session already had among them, and the returns before it, with the
 * cursor after the last. Refused before it recorded any handover, the
 * receive is refused with that handover's error, whatever it gave before it,
 * which a receive from the same cursor gives again (#417).
 */
export async function receiveMail(
  host: MailboxHost,
  call: { readonly request: ReceiveMail; readonly context: CallContext },
): Promise<Result<ReceivedMail, ReceiveError>> {
  const { context } = call;
  const { topology, after, returns } = call.request;
  // A listener receives as its position's session, so everything after this reads one kind of caller.
  const caller = receivingAs(call.request.caller);
  const request = { topology, caller };
  if (!Number.isSafeInteger(after) || after < 0) return err({ code: "receive_cursor_invalid" });
  const page = await host.storage.transaction(async (tx) => {
    const models: ModelLoader = { load: (model, id) => load(tx, model, id), readIndex: (read) => read(tx) };
    const reading = await readCaller(models, { caller, topology });
    const judged = judgeCaller({ caller, topology, reading });
    if (!judged.ok) return judged;
    const read = await readReceivePage(tx, { now: context.now, mailbox: mailboxOf(caller), after, returns });
    const deliveries = read.items.flatMap((item) => (item.kind === "delivery" ? [item.delivery] : []));
    return ok({ ...read, adding: await addingFact(models, context, { ...request, deliveries, reading }) });
  });
  if (!page.ok) return page;
  // Reserve before issuing a command. A retry after a lost response may
  // have no evidence of how many of the commands already committed.
  const budget = context.receiveBudget ?? { remaining: COLLECTION_BATCH };
  for (const delivery of page.value.expired) {
    if (budget.remaining <= 0) break;
    budget.remaining -= 1;
    await expireCollection(host, { delivery, context });
  }
  // One after another: each handover is a command, and a later one must not start before an earlier commits.
  const notices: MailNotice[] = [];
  const given: ReturnNotice[] = [];
  let next = after;
  for (const item of page.value.items) {
    const { kind, ...notice } = item;
    if (kind === "return") {
      given.push(notice);
      next = notice.cursor;
      continue;
    }
    // Given again with nothing recorded: the page's read judged the caller,
    // and a handover would tell no one anything (#417).
    if (!page.value.adding.has(notice.delivery)) {
      notices.push(notice);
      next = notice.cursor;
      continue;
    }
    const handed = await handOver(host, { request, delivery: notice.delivery, route: "receive", context });
    if (!handed.ok) {
      // The inbox listed the delivery in this caller's mailbox, so only the caller can be refused.
      if (handed.error.code === "delivery_collection_expired") continue;
      if (handed.error.code === "delivery_unknown") {
        throw new Error(`Delivery ${notice.delivery} is in the inbox of a caller its delivery does not name`);
      }
      // The caller lost its standing since the read: a later session holds the
      // position, or the person holds no role now. What was given before it
      // is returned, mail the caller already had included; a page that
      // handed nothing over is refused, though it gave mail the caller
      // already had, since the stop is in hand and the caller is told it now.
      if (!notices.some((each) => page.value.adding.has(each.delivery))) return err(handed.error);
      return ok({ notices, returns: given, next });
    }
    notices.push(notice);
    next = notice.cursor;
  }
  return ok({ notices, returns: given, next: Math.max(next, page.value.passedTo) });
}

/** One item of a receive's page: a delivery to hand over, or a return to give. */
type ReceiveItem = ({ readonly kind: "delivery" } & MailNotice) | ({ readonly kind: "return" } & ReturnNotice);

/**
 * A receive's page, in cursor order, and the cursor of the last return it
 * passes over, which `next` moves to once every item is given, or 0.
 */
type ReceivePage = {
  readonly expired: readonly DeliveryId[];
  readonly items: readonly ReceiveItem[];
  readonly passedTo: number;
};

function noticeOf({ delivery, message, cursor, state, collectBy }: InboxEntry): MailNotice {
  return {
    delivery,
    message,
    cursor,
    ...(collectBy !== undefined && (state === "created" || state === "handed_over") ? { collectBy } : {}),
  };
}

async function readReceivePage(
  tx: StorageTransaction,
  read: { readonly now: Instant; readonly mailbox: Mailbox; readonly after: number; readonly returns: ReturnsRead },
): Promise<ReceivePage> {
  const { mailbox, after } = read;
  const page = { mailbox, after, limit: INBOX_PAGE_MAX };
  const { entries, expired } = await readForReceive(tx, { ...page, now: read.now });
  const deliveries = entries.map((entry): ReceiveItem => ({ kind: "delivery", ...noticeOf(entry) }));
  switch (read.returns) {
    case "passed_over":
      // A full page may have deliveries after it, which come before a later
      // return, so the returns past it are passed by the receive that reads them.
      return {
        expired,
        items: deliveries,
        passedTo: deliveries.length < INBOX_PAGE_MAX ? await lastReturnCursor(tx, mailbox) : 0,
      };
    case "given": {
      const returned = (await readReturns(tx, page)).entries.map(
        ({ delivery, message, cursor }): ReceiveItem => ({ kind: "return", delivery, message, cursor }),
      );
      // Each read holds the first page of its own kind, so the first page of both is among them.
      const items = [...deliveries, ...returned].sort((a, b) => a.cursor - b.cursor).slice(0, INBOX_PAGE_MAX);
      return { expired, items, passedTo: 0 };
    }
    default:
      return unreachable(read.returns);
  }
}

/**
 * Hands over the open mail of a session's position, by the route
 * `report_in`, as a session that has just reported in is given it: every
 * delivery with no processing ack, whatever else it has, first page only, at
 * most {@link INBOX_PAGE_MAX}. Called by report-in after its own command has
 * committed.
 *
 * The page, a look at whether one more open delivery follows it, and
 * the mailbox's last cursor are read in one transaction; then each delivery
 * is handed over as a receive hands over, by a command of its own with an id
 * from the call context. `next` is the mailbox's last cursor when nothing
 * more is open, so a receive from it returns only mail that came
 * later and, when it reads returns, those after that cursor; otherwise it is the cursor after the last notice, and `more` says
 * the rest waits.
 *
 * A session that loses its standing partway (a later session binds the
 * position) stops it: the answer holds the notices given before the refused
 * handover, those the session already had among them, with the cursor after
 * the last, or 0 when none, and `more` is true. The session learns it was
 * replaced at its next call. A receive ends otherwise: one refused before it
 * recorded any handover is refused, since the stop is in hand and the caller
 * is told it now, where a report-in's binding has already committed.
 *
 * With `returns` given, the mailbox's returns are read in the same
 * transaction, a page and a look at whether one more follows it, and listed
 * beside the deliveries on every ending, a refused one included; `next` is
 * the same either way. Passed over, the answer has no such keys, as a
 * released client reads it (23 Dec 2026, #259).
 */
export async function handOverWaiting(
  host: MailboxHost,
  call: {
    readonly request: { readonly topology: TopologyName; readonly caller: MailboxCaller };
    readonly context: CallContext;
    readonly returns: ReturnsRead;
  },
): Promise<WaitingMail> {
  const { request, context } = call;
  const mailbox = mailboxOf(request.caller);
  const read = await host.storage.transaction(async (tx) => {
    const models: ModelLoader = { load: (model, id) => load(tx, model, id), readIndex: (read) => read(tx) };
    const page = await readForReceive(tx, {
      now: context.now,
      mailbox,
      after: 0,
      limit: INBOX_PAGE_MAX,
      openOnly: true,
    });
    const beyond = await readOpenDeliveries(tx, { now: context.now, mailbox, after: page.next, limit: 1 });
    const deliveries = page.entries.map(({ delivery }) => delivery);
    return {
      page,
      adding: await addingFact(models, context, {
        ...request,
        deliveries,
        reading: await readCaller(models, request),
      }),
      more: beyond.entries.length > 0,
      last: await lastCursor(tx, mailbox),
      returned: await waitingReturns(tx, { mailbox, returns: call.returns }),
    };
  });
  for (const delivery of read.page.expired) await expireCollection(host, { delivery, context });
  const waiting = (mail: WaitingDeliveries): WaitingMail =>
    read.returned === undefined ? mail : { ...mail, ...read.returned };
  const notices: MailNotice[] = [];
  for (const entry of read.page.entries) {
    const { delivery } = entry;
    if (!read.adding.has(delivery)) {
      notices.push(noticeOf(entry));
      continue;
    }
    const handed = await handOver(host, { request, delivery, route: "report_in", context });
    if (!handed.ok) {
      // The inbox listed the delivery in this caller's mailbox, so only the caller can be refused.
      if (handed.error.code === "delivery_collection_expired") continue;
      if (handed.error.code === "delivery_unknown") {
        throw new Error(`Delivery ${delivery} is in the inbox of a caller its delivery does not name`);
      }
      return waiting({ notices, next: notices.at(-1)?.cursor ?? 0, more: true });
    }
    notices.push(noticeOf(entry));
  }
  return waiting(read.more ? { notices, next: read.page.next, more: true } : { notices, next: read.last, more: false });
}

/** The first page of the mailbox's returns, and whether one more follows it, for a report-in that reads them. */
async function waitingReturns(
  tx: StorageTransaction,
  read: { readonly mailbox: Mailbox; readonly returns: ReturnsRead },
): Promise<WaitingReturns | undefined> {
  switch (read.returns) {
    case "passed_over":
      return undefined;
    case "given": {
      const page = await readReturns(tx, { mailbox: read.mailbox, after: 0, limit: INBOX_PAGE_MAX });
      const beyond = await readReturns(tx, { mailbox: read.mailbox, after: page.next, limit: 1 });
      return {
        returns: page.entries.map(({ delivery, message, cursor }) => ({ delivery, message, cursor })),
        moreReturns: beyond.entries.length > 0,
      };
    }
    default:
      return unreachable(read.returns);
  }
}

/**
 * Fetches the message of one delivery in the caller's mailbox, and hands the
 * delivery over by fetch. A delivery never created and one in another
 * mailbox are refused alike, as `delivery_unknown`, with nothing appended.
 *
 * The handover is a command with an id taken from the call context, so a
 * fetch that adds a fact hands the delivery over; a second fetch by the same
 * session records nothing (#417), judged by the read that asks. The message is read
 * after the handover commits, in a transaction of its own: a delivery's
 * message and a body never change once stored.
 */
export async function fetchMessage(
  host: MailboxHost,
  call: {
    readonly request: FetchMessage;
    readonly readsMulticast?: boolean;
    readonly readsDeadline?: boolean;
    readonly context: CallContext;
    readonly names?: Names;
    readonly sessions?: Sessions;
  },
): Promise<Result<FetchedMessage, HandOverError>> {
  const { request, context, names = "passed_over", sessions = "passed_over" } = call;
  const adding = await host.storage.transaction(async (tx) => {
    const models: ModelLoader = { load: (model, id) => load(tx, model, id), readIndex: (read) => read(tx) };
    const reading = await readCaller(models, request);
    return addingFact(models, context, { ...request, deliveries: [request.delivery], reading });
  });
  if (adding.has(request.delivery)) {
    const handed = await handOver(host, { request, delivery: request.delivery, route: "fetch", context });
    if (!handed.ok) {
      if (handed.error.code === "delivery_collection_expired")
        await expireCollection(host, { delivery: request.delivery, context });
      return handed;
    }
  }
  const fetched = await host.storage.transaction(async (tx) => {
    const { state } = (await load(tx, Delivery, request.delivery)).model;
    if (state.status === "absent") throw new Error(`Delivery ${request.delivery} was handed over and is absent`);
    if (collectionExpired(state, context.now)) return undefined;
    const body = await readMessageBody(tx, state.message);
    if (body === undefined) throw new Error(`Message ${state.message} of delivery ${request.delivery} has no body`);
    const { kind, sender, stamp, reference, recipient } = state;
    const senderKey = names === "given" ? await keyOf(tx, sender) : undefined;
    const forSession = sessions === "given" && recipient.kind === "session" ? recipient.generation : undefined;
    return {
      kind,
      sender,
      stamp,
      ...(reference === undefined ? {} : { reference }),
      body,
      ...(senderKey === undefined ? {} : { senderKey }),
      ...(call.readsDeadline &&
      state.collectBy !== undefined &&
      (state.status === "created" || state.status === "handed_over")
        ? { collectBy: state.collectBy }
        : {}),
      ...(call.readsMulticast ? await recipientCount(tx, state.message) : {}),
      ...(forSession === undefined ? {} : { forSession }),
    };
  });
  return fetched === undefined ? err({ code: "delivery_collection_expired" }) : ok(fetched);
}

/**
 * The key of the position that sent a message, or none for a person. A
 * position keeps its key once created, retired included, and a message a
 * position sent was sent once it was created, so an absent sender is a bug.
 */
async function keyOf(tx: StorageTransaction, sender: MessageSender): Promise<PositionKey | undefined> {
  switch (sender.kind) {
    case "person":
      return undefined;
    case "position": {
      const { state } = (await load(tx, Position, sender.position)).model;
      if (state.status === "absent") throw new Error(`Position ${sender.position} sent a message and is absent`);
      return state.key;
    }
    default:
      return unreachable(sender);
  }
}

/** Fetch one return in `caller`'s mailbox, as its sender, judged in `topology` as a receive is. */
export type FetchReturn = {
  readonly topology: TopologyName;
  readonly caller: MailboxCaller;
  readonly delivery: DeliveryId;
};

/**
 * A returned message as its sender fetches it: what the return and its
 * delivery recorded, and the body. A return of a position's mail says only
 * that no session of the position acked receipt of it before the position
 * retired, by a drain's end or an apply with no session bound; one of a
 * session's mail, that the session was not done with it when a later
 * session was bound or the position retired. Neither says that no one read
 * it.
 */
export type ReturnedMessage = {
  readonly delivery: DeliveryId;
  readonly message: MessageId;
  /** The position whose mailbox the delivery left: for one session's mail, that session's position. */
  readonly recipient: PositionId;
  readonly kind: MessageKind;
  readonly reference?: string;
  readonly sentAt: Instant;
  readonly returnedAt: Instant;
  readonly reason: GivenReturnReason;
  readonly body: string;
  /**
   * For callers that read session mail, the named session's generation
   * or the one holding a group's position at return, and whether receipt
   * was acked. An earlier generation can have acked a group's mail.
   */
  readonly session?: { readonly generation: number; readonly taken: boolean };
};

/**
 * Fetch one return in the caller's mailbox: a read, which stores nothing and
 * takes no command id, since a return hands nothing over. The caller is
 * judged as a receive judges it, so a position whose session is not current
 * is refused as it would be there. A return that does not exist and one in
 * another sender's mailbox are both `delivery_unknown`, so an id tells a
 * caller nothing of returns that are not its own.
 */
export async function fetchReturn(
  host: MailboxHost,
  call: { readonly request: FetchReturn; readonly sessions?: Sessions },
): Promise<Result<ReturnedMessage, HandOverError>> {
  const { topology, caller, delivery } = call.request;
  const { sessions = "passed_over" } = call;
  return host.storage.transaction(async (tx) => {
    const models: ModelLoader = { load: (model, id) => load(tx, model, id), readIndex: (read) => read(tx) };
    const judged = judgeCaller({ caller, topology, reading: await readCaller(models, { caller, topology }) });
    if (!judged.ok) return judged;
    const entry = await readReturn(tx, { mailbox: mailboxOf(caller), delivery });
    if (entry === undefined) return err({ code: "delivery_unknown" });
    const body = await readMessageBody(tx, entry.message);
    if (body === undefined) throw new Error(`Message ${entry.message} of returned delivery ${delivery} has no body`);
    const { message, recipient, kind, reference, sentAt, returnedAt, reason } = entry;
    const session = sessions === "given" ? await sessionReturned(tx, delivery) : undefined;
    return ok({
      delivery,
      message,
      recipient,
      kind,
      ...(reference === undefined ? {} : { reference }),
      sentAt,
      returnedAt,
      reason,
      body,
      ...(session === undefined ? {} : { session }),
    });
  });
}

/**
 * The generation and receipt the return recorded, absent for a numbered
 * position's mail. Read the stream because the inbox does not keep both.
 * A return the inbox lists that its stream lacks is a bug.
 */
async function sessionReturned(tx: StorageTransaction, delivery: DeliveryId): Promise<ReturnedMessage["session"]> {
  const { state } = (await load(tx, Delivery, delivery)).model;
  if (state.status !== "returned") throw new Error(`Delivery ${delivery} is listed as returned and is ${state.status}`);
  const { returned } = state;
  switch (returned.kind) {
    case "position":
      return undefined;
    case "group_position":
    case "session":
      return { generation: returned.generation, taken: returned.taken };
    default:
      return unreachable(returned);
  }
}

/** List the returns in the caller's mailbox after a cursor, as their sender. */
export type ListReturns = {
  readonly topology: TopologyName;
  readonly caller: MailboxCaller;
  readonly after: number;
};

/**
 * A page of the caller's returns after the cursor given, in cursor order, at
 * most {@link INBOX_PAGE_MAX}; `next` is the cursor of the last return
 * listed, or the cursor given when none is, and `more` says whether one more
 * return follows the page.
 */
export type ReturnsPage = {
  readonly returns: readonly ReturnNotice[];
  readonly next: number;
  readonly more: boolean;
};

/**
 * Lists the returns in the caller's mailbox after `after`: a read, which
 * stores nothing and takes no command id, since a return hands nothing over.
 * A receive gives returns too, but gives every delivery it meets, those
 * acked as done long since included, so a session that read its returns
 * past report-in's first page by receiving left a `DeliveryHandedOver` in
 * the log for each at every report-in (24 Dec 2026, #259); since #417 such a
 * giving records nothing, and this read still pages returns alone. The caller is
 * judged as a receive judges it. `next` is for the next page of returns, not
 * a mailbox cursor: a receive from it would pass over the deliveries before.
 */
export async function listReturns(
  host: MailboxHost,
  call: { readonly request: ListReturns },
): Promise<Result<ReturnsPage, ReceiveError>> {
  const { topology, caller, after } = call.request;
  if (!Number.isSafeInteger(after) || after < 0) return err({ code: "receive_cursor_invalid" });
  return host.storage.transaction(async (tx) => {
    const models: ModelLoader = { load: (model, id) => load(tx, model, id), readIndex: (read) => read(tx) };
    const judged = judgeCaller({ caller, topology, reading: await readCaller(models, { caller, topology }) });
    if (!judged.ok) return judged;
    const mailbox = mailboxOf(caller);
    const page = await readReturns(tx, { mailbox, after, limit: INBOX_PAGE_MAX });
    const beyond = await readReturns(tx, { mailbox, after: page.next, limit: 1 });
    return ok({
      returns: page.entries.map(({ delivery, message, cursor }) => ({ delivery, message, cursor })),
      next: page.next,
      more: beyond.entries.length > 0,
    });
  });
}

/**
 * List the notices a session was given and has not acked receipt of, as its
 * listener or the session itself: the cursors after `after` and no later
 * than `through`, the cursor the listener had reached.
 */
export type ListUnacked = {
  readonly topology: TopologyName;
  readonly caller: Extract<MailboxCaller, { readonly kind: "position" }>;
  readonly after: number;
  readonly through: number;
};

/** A notice a session was given and has not acked receipt of, as its listener printed it. */
export type UnackedNotice = {
  readonly collectBy?: Instant;
  readonly delivery: DeliveryId;
  readonly message: MessageId;
  /** The cursor after this delivery: a receive from it returns what follows. */
  readonly cursor: number;
};

/**
 * A page of a session's unacked notices, oldest first, at most
 * {@link INBOX_PAGE_MAX}; `next` is the cursor of the last notice listed, or
 * the cursor given when none is, and `more` says whether one more follows
 * the page, no later than `through`.
 */
export type UnackedPage = {
  readonly notices: readonly UnackedNotice[];
  readonly next: number;
  readonly more: boolean;
};

/**
 * Lists what a session's listener printed that the session has not acked
 * receipt of (#523), so a session that lost its listener's lines finds the
 * mail it did not see: the deliveries in its mailbox with cursors in
 * (`after`, `through`] that it has not read, as the owner's count of unread
 * mail counts. A receipt an earlier session of the position acked lists as
 * not acked, since the session bound now has not seen it, and a notice of
 * mail never handed over lists as it stands. A read: it stores nothing,
 * takes no command id and hands nothing over, so a drained session may ask.
 * The caller is judged as a receive judges it.
 */
export async function listUnacked(
  host: MailboxHost,
  call: { readonly request: ListUnacked; readonly now: Instant },
): Promise<Result<UnackedPage, ReceiveError>> {
  const { topology, caller, after, through } = call.request;
  if (!Number.isSafeInteger(after) || after < 0) return err({ code: "receive_cursor_invalid" });
  if (!Number.isSafeInteger(through) || through < after) return err({ code: "receive_cursor_invalid" });
  return host.storage.transaction(async (tx) => {
    const models: ModelLoader = { load: (model, id) => load(tx, model, id), readIndex: (read) => read(tx) };
    const judged = judgeCaller({ caller, topology, reading: await readCaller(models, { caller, topology }) });
    if (!judged.ok) return judged;
    const read = { now: call.now, position: caller.position, generation: caller.generation, through };
    const page = await readUnacked(tx, { ...read, after, limit: INBOX_PAGE_MAX });
    const beyond = await readUnacked(tx, { ...read, after: page.next, limit: 1 });
    return ok({
      notices: page.entries.map(noticeOf),
      next: page.next,
      more: beyond.entries.length > 0,
    });
  });
}

/** Which of its sent mail a session asks for: a page, newest first, or one delivery. */
export type SentSelection =
  | { readonly kind: "page"; readonly before?: number; readonly filter: SentFilter }
  | { readonly kind: "delivery"; readonly delivery: DeliveryId };

/** List the mail a session sent, as its sender, judged in `topology` as a receive is. */
export type ListSent = {
  readonly topology: TopologyName;
  readonly caller: Extract<MailboxCaller, { readonly kind: "position" }>;
  readonly select: SentSelection;
};

/**
 * A page of a session's sent mail, newest first, at most
 * {@link SENT_PAGE_MAX}; `next` is the cursor of the last delivery given, to
 * pass as `before` for the next page, absent when none is, and `more` says
 * whether one more delivery the selection gives follows the page.
 */
export type SentList = {
  readonly sent: readonly SentListed[];
  readonly next?: number;
  readonly more: boolean;
};

/**
 * One delivery in a session's list of its sent mail. A position recipient's
 * key, such as `team/builders-3`, is in it for a call that asked for names,
 * a retired position's too: the name its sender knows it by, where the id
 * alone had the sender look it up (25 Dec 2026, #348).
 */
export type SentListed = SentEntry & { readonly recipientKey?: PositionKey };

/** Why a session's list of its sent mail was refused. */
export type ListSentError = CallerError | { readonly code: "delivery_unknown" };

/**
 * Lists the mail the calling session sent, and where each delivery stands: a
 * read, which stores nothing and takes no command id (#348). Only the
 * session's own sends, by its position in its generation: an earlier session
 * of the same position is another sender, and its mail is not this one's to
 * follow (the lead's ruling on #348). A delivery asked for by id that this
 * session did not send is refused as `delivery_unknown`, whether it is
 * another position's, an earlier session's or one no one made, so the
 * refusal tells nothing of mail not the caller's own. The caller is judged
 * as a receive judges it, so a draining session may still list its mail.
 */
export async function listSent(
  host: MailboxHost,
  call: { readonly request: ListSent; readonly names?: Names },
): Promise<Result<SentList, ListSentError>> {
  const { request, names = "passed_over" } = call;
  const { topology, caller, select } = request;
  return host.storage.transaction(async (tx) => {
    const models: ModelLoader = { load: (model, id) => load(tx, model, id), readIndex: (read) => read(tx) };
    const judged = judgeCaller({ caller, topology, reading: await readCaller(models, { caller, topology }) });
    if (!judged.ok) return judged;
    const by = { position: caller.position, generation: caller.generation };
    switch (select.kind) {
      case "delivery": {
        const entry = await readSentDelivery(tx, { by, delivery: select.delivery });
        if (entry === undefined) return err({ code: "delivery_unknown" });
        return ok({ sent: [await named(tx, entry, { names, keys: new Map() })], more: false });
      }
      case "page": {
        const page = await readSent(tx, {
          by,
          before: select.before,
          limit: SENT_PAGE_MAX,
          filter: select.filter,
        });
        const last = page.entries.at(-1);
        const sent: SentListed[] = [];
        const keys = new Map<PositionId, PositionKey>();
        for (const entry of page.entries) sent.push(await named(tx, entry, { names, keys }));
        return ok({ sent, ...(last === undefined ? {} : { next: last.cursor }), more: page.more });
      }
      default:
        return unreachable(select);
    }
  });
}

/**
 * A sent delivery with its position recipient's key, when the call asked for
 * names. A page often goes to one position many times, so the keys a call has
 * read are kept for that call alone, in `keys`; a position keeps its key once
 * created, so a key read earlier in the same transaction is still its own.
 */
async function named(
  tx: StorageTransaction,
  entry: SentEntry,
  naming: { readonly names: Names; readonly keys: Map<PositionId, PositionKey> },
): Promise<SentListed> {
  // A session's mail is its position's to name, as a position's mail is.
  if (naming.names === "passed_over" || entry.recipient.kind === "person") return entry;
  const position = entry.recipient.position;
  const known = naming.keys.get(position);
  if (known !== undefined) return { ...entry, recipientKey: known };
  const { state } = (await load(tx, Position, position)).model;
  if (state.status === "absent") throw new Error(`Position ${position} was sent mail and is absent`);
  naming.keys.set(position, state.key);
  return { ...entry, recipientKey: state.key };
}

/**
 * Of `deliveries`, those a handover to the caller would record, as each
 * delivery decides (26 Dec 2026, #417), read in the caller's transaction. A
 * delivery whose handover the decision refuses is among them, so its handover
 * is run and refused as it was before: what a caller is given and refused
 * does not change, only what is written. A handover passed over is judged at
 * this read, so a session replaced after it is refused at its next call, as a
 * receive answered just before the replacement would leave it, unless the
 * first handover a receive or a fetch has to make is refused, which refuses
 * that call. A handover this read found adding a fact that another call
 * records first decides again under `handle` and appends nothing, storing an
 * outcome with no events.
 */
async function addingFact(
  models: ModelLoader,
  context: CallContext,
  read: {
    readonly caller: MailboxCaller;
    readonly topology: TopologyName;
    readonly deliveries: readonly DeliveryId[];
    /** The caller's standing as the same transaction read it, so it is read once. */
    readonly reading: CallerReading;
  },
): Promise<ReadonlySet<DeliveryId>> {
  const { caller, topology, reading } = read;
  const adding = new Set<DeliveryId>();
  for (const id of read.deliveries) {
    const { model: delivery } = await models.load(Delivery, id);
    const adds = delivery.handOverAddsFact({ caller, topology }, reading, context.now);
    if (!adds.ok || adds.value) adding.add(id);
  }
  return adding;
}

/** One handover, by a command of its own whose id the call context gives. */
function handOver(
  host: MailboxHost,
  handing: {
    readonly request: { readonly topology: TopologyName; readonly caller: MailboxCaller };
    readonly delivery: DeliveryId;
    readonly route: HandOverDelivery["route"];
    readonly context: CallContext;
  },
): Promise<Result<unknown, HandOverError>> {
  const { request, delivery, route, context } = handing;
  return handle(host.storage, {
    handler: handOverHandler,
    command: {
      commandId: newCommandId(context),
      delivery,
      topology: request.topology,
      caller: request.caller,
      route,
    },
    context,
  });
}

function newCommandId(context: CallContext): CommandId {
  const made = commandId(context.newId());
  if (!made.ok) throw new Error(`The call context gave a new id that does not parse: ${made.error.code}`);
  return made.value;
}

/** The one event a successful ack's stored outcome holds. Anything else is a bug. */
function onlyEvent(stored: readonly StoredEvent[], name: string): StoredEvent {
  const [event, ...rest] = stored;
  if (event === undefined || rest.length > 0) throw new Error(`${name} stored an outcome of other than one event`);
  return event;
}

/** Whether a stored ack is the one `ack` asks for: its delivery, by its caller, in its session. */
function recordsAck(stored: StoredEvent, ack: AckSubject): boolean {
  const event = parseEvent(Delivery, stored);
  switch (event.type) {
    case "DeliveryCreated":
    case "DeliveryHandedOver":
    case "DeliveryReturned":
      throw new Error(`An ack stored ${event.type}`);
    case "ReceiptAcked":
    case "ProcessingAcked":
      break;
    default:
      return unreachable(event);
  }
  return (
    event.stream.id === ack.delivery &&
    sameAsserter(event.assertedBy, asserter(ack.caller)) &&
    event.payload.generation === sessionOf(ack.caller).generation
  );
}

/** Whether two acks were made by the same caller in the same session. */
function sameCaller(a: MailboxCaller, b: MailboxCaller): boolean {
  return sameAsserter(asserter(a), asserter(b)) && sessionOf(a).generation === sessionOf(b).generation;
}

function sameAsserter(a: AssertedBy, b: AssertedBy): boolean {
  if (a.kind === "control_plane" || b.kind === "control_plane") return a.kind === b.kind;
  return a.kind === b.kind && a.id === b.id;
}

/**
 * A retry under a command id whose stored outcome was judged for another ack:
 * a bug in the caller, or a reuse of another's command. The message names
 * only the caller, so it tells no one whose the first ack was.
 */
function ackedByAnother(command: Command & AckSubject): Error {
  const { caller } = command;
  const who =
    caller.kind === "position"
      ? `position ${caller.position} in generation ${caller.generation}`
      : `person ${caller.person}`;
  return new Error(`Command id ${command.commandId} was handled for another ack, and sent again by ${who}`);
}

function mailboxOf(caller: MailboxCaller): Mailbox {
  switch (caller.kind) {
    // A session reads its position's mail and its own (#360).
    case "position":
      return { kind: "position", position: caller.position, session: caller.generation };
    case "person":
      return { kind: "person", person: caller.person };
    default:
      return unreachable(caller);
  }
}
