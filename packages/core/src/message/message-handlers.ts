import { earliestUnasked, markUnasked } from "../ask-lapse/ask-lapse.ts";
import { grantKindFor } from "../authority/authority.ts";
import { Delivery } from "../delivery/delivery.ts";
import type { DeliveryId } from "../delivery-id/delivery-id.ts";
import { expireCollection } from "../delivery-return/delivery-return.ts";
import { dueAt } from "../due/due.ts";
import type { StoredEvent } from "../event/event.ts";
import { readLog } from "../event-store/event-store.ts";
import { openGroupIds, openPositions } from "../group-positions/group-positions.ts";
import type { CallContext } from "../handler/call-context.ts";
import { readOutcome } from "../handler/command-outcome.ts";
import { type Handler, handle, sameCommandRetried } from "../handler/handler.ts";
import type { Host, PageHost } from "../host/host.ts";
import { isRecipient, judgeCaller, readCaller } from "../mailbox-caller/mailbox-caller.ts";
import { storeMessageBody } from "../message-body/message-body.ts";
import { type MessageId, messageId } from "../message-id/message-id.ts";
import { type MessageSender, sameSender } from "../message-party/message-party.ts";
import { load, parseEvent } from "../model/model.ts";
import { Position } from "../position/position.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import { readSendCounts } from "../send-counts/send-counts.ts";
import { keepLimitReached, limitTellDueAt } from "../send-limit-told/send-limit-told.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import type { Instant } from "../time/time.ts";
import { Topology } from "../topology/topology.ts";
import { readWorkspaceClosed } from "../workspace-closing/workspace-closed-index.ts";
import { teamPositions } from "./expansion.ts";
import {
  type DeliveryEntry,
  Message,
  type SendError,
  type SendMessage,
  type SendMessageAs,
  type SendRefusal,
  sendRefusal,
} from "./message.ts";
import { countSending } from "./message-counts.ts";
import { createDeliveries } from "./message-policies.ts";
import {
  addressedReply,
  type ReplyError,
  type ReplyMessage,
  type ReplyMessageAs,
  type ReplyRefusal,
  replyRefusal,
} from "./reply.ts";
import { receiveSource, replySource, sourceStreams } from "./reply-policy.ts";
import { sendFingerprint } from "./send-fingerprint.ts";

// Sending is a command through `handle`, then a notice to each position the
// message reached, once the transaction has committed. The handler writes the
// body beside the events, in the same transaction; the log keeps its size,
// and marks each position it reached for the alarm to judge whether that
// position's asks lapsed while the mail waits (#14, step 2, change 3).

/**
 * What a send needs of the host: its storage, the notify that tells a waiting
 * listener it has mail, and the wake that runs the judging of a position's
 * unread mail once it falls due. It can also hint personal pages.
 */
export type SendHost = PageHost & Pick<Host, "notify" | "wake">;

/**
 * A message stored: its id, and the id of each of its deliveries, one per
 * recipient. Who the recipients are is left out: a person is addressed by
 * role, and a sender is not told the workspace user ids of the people who
 * hold it.
 */
export type SentMessage = {
  /** A person's reply or browser send waits for reopening. This describes the current answer, not the stored outcome. */
  readonly closedAt?: Instant;
  readonly collectBy?: Instant;
  readonly message: MessageId;
  readonly deliveries: readonly DeliveryId[];
};

type Outgoing = SendMessage | ReplyMessage;

const writes = {
  storeContent: (tx, command, context) =>
    storeMessageBody(tx, { message: command.message, body: command.body, recordedAt: context.now }),
  // One after another: calls on one storage transaction are never made together.
  async writeIndexes(tx, { context, events }) {
    for (const position of recipientPositions(events)) await markUnasked(tx, { position, now: context.now });
    await countSending(tx, events, "append");
  },
  // A refusal at a limit keeps its first moment of the day, for a person to be told (#381, step 2).
  async writeRefusalIndexes(tx, { context, error }) {
    if (error.code !== "send_limit_reached" || error.sender.kind === "person") return;
    await keepLimitReached(tx, { sender: error.sender.position, refusal: error, now: context.now });
  },
} satisfies Pick<
  Handler<SendMessageAs | ReplyMessageAs, ReplyRefusal>,
  "storeContent" | "writeIndexes" | "writeRefusalIndexes"
>;

/**
 * Thin: the topology, its role bindings where a person is a party, each
 * position named and, for a position's send, the counts the limits on
 * sending are judged on are read, and the message decides. The policy has each
 * delivery create itself, and the body is stored after the events.
 */
const sendMessageHandler: Handler<SendMessageAs, SendRefusal> = {
  name: "SendMessage",
  error: sendRefusal,
  request: {
    fingerprint: sendFingerprint,
    changed: ({ sender }) => ({ code: "send_request_changed", sender }),
  },
  streams: (command) => ({
    reads: [
      Topology.stream(command.topology),
      ...(Message.namesPerson(command) ? [RoleBindings.stream(command.topology)] : []),
      ...Message.positionsNamed(command).map((position) => Position.stream(position)),
      Message.stream(command.message),
    ],
    writes: [Message.stream(command.message)],
  }),
  async expandReads(models, command) {
    const { to, sender } = command;
    if (to.kind !== "team" && to.kind !== "group") return [];
    const { model: topology } = await models.load(Topology, command.topology);
    const positions = new Map<PositionId, Position>();
    if (sender.kind === "position")
      positions.set(sender.position, (await models.load(Position, sender.position)).model);
    const bindings = sender.kind === "person" ? (await models.load(RoleBindings, command.topology)).model : undefined;
    if (!Message.admitsSender(command, { topology, positions, ...(bindings ? { bindings } : {}) })) return [];
    if (to.kind === "group") {
      const ids = await models.readIndex((tx) => openGroupIds(tx, command.topology, to.group));
      return ids.filter((id) => sender.kind === "person" || sender.position !== id).map((id) => Position.stream(id));
    }
    const current = topology.at(topology.version);
    if (!current) return [];
    const joined = current.document.groups ? await models.readIndex((tx) => openPositions(tx, command.topology)) : [];
    return teamPositions(to.team, sender, current.positions, joined).map((id) => Position.stream(id));
  },
  async decide(models, command, context, expanded) {
    const { model: topology } = await models.load(Topology, command.topology);
    const bindings = Message.namesPerson(command)
      ? (await models.load(RoleBindings, command.topology)).model
      : undefined;
    const positions = new Map<PositionId, Position>();
    // One after another: calls on one storage transaction are never made together.
    for (const id of Message.positionsNamed(command)) positions.set(id, (await models.load(Position, id)).model);
    for (const stream of expanded) {
      const id = positionId(stream.id);
      if (!id.ok || stream.kind !== Position.streamKind) throw new Error("Invalid multicast position stream");
      positions.set(id.value, (await models.load(Position, id.value)).model);
    }
    const { model: message } = await models.load(Message, command.message);
    // Read in the send's own transaction, so two sends at once cannot both pass a limit (#381, part 3).
    const { sender } = command;
    const counts =
      sender.kind === "person"
        ? undefined
        : await models.readIndex((tx) =>
            readSendCounts(tx, {
              sender: sender.position,
              recipients: Message.counted(command, bindings, positions),
              at: context.now,
            }),
          );
    return message.send(
      command,
      {
        topology,
        positions,
        ...(bindings === undefined ? {} : { bindings }),
        ...(counts === undefined ? {} : { counts }),
      },
      context,
    );
  },
  // A session's retry is judged by its token; a person's by the same roles as a new send.
  async judgeRetry(models, command, earlier) {
    const { sender } = command;
    if (sender.kind !== "person") return ok(undefined);
    const storedIn = (event: StoredEvent) => {
      const stored = parseEvent(Message, event);
      const { payload } = stored;
      return payload.stamp !== undefined
        ? payload.stamp.topology === command.topology
        : payload.deliveries.every(({ stamp }) => stamp.topology === command.topology);
    };
    sameCommandRetried({ handler: "SendMessage", command }, earlier, storedIn);
    const { model: bindings } = await models.load(RoleBindings, command.topology);
    if (bindings.rolesOf(sender.person).length > 0) return ok(undefined);
    return err({ code: "send_not_authorised", grantKind: grantKindFor(command.kind), sender });
  },
  policies: [createDeliveries],
  ...writes,
};

/** Capture the source for this command alone. Both policies follow MessageStored directly. */
function replyHandler(reply: ReplyMessage): Handler<ReplyMessageAs, ReplyRefusal> {
  const source = { caller: reply.sender, topology: reply.topology, delivery: reply.source, commandId: reply.commandId };
  return {
    name: "ReplyMessage",
    error: replyRefusal,
    request: { fingerprint: sendFingerprint, changed: ({ sender }) => ({ code: "send_request_changed", sender }) },
    streams(command) {
      const reads =
        command.to.kind === "session" ? sendMessageHandler.streams({ ...command, to: command.to }).reads : [];
      return { reads: [...sourceStreams(source), ...reads], writes: [Message.stream(command.message)] };
    },
    async decide(models, command, context) {
      const received = await replySource(models, source, context);
      if (!received.ok) return err({ ...received.error, sender: command.sender });
      const addressed = addressedReply(command, received.value);
      if (!addressed.ok) return addressed;
      return sendMessageHandler.decide(models, addressed.value, context, []);
    },
    // A successor may recover position mail, but never an earlier session's private mail.
    async judgeRetry(models, { sender }) {
      const reading = await readCaller(models, source);
      const judged = judgeCaller({ ...source, reading });
      if (!judged.ok) return err({ ...judged.error, sender });
      const {
        model: { state },
      } = await models.load(Delivery, source.delivery);
      if (state.status !== "absent" && !isRecipient(sender, state.recipient))
        return err({ code: "delivery_unknown", sender });
      return ok(undefined);
    },
    policies: [createDeliveries, receiveSource(source)],
    ...writes,
  };
}

/** The positions a send's events created deliveries for, each once, in their order; a person's mailbox is never marked. */
function recipientPositions(events: readonly StoredEvent[]): readonly PositionId[] {
  const positions = new Set<PositionId>();
  for (const each of events) {
    if (each.stream.kind !== Delivery.streamKind) continue;
    const event = parseEvent(Delivery, each);
    // A session's mail waits in its position's mailbox, so its position is marked too.
    if (event.type === "DeliveryCreated" && event.payload.recipient.kind !== "person")
      positions.add(event.payload.recipient.position);
  }
  return [...positions];
}

/**
 * Sends a message, and tells the host's notify that each position it reached
 * has mail after commit. Only fresh sends give personal page hints.
 *
 * An identical retry returns the same message and deliveries, or the same
 * refusal. A changed request is refused for ids bound since #641. A retry
 * stores nothing; it notifies again, since a notice is only a hint and the
 * first may have been lost. For older outcomes a retry by another sender throws: the command id
 * is the dedupe key, so its stored outcome belongs to the sender it was judged
 * for, and another sender's message would otherwise be dropped while it was
 * told it had been stored.
 *
 * Every call takes a new id from the call context for the message, and a
 * retry leaves it unused: which id the message has is known only once
 * `handle` has read the stored outcome.
 *
 * Notify's contract is to resolve. A host whose notify throws anyway fails
 * the call after the send has committed: the message is stored, and a retry
 * under the same command id returns it and notifies again.
 *
 * The command marks each recipient position's unread mail to be judged, when
 * none is marked (#14, step 2, change 3), and before notifying the send asks
 * wake for the earliest such mark among its recipients, a retry included, so a
 * call cut off before it asked still has the alarm called for. A person's
 * retry refused once their role is gone asks wake for the marks its stored
 * send made too, and is given nothing else of that send.
 */
export async function sendMessage(
  host: SendHost,
  call: { readonly command: SendMessage; readonly context: CallContext; readonly browserSend?: true },
): Promise<Result<SentMessage, SendError>> {
  const { command, context } = call;
  const message = messageId(context.newId());
  if (!message.ok) throw new Error(`The call context gave a new id that does not parse: ${message.error.code}`);
  const handled = await handle(host, {
    handler: sendMessageHandler,
    command: { ...command, message: message.value },
    context,
  });
  if (!handled.ok) {
    await wakeRefused(host, { command, refusal: handled.error }, call.browserSend);
    const { sender: _sender, ...error } = handled.error;
    return err(error);
  }
  return notifySent(host, { command, events: handled.value }, call.browserSend);
}

/** Receive the source and send to its exact sender in one command, with the same wake and notify as a send. */
export async function replyMessage(
  host: SendHost,
  call: { readonly command: ReplyMessage; readonly context: CallContext },
): Promise<Result<SentMessage, ReplyError>> {
  const { command, context } = call;
  const message = messageId(context.newId());
  if (!message.ok) throw new Error(`The call context gave a new id that does not parse: ${message.error.code}`);
  const handled = await handle(host, {
    handler: replyHandler(command),
    command: { ...command, message: message.value },
    context,
  });
  if (!handled.ok) {
    await wakeRefused(host, { command, refusal: handled.error });
    if (handled.error.code === "delivery_collection_expired")
      await expireCollection(host, { delivery: command.source, context });
    const { sender: _sender, ...error } = handled.error;
    return err(error);
  }
  return notifySent(host, { command, events: handled.value });
}

type PersonalOutcome<E> = { readonly closedAt?: Instant } & (
  | { readonly kind: "unknown" | "changed" }
  | { readonly kind: "refused"; readonly error: E }
  | { readonly kind: "sent"; readonly message: MessageId; readonly deliveries: readonly DeliveryId[] }
);

export type ReplyOutcome = PersonalOutcome<ReplyError>;
export type SendOutcome = PersonalOutcome<SendError>;
type Personal<C> = C & { readonly sender: Extract<MessageSender, { kind: "person" }> };

export function storedReplyOutcome(
  host: Pick<Host, "storage">,
  command: Personal<ReplyMessage>,
): Promise<ReplyOutcome | undefined> {
  return storedPersonalOutcome(host, command, "ReplyMessage", (value) => {
    const { sender, ...error } = replyRefusal.parse(value);
    return { sender, error };
  });
}

export function storedSendOutcome(
  host: Pick<Host, "storage">,
  command: Personal<SendMessage>,
): Promise<SendOutcome | undefined> {
  return storedPersonalOutcome(host, command, "SendMessage", (value) => {
    const { sender, ...error } = sendRefusal.parse(value);
    return { sender, error };
  });
}

/** The route scopes the id to this person. Reads never run the handler or its notifications. */
async function storedPersonalOutcome<E>(
  host: Pick<Host, "storage">,
  command: Personal<Outgoing>,
  name: "ReplyMessage" | "SendMessage",
  refusal: (value: unknown) => { sender: MessageSender; error: E },
): Promise<PersonalOutcome<E> | undefined> {
  return host.storage.transaction(async (tx) => {
    const { model } = await load(tx, RoleBindings, command.topology);
    if (model.rolesOf(command.sender.person).length === 0) return undefined;
    const closed = await readWorkspaceClosed(tx);
    const record = await readOutcome(tx, command.commandId);
    if (record?.commandName !== name || record.fingerprint === undefined) return { ...closed, kind: "unknown" };
    if (record.fingerprint !== (await sendFingerprint(command))) return { ...closed, kind: "changed" };
    const stored = record.outcome;
    if (stored.kind === "error") {
      const { sender, error } = refusal(stored.error);
      if (!sameSender(sender, command.sender)) throw sentByAnother(command);
      return { ...closed, kind: "refused", error };
    }
    if (stored.kind !== "events") throw new Error("A successful message recorded no events");
    const events = await readLog(tx, { after: stored.first - 1, limit: stored.last - stored.first + 1 });
    const sent = outcome(events, "source" in command ? command.source : undefined);
    if (!sameSender(sent.sender, command.sender)) throw sentByAnother(command);
    return {
      ...closed,
      kind: "sent",
      message: sent.message,
      deliveries: sent.deliveries.map(({ delivery }) => delivery),
    };
  });
}

async function wakeRefused(
  host: SendHost,
  { command, refusal }: { readonly command: Outgoing; readonly refusal: ReplyRefusal },
  browserSend = false,
): Promise<void> {
  const { sender, ...error } = refusal;
  if (error.code === "send_request_changed") return;
  if (!sameSender(sender, command.sender)) throw sentByAnother(command);
  // A retry refused once the person lost their role gets nothing of the first
  // send's outcome, but that send's marks are still due: a first call cut off
  // after its commit and before it asked wake has its alarm asked for here,
  // as a retry that is given the outcome asks below.
  const due = await host.storage.transaction(async (tx) => {
    if (
      (browserSend || "source" in command) &&
      sender.kind === "person" &&
      (await readWorkspaceClosed(tx)) !== undefined
    )
      return undefined;
    return earliestStoredMark(tx, command);
  });
  if (due !== undefined) await host.wake.callAt(due);
  // A refusal at a limit kept its telling's mark with its outcome; a retry asks again, as a lost first ask needs.
  if (error.code === "send_limit_reached" && sender.kind === "position") {
    const tell = await host.storage.transaction((tx) => limitTellDueAt(tx, sender.position));
    if (tell !== undefined) await host.wake.callAt(tell);
  }
}

async function notifySent(
  host: SendHost,
  { command, events }: { readonly command: Outgoing; readonly events: readonly StoredEvent[] },
  browserSend = false,
): Promise<Result<SentMessage, never>> {
  const sent = outcome(events, "source" in command ? command.source : undefined);
  if (!sameSender(sent.sender, command.sender)) throw sentByAnother(command);
  // Read in a transaction of its own, after the commit, so a retry asks again
  // for the mark its first call wrote, which a lost first ask would otherwise
  // leave to the next call to meet it; asked before notifying, so a notify
  // that throws leaves no mark without the alarm called for.
  // A session's mail waits in its position's mailbox, so its position is marked and notified as the position's is.
  const positions = sent.deliveries.flatMap(({ recipient }) =>
    recipient.kind === "person" ? [] : [recipient.position],
  );
  const answer = {
    ...(sent.collectBy === undefined ? {} : { collectBy: sent.collectBy }),
    message: sent.message,
    deliveries: sent.deliveries.map(({ delivery }) => delivery),
  };
  if (positions.length === 0) return ok(answer);
  const pending = await host.storage.transaction(async (tx) => {
    // Closing can overtake the commit. Reopening wakes the retained marks.
    // Check the role again before disclosing a later closure to the sender.
    if ((browserSend || "source" in command) && command.sender.kind === "person") {
      const { model } = await load(tx, RoleBindings, command.topology);
      const admitted = model.rolesOf(command.sender.person).length > 0;
      const closed = await readWorkspaceClosed(tx);
      if (closed !== undefined) return { waiting: true, ...(admitted ? closed : {}) } as const;
    }
    return { waiting: false, due: await earliestForSend(tx, positions, sent) } as const;
  });
  if (pending.waiting) return ok(pending.closedAt === undefined ? answer : { ...answer, closedAt: pending.closedAt });
  const { due } = pending;
  if (due !== undefined) await host.wake.callAt(due);
  // One after another, after the commit, so a listener that acts on a notice finds the mail.
  for (const { recipient } of sent.deliveries) {
    if (recipient.kind !== "person") await host.notify.mailWaiting(recipient.position);
  }
  return ok(answer);
}

/**
 * The earliest unasked or collection mark for the stored send under this
 * command id, if it stored one; none for a send never handled or one
 * whose stored outcome is a refusal, which created no delivery. Read for every
 * refused send, since only a retry refused after a stored send finds one.
 */
async function earliestStoredMark(tx: StorageTransaction, command: Outgoing): Promise<Instant | undefined> {
  const earlier = await readOutcome(tx, command.commandId);
  if (earlier?.outcome.kind !== "events") return undefined;
  const { first, last } = earlier.outcome;
  const events = await readLog(tx, { after: first - 1, limit: last - first + 1 });
  const positions = recipientPositions(events);
  if (positions.length === 0) return undefined;
  if (events[0]?.payload.collectBy === undefined) return earliestUnasked(tx, positions);
  return earliestForSend(tx, positions, outcome(events, "source" in command ? command.source : undefined));
}

// A retry may find the collection mark already cleared by receipt or return.
async function earliestForSend(
  tx: StorageTransaction,
  positions: readonly PositionId[],
  sent: ReturnType<typeof outcome>,
): Promise<Instant | undefined> {
  const unasked = await earliestUnasked(tx, positions);
  if (sent.collectBy === undefined) return unasked;
  const [one] = sent.deliveries;
  if (one === undefined) throw new Error("Limited send without a delivery");
  const collection = await dueAt(tx, { kind: "collection", stream: one.delivery });
  return collection !== undefined && (unasked === undefined || collection < unasked) ? collection : unasked;
}

/**
 * A retry under a command id whose stored outcome was judged for another
 * sender: a bug in the caller, or a reuse of another's command. The message
 * names only the caller, so it tells no one who the first sender was.
 */
function sentByAnother(command: Outgoing): Error {
  const caller =
    command.sender.kind === "position" ? `position ${command.sender.position}` : `person ${command.sender.person}`;
  return new Error(`Command id ${command.commandId} was handled for another sender, and sent again by ${caller}`);
}

/**
 * What a send's stored outcome records: one MessageStored, then one
 * DeliveryCreated for each delivery it names, in its order. A reply may also hand over and
 * acknowledge its source in that delivery’s stream. Anything else is
 * a bug.
 */
function outcome(
  stored: readonly StoredEvent[],
  source: DeliveryId | undefined,
): {
  readonly message: MessageId;
  readonly sender: MessageSender;
  readonly deliveries: readonly DeliveryEntry[];
  readonly collectBy?: Instant;
} {
  const [first, ...rest] = stored;
  if (first?.stream.kind !== Message.streamKind)
    throw new Error("SendMessage stored an outcome that does not begin with MessageStored");
  const event = parseEvent(Message, first);
  const { deliveries } = event.payload;
  const created = rest
    .map((each) => parseEvent(Delivery, each))
    .filter(
      (each) =>
        !(
          each.stream.kind === Delivery.streamKind &&
          each.stream.id === source &&
          (each.type === "DeliveryHandedOver" || each.type === "ReceiptAcked")
        ),
    );
  const matches =
    created.length === deliveries.length &&
    created.every(
      (each, index) =>
        each.stream.kind === Delivery.streamKind &&
        each.type === "DeliveryCreated" &&
        each.stream.id === deliveries[index]?.delivery &&
        each.payload.message === first.stream.id,
    );
  if (!matches) throw new Error(`SendMessage stored deliveries other than the ${deliveries.length} its message names`);
  const id = messageId(first.stream.id);
  if (!id.ok) throw new Error(`MessageStored is stored in a stream whose id does not parse: ${id.error.code}`);
  return {
    message: id.value,
    sender: event.payload.sender,
    deliveries,
    ...(event.payload.collectBy === undefined ? {} : { collectBy: event.payload.collectBy }),
  };
}
