import { z } from "zod";
import { type AuthorityStamp, storedAuthorityStamp } from "../authority/authority.ts";
import type { DeliveryId } from "../delivery-id/delivery-id.ts";
import type { AssertedBy, NewEvent, StoredEvent, StreamRef } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { Command } from "../handler/handler.ts";
import {
  type CallerError,
  type CallerReading,
  isRecipient,
  judgeCaller,
  type MailboxCaller,
} from "../mailbox-caller/mailbox-caller.ts";
import { MESSAGE_BODY_MAX_BYTES } from "../message-body/message-body.ts";
import { type MessageId, messageId } from "../message-id/message-id.ts";
import { type MessageKind, storedMessageKind } from "../message-kind/message-kind.ts";
import {
  type MessageRecipient,
  type MessageSender,
  storedMessageRecipient,
  storedMessageSender,
} from "../message-party/message-party.ts";
import { storedMessageReference } from "../message-reference/message-reference.ts";
import type { EventBody } from "../model/model.ts";
import { err, ok, type Result } from "../result/result.ts";
import type { TopologyName } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// One message to one recipient, in a stream of its own whose id is the
// delivery's id. The send that stores the message opens it, through a policy,
// and the event repeats what the recipient's mailbox shows of the message, so
// the inbox reads delivery streams alone and the delivery never reads the
// message's stream. Handing over and the acks are recorded here as they come.

export type DeliveryCreatedPayload = {
  readonly message: MessageId;
  /** Whose mailbox the delivery is in. */
  readonly recipient: MessageRecipient;
  readonly sender: MessageSender;
  readonly kind: MessageKind;
  /** What the send relied on, as the authority check gave it. */
  readonly stamp: AuthorityStamp;
  /** The size of the message's body in bytes of UTF-8. The body itself is kept outside the log. */
  readonly bodyBytes: number;
  readonly reference?: string;
};

/**
 * Asserted by the control plane: creating a delivery is its own decision
 * about its own records. It claims only that the message is stored for the
 * recipient, not that anyone has it.
 */
export type DeliveryCreated = NewEvent<"DeliveryCreated", 1, DeliveryCreatedPayload>;

/**
 * How a message was returned to its recipient: by a receive, which returns
 * notices, by a fetch, which returns the body, or by report-in, which returns
 * the waiting mail to a session as it starts. Report-in's handover arrives
 * with the mailbox token; the value is part of version 1 so that it needs no
 * new version.
 */
export type HandoverRoute = "receive" | "fetch" | "report_in";

export type DeliveryHandedOverPayload = {
  readonly route: HandoverRoute;
  /** The generation of the position's session that asked. Absent when a person asked. */
  readonly generation?: number;
};

/**
 * Asserted by the control plane: it returned the message, by the route
 * named, to a caller it judged to be the recipient. It claims only that
 * something asked, not that anyone read it. Each return is one event, so a
 * message returned twice is handed over twice.
 */
export type DeliveryHandedOver = NewEvent<"DeliveryHandedOver", 1, DeliveryHandedOverPayload>;

/** Which session acked: a position's, by the generation of its binding. */
export type ReceiptAckedPayload = {
  /** The generation of the position's session that acked. Absent when a person acked. */
  readonly generation?: number;
};

/**
 * Asserted by the position or the person that acked: they say they have the
 * message. It claims only that they said so, not that they read it. A later
 * session of a position may ack again, and its receipt replaces the earlier
 * one as the receipt a processing ack must match.
 */
export type ReceiptAcked = NewEvent<"ReceiptAcked", 1, ReceiptAckedPayload>;

/** How the work a delivery asked for ended, as its recipient says: any of the three ends the delivery. */
export type ProcessingOutcome = "finished" | "declined" | "blocked";

export type ProcessingAckedPayload = {
  readonly outcome: ProcessingOutcome;
  /** The generation of the position's session that acked, the one whose receipt it follows. Absent when a person acked. */
  readonly generation?: number;
};

/**
 * Asserted by the position or the person that acked: they say the work has
 * ended, and how. It claims only that they said so, not that the work was
 * done. It carries no text: an explanation, where one is wanted, is a
 * message of its own.
 */
export type ProcessingAcked = NewEvent<"ProcessingAcked", 1, ProcessingAckedPayload>;
export type DeliveryEvent = DeliveryCreated | DeliveryHandedOver | ReceiptAcked | ProcessingAcked;

// Each outcome keyed by itself, so the compiler refuses an outcome missing or misspelled.
export const PROCESSING_OUTCOMES: { readonly [Outcome in ProcessingOutcome]: Outcome } = {
  finished: "finished",
  declined: "declined",
  blocked: "blocked",
};

// Each route keyed by itself, so the compiler refuses a route missing or misspelled.
const HANDOVER_ROUTES: { readonly [Route in HandoverRoute]: Route } = {
  receive: "receive",
  fetch: "fetch",
  report_in: "report_in",
};

const deliveryEvents = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("DeliveryCreated"),
    v: z.literal(1),
    payload: z.strictObject({
      message: z.string().transform((input, context) => {
        const made = messageId(input);
        if (made.ok) return made.value;
        context.issues.push({ code: "custom", input, message: made.error.code });
        return z.NEVER;
      }),
      recipient: storedMessageRecipient,
      sender: storedMessageSender,
      kind: storedMessageKind,
      stamp: storedAuthorityStamp,
      bodyBytes: z.int().min(0).max(MESSAGE_BODY_MAX_BYTES),
      reference: storedMessageReference.exactOptional(),
    }),
  }),
  z.strictObject({
    type: z.literal("DeliveryHandedOver"),
    v: z.literal(1),
    payload: z.strictObject({
      route: z.enum(HANDOVER_ROUTES),
      generation: z.int().min(1).exactOptional(),
    }),
  }),
  z.strictObject({
    type: z.literal("ReceiptAcked"),
    v: z.literal(1),
    payload: z.strictObject({ generation: z.int().min(1).exactOptional() }),
  }),
  z.strictObject({
    type: z.literal("ProcessingAcked"),
    v: z.literal(1),
    payload: z.strictObject({
      outcome: z.enum(PROCESSING_OUTCOMES),
      generation: z.int().min(1).exactOptional(),
    }),
  }),
]);

/**
 * Each status carries only what exists in it: a delivery not created has no
 * message, only a receipt acked one has a receipt, and only a processed one
 * an outcome. A delivery is handed over from its first handover on, receipt
 * acked from its first receipt and processing acked from its processing
 * ack, which ends it; a handover after an ack leaves it as it is. The
 * receipt is the latest: a later session's replaces an earlier one's.
 */
export type DeliveryState =
  | { readonly status: "absent" }
  | ({ readonly status: "created" } & DeliveryCreatedPayload)
  | ({ readonly status: "handed_over" } & DeliveryCreatedPayload)
  | ({ readonly status: "receipt_acked"; readonly receipt: ReceiptAckedPayload } & DeliveryCreatedPayload)
  | ({ readonly status: "processing_acked"; readonly outcome: ProcessingOutcome } & DeliveryCreatedPayload);

/** The delivery's stream is already open. Only a policy creates deliveries, with new ids, so this is a bug where it is seen. */
export type DeliveryError = { readonly code: "delivery_already_created" };

export type HandOverError =
  | CallerError
  /**
   * No such delivery, or one in another mailbox than the caller's, alike, so
   * a caller learns nothing of deliveries that are not theirs.
   */
  | { readonly code: "delivery_unknown" };

export type ReceiptAckError =
  | HandOverError
  /** The delivery was never handed over: its recipient has not been given it by any route. */
  | { readonly code: "delivery_not_handed_over" }
  /** The same session, or the same person, acked receipt already, so acking again would change nothing. */
  | { readonly code: "delivery_receipt_already_acked" }
  | ProcessedError;

/** The delivery's processing was acked, which ended it: every ack after it is refused. */
export type ProcessedError = { readonly code: "delivery_processing_already_acked" };

export type ProcessingAckError =
  | HandOverError
  /** No receipt is acked, or the current receipt is another session's: a processing ack follows a receipt from its own session. */
  | { readonly code: "delivery_receipt_not_acked" }
  | ProcessedError;

/**
 * Hand the delivery over to `caller`, by `route`, in `topology`. The caller
 * was identified before: a position by its session token, which proved the
 * generation, or a person by the host.
 */
export type HandOverDelivery = Command & {
  readonly delivery: DeliveryId;
  readonly topology: TopologyName;
  readonly caller: MailboxCaller;
  readonly route: HandoverRoute;
};

/**
 * `caller` says it has the delivery's message, in `topology`. The caller was
 * identified before, as for a handover.
 */
export type AckReceipt = Command & {
  readonly delivery: DeliveryId;
  readonly topology: TopologyName;
  readonly caller: MailboxCaller;
};

/** `caller` says the work the delivery asked for has ended, with `outcome`, in `topology`. */
export type AckProcessing = AckReceipt & { readonly outcome: ProcessingOutcome };

/** Create the delivery `delivery` of a message stored. Issued by the message's policy, never by a caller. */
export type CreateDelivery = Command & { readonly delivery: DeliveryId } & DeliveryCreatedPayload;

type Decision<E extends DeliveryError | ReceiptAckError | ProcessingAckError> = Result<readonly DeliveryEvent[], E>;

/** The type and payload of an event a recipient's call decides, each type with its own payload. */
type RecipientEventBody =
  | Pick<DeliveryHandedOver, "type" | "payload">
  | Pick<ReceiptAcked, "type" | "payload">
  | Pick<ProcessingAcked, "type" | "payload">;

/** A delivery's state once it is created. */
type CreatedState = Exclude<DeliveryState, { readonly status: "absent" }>;

export class Delivery {
  static readonly streamKind: string = "delivery";
  static readonly events: z.ZodType<EventBody<DeliveryEvent>> = deliveryEvents;

  readonly state: DeliveryState;

  private constructor(state: DeliveryState) {
    this.state = state;
  }

  static stream(id: DeliveryId): StreamRef {
    return { kind: Delivery.streamKind, id };
  }

  static fromEvents(events: readonly StoredEvent<DeliveryEvent>[]): Delivery {
    return events.reduce((delivery, event) => delivery.#evolve(event), new Delivery({ status: "absent" }));
  }

  create(command: CreateDelivery, context: CallContext): Decision<DeliveryError> {
    switch (this.state.status) {
      case "absent":
        break;
      case "created":
      case "handed_over":
      case "receipt_acked":
      case "processing_acked":
        return err({ code: "delivery_already_created" });
      default:
        return unreachable(this.state);
    }
    // Copied field by field: the event's schema is strict, and a key the
    // command happened to carry would make the stream unloadable.
    const payload: DeliveryCreatedPayload = {
      message: command.message,
      recipient: command.recipient,
      sender: command.sender,
      kind: command.kind,
      stamp: command.stamp,
      bodyBytes: command.bodyBytes,
      ...(command.reference === undefined ? {} : { reference: command.reference }),
    };
    // Read back as a load will read it, so an event the model could not load
    // is never appended: that would make every later load of the stream throw.
    const readBack = Delivery.events.safeParse({ type: "DeliveryCreated", v: 1, payload });
    if (!readBack.success) {
      throw new Error(`CreateDelivery decided an event its own schema refuses:\n${z.prettifyError(readBack.error)}`);
    }
    return ok([
      {
        type: "DeliveryCreated",
        v: 1,
        stream: Delivery.stream(command.delivery),
        assertedBy: { kind: "control_plane" },
        occurredAt: context.now,
        commandId: command.commandId,
        payload,
      },
    ]);
  }

  /**
   * Record that the message is returned to `caller`, when the caller may ask
   * for mail in the topology named and the delivery is in their mailbox. The
   * caller is judged first, from `reading`, the stream `callerStream`
   * names: a position whose session is not the current one is refused before
   * anything of the delivery is looked at. A delivery never created and one
   * in another mailbox are refused alike.
   */
  handOver(command: HandOverDelivery, reading: CallerReading, context: CallContext): Decision<HandOverError> {
    const mine = this.#recipients(command, reading);
    if (!mine.ok) return mine;
    const payload: DeliveryHandedOverPayload = { route: command.route, ...sessionOf(command.caller) };
    return ok([
      this.#decided({
        body: { type: "DeliveryHandedOver", payload },
        command,
        context,
        by: { kind: "control_plane" },
      }),
    ]);
  }

  /**
   * Record that `caller` has the delivery's message, when the delivery was
   * handed over by any route, to any session. The caller is judged and the
   * delivery found in their mailbox as for a handover. A receipt the same
   * session or person acked already is refused; a later session's is
   * recorded, and replaces the earlier as the receipt a processing ack must
   * match.
   */
  ackReceipt(command: AckReceipt, reading: CallerReading, context: CallContext): Decision<ReceiptAckError> {
    const mine = this.#recipients(command, reading);
    if (!mine.ok) return mine;
    const state = mine.value;
    switch (state.status) {
      case "created":
        return err({ code: "delivery_not_handed_over" });
      case "handed_over":
        break;
      case "receipt_acked":
        if (sameSession(state.receipt, command.caller)) return err({ code: "delivery_receipt_already_acked" });
        break;
      case "processing_acked":
        return err({ code: "delivery_processing_already_acked" });
      default:
        return unreachable(state);
    }
    const payload: ReceiptAckedPayload = sessionOf(command.caller);
    return ok([
      this.#decided({ body: { type: "ReceiptAcked", payload }, command, context, by: asserter(command.caller) }),
    ]);
  }

  /**
   * Record that the work the delivery asked for has ended, with the outcome
   * `caller` gives, when the delivery's current receipt is from the caller's
   * own session, or for a person's delivery from the person. Any outcome ends
   * the delivery: every ack after it is refused. The caller is judged and the
   * delivery found in their mailbox as for a handover.
   */
  ackProcessing(command: AckProcessing, reading: CallerReading, context: CallContext): Decision<ProcessingAckError> {
    const mine = this.#recipients(command, reading);
    if (!mine.ok) return mine;
    const state = mine.value;
    switch (state.status) {
      case "created":
      case "handed_over":
        return err({ code: "delivery_receipt_not_acked" });
      case "receipt_acked":
        if (!sameSession(state.receipt, command.caller)) return err({ code: "delivery_receipt_not_acked" });
        break;
      case "processing_acked":
        return err({ code: "delivery_processing_already_acked" });
      default:
        return unreachable(state);
    }
    const payload: ProcessingAckedPayload = { outcome: command.outcome, ...sessionOf(command.caller) };
    return ok([
      this.#decided({ body: { type: "ProcessingAcked", payload }, command, context, by: asserter(command.caller) }),
    ]);
  }

  /**
   * The caller judged, then the delivery found in their mailbox: what every
   * decision a recipient asks for checks first. A position whose session is
   * not the current one is refused before anything of the delivery is looked
   * at; a delivery never created and one in another mailbox are refused
   * alike, so a caller learns nothing of mail that is not theirs.
   */
  #recipients(
    command: { readonly topology: TopologyName; readonly caller: MailboxCaller },
    reading: CallerReading,
  ): Result<CreatedState, HandOverError> {
    const judged = judgeCaller({ caller: command.caller, topology: command.topology, reading });
    if (!judged.ok) return judged;
    const { state } = this;
    if (state.status === "absent" || !isRecipient(command.caller, state.recipient)) {
      return err({ code: "delivery_unknown" });
    }
    return ok(state);
  }

  /**
   * One event of a recipient's decision, read back as a load will read it, so
   * an event the model could not load is never appended: that would make
   * every later load of the stream throw.
   */
  #decided(decided: {
    readonly body: RecipientEventBody;
    readonly command: Command & { readonly delivery: DeliveryId };
    readonly context: CallContext;
    readonly by: AssertedBy;
  }): DeliveryEvent {
    const { body, command, context, by } = decided;
    const { type, payload } = body;
    const readBack = Delivery.events.safeParse({ type, v: 1, payload });
    if (!readBack.success) {
      throw new Error(`${type} was decided with a payload its own schema refuses:\n${z.prettifyError(readBack.error)}`);
    }
    return {
      ...readBack.data,
      stream: Delivery.stream(command.delivery),
      assertedBy: by,
      occurredAt: context.now,
      commandId: command.commandId,
    };
  }

  // Never refuses an event: the decisions above already did. An event that
  // cannot follow the state is a bug or corruption, so it throws.
  #evolve(event: StoredEvent<DeliveryEvent>): Delivery {
    switch (event.type) {
      case "DeliveryCreated":
        if (this.state.status !== "absent") throw cannotFollow(event, this.state);
        return new Delivery({ status: "created", ...event.payload });
      case "DeliveryHandedOver": {
        const state = this.#created(event);
        // A later handover, and one after a receipt, leave the delivery as it is.
        return state.status === "created" ? new Delivery({ status: "handed_over", ...createdOf(state) }) : this;
      }
      case "ReceiptAcked": {
        const state = this.#created(event);
        checkSessionKind(event, state.recipient);
        switch (state.status) {
          case "created":
          case "processing_acked":
            throw cannotFollow(event, state);
          case "handed_over":
            break;
          case "receipt_acked":
            // A session's receipt is refused a second time, and a stale session is refused outright.
            if (!laterSession(state.receipt, event.payload)) {
              throw new Error(`ReceiptAcked from a session no later than the receipt before it, ${where(event)}`);
            }
            break;
          default:
            return unreachable(state);
        }
        return new Delivery({ status: "receipt_acked", ...createdOf(state), receipt: event.payload });
      }
      case "ProcessingAcked": {
        const state = this.#created(event);
        checkSessionKind(event, state.recipient);
        if (state.status !== "receipt_acked") throw cannotFollow(event, state);
        if (state.receipt.generation !== event.payload.generation) {
          throw new Error(`ProcessingAcked from another session than the receipt's, ${where(event)}`);
        }
        return new Delivery({ status: "processing_acked", ...createdOf(state), outcome: event.payload.outcome });
      }
      default:
        return unreachable(event);
    }
  }

  /** The state an event that follows a delivery's creation finds: throws when the delivery is absent. */
  #created(event: StoredEvent<DeliveryEvent>): CreatedState {
    if (this.state.status === "absent") throw cannotFollow(event, this.state);
    return this.state;
  }
}

/** The session a caller acts in, as an event records it: a position's generation, and nothing for a person. */
export function sessionOf(caller: MailboxCaller): { readonly generation?: number } {
  return caller.kind === "position" ? { generation: caller.generation } : {};
}

/** Whether `receipt` was acked in the session `caller` acts in: the same generation of the position, or the person. */
function sameSession(receipt: ReceiptAckedPayload, caller: MailboxCaller): boolean {
  return receipt.generation === sessionOf(caller).generation;
}

/** Whether `later` is from a later session of the position than `earlier`. A person has one session, so never. */
function laterSession(earlier: ReceiptAckedPayload, later: ReceiptAckedPayload): boolean {
  return earlier.generation !== undefined && later.generation !== undefined && later.generation > earlier.generation;
}

/** Who asserts a recipient's ack: the position, or the person, that acked. */
export function asserter(caller: MailboxCaller): AssertedBy {
  switch (caller.kind) {
    case "position":
      return { kind: "position", id: caller.position };
    case "person":
      return { kind: "person", id: caller.person };
    default:
      return unreachable(caller);
  }
}

/** What a delivery's creation recorded, without what later events added. */
// Each status's own keys taken off by name, so a key the creation gains is carried along.
function createdOf(state: CreatedState): DeliveryCreatedPayload {
  switch (state.status) {
    case "created":
    case "handed_over": {
      const { status: _status, ...created } = state;
      return created;
    }
    case "receipt_acked": {
      const { status: _status, receipt: _receipt, ...created } = state;
      return created;
    }
    case "processing_acked": {
      const { status: _status, outcome: _outcome, ...created } = state;
      return created;
    }
    default:
      return unreachable(state);
  }
}

/** An ack names a generation exactly when its delivery is a position's: a person's has none. */
function checkSessionKind(event: StoredEvent<ReceiptAcked | ProcessingAcked>, recipient: MessageRecipient): void {
  if ((event.payload.generation !== undefined) !== (recipient.kind === "position")) {
    throw new Error(`${event.type} by a session of another kind than its delivery's recipient, ${where(event)}`);
  }
}

function cannotFollow(event: StoredEvent<DeliveryEvent>, state: DeliveryState): Error {
  return new Error(`${event.type} cannot follow a delivery that is ${state.status}, ${where(event)}`);
}

function where(event: StoredEvent): string {
  return `in delivery/${event.stream.id} at stream version ${event.streamVersion}`;
}
