import { Delivery } from "../delivery/delivery.ts";
import type { DeliveryId } from "../delivery-id/delivery-id.ts";
import type { StoredEvent } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import { type Handler, handle } from "../handler/handler.ts";
import type { Host } from "../host/host.ts";
import { storeMessageBody } from "../message-body/message-body.ts";
import { type MessageId, messageId } from "../message-id/message-id.ts";
import { type MessageSender, sameSender } from "../message-party/message-party.ts";
import { parseEvent } from "../model/model.ts";
import { Position } from "../position/position.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import { Topology } from "../topology/topology.ts";
import {
  type DeliveryEntry,
  Message,
  type SendError,
  type SendMessage,
  type SendMessageAs,
  type SendRefusal,
  sendRefusal,
} from "./message.ts";
import { createDeliveries } from "./message-policies.ts";

// Sending is a command through `handle`, then a notice to each position the
// message reached, once the transaction has committed. The handler writes the
// body beside the events, in the same transaction; the log keeps its size.

/** What a send needs of the host: its storage, and the notify that tells a waiting listener it has mail. */
export type SendHost = Pick<Host, "storage" | "notify">;

/**
 * A message stored: its id, and the id of each of its deliveries, one per
 * recipient. Who the recipients are is left out: a person is addressed by
 * role, and a sender is not told the workspace user ids of the people who
 * hold it.
 */
export type SentMessage = { readonly message: MessageId; readonly deliveries: readonly DeliveryId[] };

/**
 * Thin: the topology, its role bindings where a person is a party, and each
 * position named are read, and the message decides. The policy has each
 * delivery create itself, and the body is stored after the events.
 */
const sendMessageHandler: Handler<SendMessageAs, SendRefusal> = {
  name: "SendMessage",
  error: sendRefusal,
  streams: (command) => ({
    reads: [
      Topology.stream(command.topology),
      ...(Message.namesPerson(command) ? [RoleBindings.stream(command.topology)] : []),
      ...Message.positionsNamed(command).map((position) => Position.stream(position)),
      Message.stream(command.message),
    ],
    writes: [Message.stream(command.message)],
  }),
  async decide(models, command, context) {
    const { model: topology } = await models.load(Topology, command.topology);
    const bindings = Message.namesPerson(command)
      ? (await models.load(RoleBindings, command.topology)).model
      : undefined;
    const positions = new Map<PositionId, Position>();
    // One after another: calls on one storage transaction are never made together.
    for (const id of Message.positionsNamed(command)) positions.set(id, (await models.load(Position, id)).model);
    const { model: message } = await models.load(Message, command.message);
    return message.send(command, { topology, positions, ...(bindings === undefined ? {} : { bindings }) }, context);
  },
  policies: [createDeliveries],
  storeContent: (tx, command, context) =>
    storeMessageBody(tx, { message: command.message, body: command.body, recordedAt: context.now }),
};

/**
 * Sends a message, and tells the host's notify that each position it reached
 * has mail, after the send has committed. A person is never notified.
 *
 * A retry of the same command id by the same sender returns the same message
 * and deliveries, or the same refusal, whatever else the retry carries, and
 * stores nothing; it notifies again, since a notice is only a hint and the
 * first may have been lost. A retry by another sender throws: the command id
 * is the dedupe key, so its stored outcome belongs to the sender it was judged
 * for, and another sender's message would otherwise be dropped while it was
 * told it had been stored.
 *
 * Every call takes a new id from the call context for the message, and a
 * retry leaves it unused: which id the message has is known only once
 * `handle` has read the stored outcome.
 *
 * A throw from the host's notify comes after the send has committed: the
 * message is stored, and a retry of the same command id returns it and
 * notifies again. A caller that treats the throw as a send not made sends
 * again under the same command id, never a new one.
 */
export async function sendMessage(
  host: SendHost,
  call: { readonly command: SendMessage; readonly context: CallContext },
): Promise<Result<SentMessage, SendError>> {
  const { command, context } = call;
  const message = messageId(context.newId());
  if (!message.ok) throw new Error(`The call context gave a new id that does not parse: ${message.error.code}`);
  const handled = await handle(host.storage, {
    handler: sendMessageHandler,
    command: { ...command, message: message.value },
    context,
  });
  if (!handled.ok) {
    const { sender, ...error } = handled.error;
    if (!sameSender(sender, command.sender)) throw sentByAnother(command, sender);
    return err(error);
  }
  const sent = outcome(handled.value);
  if (!sameSender(sent.sender, command.sender)) throw sentByAnother(command, sent.sender);
  // One after another, after the commit, so a listener that acts on a notice finds the mail.
  for (const { recipient } of sent.deliveries) {
    if (recipient.kind === "position") await host.notify.mailWaiting(recipient.position);
  }
  return ok({ message: sent.message, deliveries: sent.deliveries.map(({ delivery }) => delivery) });
}

/** A retry under a command id whose stored outcome was judged for another sender: a bug in the caller, or a reuse of another's command. */
function sentByAnother(command: SendMessage, stored: MessageSender): Error {
  return new Error(
    `Command id ${command.commandId} was handled for sender ${describe(stored)}, and sent again by ${describe(command.sender)}`,
  );
}

function describe(sender: MessageSender): string {
  return sender.kind === "position" ? `position ${sender.position}` : `person ${sender.person}`;
}

/**
 * What a send's stored outcome records: one MessageStored, then one
 * DeliveryCreated for each delivery it names, in its order. Anything else is
 * a bug.
 */
function outcome(stored: readonly StoredEvent[]): {
  readonly message: MessageId;
  readonly sender: MessageSender;
  readonly deliveries: readonly DeliveryEntry[];
} {
  const [first, ...rest] = stored;
  if (first?.stream.kind !== Message.streamKind)
    throw new Error("SendMessage stored an outcome that does not begin with MessageStored");
  const event = parseEvent(Message, first);
  const { deliveries } = event.payload;
  const created = rest.map((each) => parseEvent(Delivery, each));
  const matches =
    created.length === deliveries.length &&
    created.every(
      (each, index) =>
        each.stream.kind === Delivery.streamKind &&
        each.stream.id === deliveries[index]?.delivery &&
        each.payload.message === first.stream.id,
    );
  if (!matches) throw new Error(`SendMessage stored deliveries other than the ${deliveries.length} its message names`);
  const id = messageId(first.stream.id);
  if (!id.ok) throw new Error(`MessageStored is stored in a stream whose id does not parse: ${id.error.code}`);
  return { message: id.value, sender: event.payload.sender, deliveries };
}
