import { z } from "zod";
import type { AuthorityStamp } from "../authority/authority.ts";
import { Delivery, type HandOverDelivery, type HandOverError, type HandoverRoute } from "../delivery/delivery.ts";
import type { DeliveryId } from "../delivery-id/delivery-id.ts";
import { type CommandId, commandId } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import { type Handler, handle, type ModelLoader } from "../handler/handler.ts";
import type { Host } from "../host/host.ts";
import { INBOX_PAGE_MAX, type Mailbox, readInbox } from "../inbox/inbox.ts";
import {
  type CallerError,
  type CallerReading,
  callerStream,
  judgeCaller,
  type MailboxCaller,
} from "../mailbox-caller/mailbox-caller.ts";
import { readMessageBody } from "../message-body/message-body.ts";
import type { MessageId } from "../message-id/message-id.ts";
import type { MessageKind } from "../message-kind/message-kind.ts";
import type { MessageSender } from "../message-party/message-party.ts";
import { load } from "../model/model.ts";
import { Position } from "../position/position.ts";
import { err, ok, type Result } from "../result/result.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import type { TopologyName } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// Mail coming out again. Receiving reads the caller's mailbox from the inbox
// and hands over each delivery it returns, each by a command of its own;
// fetching hands over one delivery and returns its message with the body.
// Both return at once: waiting for mail is the host's, which asks again when
// the notice for the mailbox comes. Neither is replayed from a stored
// outcome: every call takes new command ids from its context, so returning a
// message twice hands it over twice.

/** What receiving and fetching need of the host: its storage alone. */
export type MailboxHost = Pick<Host, "storage">;

/**
 * Receive the mail in `caller`'s mailbox after `after`, a cursor of zero or
 * more: 0 the first time, then the `next` the last receive returned. The
 * topology is where the caller is judged: a position of it, or a person who
 * holds a role in it.
 */
export type ReceiveMail = {
  readonly topology: TopologyName;
  readonly caller: MailboxCaller;
  readonly after: number;
};

/** One delivery a receive returns: thin, so the body comes only through a fetch. */
export type MailNotice = {
  readonly delivery: DeliveryId;
  readonly message: MessageId;
  /** The cursor after this delivery: a receive from it returns the deliveries that follow. */
  readonly cursor: number;
};

/**
 * What a receive returns: a notice of each delivery after the cursor, in
 * order, at most {@link INBOX_PAGE_MAX}, and the cursor to receive from next,
 * which is the cursor given when there is none.
 */
export type ReceivedMail = { readonly notices: readonly MailNotice[]; readonly next: number };

export type ReceiveError =
  | CallerError
  /** The cursor is not an integer of zero or more that a number holds exactly. */
  | { readonly code: "receive_cursor_invalid" };

/** Fetch the message of one delivery in `caller`'s mailbox, judged in `topology` as a receive is. */
export type FetchMessage = {
  readonly topology: TopologyName;
  readonly caller: MailboxCaller;
  readonly delivery: DeliveryId;
};

/** A message as its recipient fetches it: what its delivery records, and the body. */
export type FetchedMessage = {
  readonly kind: MessageKind;
  readonly sender: MessageSender;
  /** What the send relied on, as the authority check gave it. */
  readonly stamp: AuthorityStamp;
  readonly reference?: string;
  readonly body: string;
};

const handOverError: z.ZodType<HandOverError> = z.discriminatedUnion("code", [
  z.strictObject({ code: z.literal("mailbox_unknown") }),
  z.strictObject({ code: z.literal("mailbox_session_not_current") }),
  z.strictObject({ code: z.literal("delivery_unknown") }),
]);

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
 * Receives the mail in the caller's mailbox after the cursor, and hands over
 * each delivery returned, then returns a notice of each. Returns at once,
 * with no notices when there is no mail: waiting is the host's.
 *
 * The caller is judged and the inbox read in one transaction; then each
 * delivery is handed over by a command of its own, with an id taken from the
 * call context, in a transaction of its own, so no command writes several
 * delivery streams. A receive that returns nothing appends nothing and stores
 * no outcome. An old cursor returns the same deliveries in the same order,
 * and hands each over again.
 *
 * A caller who loses its standing while a receive is handing over (a later
 * session binds the position, or the person's role is unbound) stops it at
 * the next handover: the receive returns the notices of the
 * deliveries handed over before it, with the cursor after the last, as their
 * handovers record. Refused at the first, the receive is refused with that
 * handover's error.
 */
export async function receiveMail(
  host: MailboxHost,
  call: { readonly request: ReceiveMail; readonly context: CallContext },
): Promise<Result<ReceivedMail, ReceiveError>> {
  const { request, context } = call;
  const { topology, caller, after } = request;
  if (!Number.isSafeInteger(after) || after < 0) return err({ code: "receive_cursor_invalid" });
  const page = await host.storage.transaction(async (tx) => {
    const models: ModelLoader = { load: (model, id) => load(tx, model, id) };
    const judged = judgeCaller({ caller, topology, reading: await readCaller(models, { caller, topology }) });
    if (!judged.ok) return judged;
    return ok(await readInbox(tx, { mailbox: mailboxOf(caller), after, limit: INBOX_PAGE_MAX }));
  });
  if (!page.ok) return page;
  // One after another: each handover is a command, and a later one must not start before an earlier commits.
  const notices: MailNotice[] = [];
  for (const { delivery, message, cursor } of page.value.entries) {
    const handed = await handOver(host, { request, delivery, route: "receive", context });
    if (!handed.ok) {
      // The inbox listed the delivery in this caller's mailbox, so only the caller can be refused.
      if (handed.error.code === "delivery_unknown") {
        throw new Error(`Delivery ${delivery} is in the inbox of a caller its delivery does not name`);
      }
      // The caller lost its standing since the read: a later session holds the
      // position, or the person holds no role now. What was handed over is
      // returned, as its handovers record.
      if (notices.length === 0) return err(handed.error);
      break;
    }
    notices.push({ delivery, message, cursor });
  }
  return ok({ notices, next: notices.at(-1)?.cursor ?? page.value.next });
}

/**
 * Fetches the message of one delivery in the caller's mailbox, and hands the
 * delivery over by fetch. A delivery never created and one in another
 * mailbox are refused alike, as `delivery_unknown`, with nothing appended.
 *
 * The handover is a command with an id taken from the call context, so a
 * second fetch of the same delivery hands it over again. The message is read
 * after the handover commits, in a transaction of its own: a delivery's
 * message and a body never change once stored.
 */
export async function fetchMessage(
  host: MailboxHost,
  call: { readonly request: FetchMessage; readonly context: CallContext },
): Promise<Result<FetchedMessage, HandOverError>> {
  const { request, context } = call;
  const handed = await handOver(host, { request, delivery: request.delivery, route: "fetch", context });
  if (!handed.ok) return handed;
  return ok(
    await host.storage.transaction(async (tx) => {
      const { state } = (await load(tx, Delivery, request.delivery)).model;
      if (state.status === "absent") throw new Error(`Delivery ${request.delivery} was handed over and is absent`);
      const body = await readMessageBody(tx, state.message);
      if (body === undefined) throw new Error(`Message ${state.message} of delivery ${request.delivery} has no body`);
      const { kind, sender, stamp, reference } = state;
      return { kind, sender, stamp, ...(reference === undefined ? {} : { reference }), body };
    }),
  );
}

/** One handover, by a command of its own whose id the call context gives. */
function handOver(
  host: MailboxHost,
  handing: {
    readonly request: { readonly topology: TopologyName; readonly caller: MailboxCaller };
    readonly delivery: DeliveryId;
    readonly route: HandoverRoute;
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

/** The caller's standing, read from the one stream `callerStream` names. */
async function readCaller(
  models: ModelLoader,
  judged: { readonly caller: MailboxCaller; readonly topology: TopologyName },
): Promise<CallerReading> {
  const { caller, topology } = judged;
  switch (caller.kind) {
    case "position":
      return { kind: "position", position: (await models.load(Position, caller.position)).model };
    case "person":
      return { kind: "person", bindings: (await models.load(RoleBindings, topology)).model };
    default:
      return unreachable(caller);
  }
}

function mailboxOf(caller: MailboxCaller): Mailbox {
  switch (caller.kind) {
    case "position":
      return { kind: "position", position: caller.position };
    case "person":
      return { kind: "person", person: caller.person };
    default:
      return unreachable(caller);
  }
}
