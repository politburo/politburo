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
  type DeliveryRecipient,
  type MessageSender,
  storedDeliveryRecipient,
  storedMessageRecipient,
  storedMessageSender,
  storedPositionId,
} from "../message-party/message-party.ts";
import { storedMessageReference } from "../message-reference/message-reference.ts";
import type { EventBody } from "../model/model.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import type { TopologyName } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import {
  RETURN_REASONS_V1,
  upcastDeliveryCreatedV1,
  upcastDeliveryReturnedV1,
  upcastProcessingAckedV1,
} from "./delivery-upcasters.ts";

// One message to one recipient, in a stream of its own whose id is the
// delivery's id. The send that stores the message opens it, through a policy,
// and the event repeats what the recipient's mailbox shows of the message, so
// the inbox reads delivery streams alone and the delivery never reads the
// message's stream. Handing over and the acks are recorded here as they come,
// and so is a return, which ends a delivery whose position drained.

export type DeliveryCreatedPayload = {
  readonly message: MessageId;
  /** Whose mailbox the delivery is in: a position's or a person's, or one session's in its position's. */
  readonly recipient: DeliveryRecipient;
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
 * recipient, not that anyone has it. Version 2 lets the recipient be one
 * session of a position (#360); version 1, which named a position or a
 * person, reads as version 2 unchanged.
 */
export type DeliveryCreated = NewEvent<"DeliveryCreated", 2, DeliveryCreatedPayload>;

/**
 * How a message was given to its recipient: by a receive, which gives
 * notices, by a fetch, which gives the body, or by report-in, which gives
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
 * Asserted by the control plane: it gave the message, by the route named, to
 * a caller it judged to be the recipient. It claims only that something
 * asked, not that anyone read it. Each giving is one event, so a message
 * given twice is handed over twice.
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

/**
 * How a recipient says it is done with a message: `finished`, `declined` or
 * `blocked`. The route still takes one, and keeps it in the stored command
 * id's scope so the ids of acks stored before #296 stay where they were, but
 * the event no longer records it (23 Dec 2026, #296): it was a claim about the
 * work, which Politburo does not keep. Version 1 of `ProcessingAcked` recorded it.
 */
export type ProcessingOutcome = "finished" | "declined" | "blocked";

// Each outcome keyed by itself, so the compiler refuses an outcome missing or misspelled.
export const PROCESSING_OUTCOMES: { readonly [Outcome in ProcessingOutcome]: Outcome } = {
  finished: "finished",
  declined: "declined",
  blocked: "blocked",
};

export type ProcessingAckedPayload = {
  /** The generation of the position's session that acked, the one whose receipt it follows. Absent when a person acked. */
  readonly generation?: number;
};

/**
 * Asserted by the position or the person that acked: they say they are done
 * with the message, which ends the delivery. It claims only that they said
 * so. It records nothing about the work the message asked for, which is the
 * recipient's to report, in a message of its own where one is wanted
 * (23 Dec 2026, #296). Version 1 also recorded an outcome; it is read
 * through `upcastProcessingAckedV1`, which drops it.
 */
export type ProcessingAcked = NewEvent<"ProcessingAcked", 2, ProcessingAckedPayload>;

/**
 * How the drain of the delivery's position ended: the draining session
 * declared its hand-over, an owner ended the drain by their command, the
 * apply that removed the position's key found no session to wait for, or the
 * drain ran past the limit its apply gave it (#297). It is read from the
 * position, whoever finished the returns, and names nothing of the
 * recipient's work. Version 1 of `DeliveryReturned` gives only the first
 * three; `drain_expired` came with version 2.
 */
export type ReturnReason = "hand_over" | "owner_ended" | "no_session" | "drain_expired";

export type DeliveryReturnedPayload = {
  /** Whose mailbox the return goes to, as the delivery's creation recorded the sender, generation included. */
  readonly sender: MessageSender;
  /** The position whose drain ended. Only a position drains, so only a position's delivery is returned. */
  readonly recipient: { readonly kind: "position"; readonly position: PositionId };
  readonly message: MessageId;
  readonly kind: MessageKind;
  readonly reason: ReturnReason;
};

/**
 * Asserted by the control plane, whatever ended the drain: returning is its
 * own decision about its own records. It took the delivery out of its
 * recipient's open mail and put a return in its sender's mailbox. Only
 * uncollected mail is returned: a delivery no session of the position acked
 * receipt of. It claims only that nobody said they had the message: not that
 * the sender saw the return, and not that no session fetched the message
 * without saying so. A return ends the delivery: no event follows it.
 *
 * Version 2 (25 Dec 2026, #297) widens the reason with `drain_expired` and
 * changes nothing else; version 1 reads as version 2 through
 * `upcastDeliveryReturnedV1`. It is released (25 Dec 2026, deployed with
 * CLI 0.12.0), so what #332 needs of this event is a version 3.
 */
export type DeliveryReturned = NewEvent<"DeliveryReturned", 2, DeliveryReturnedPayload>;
export type DeliveryEvent = DeliveryCreated | DeliveryHandedOver | ReceiptAcked | ProcessingAcked | DeliveryReturned;

// Each reason keyed by itself, so the compiler refuses a reason missing or misspelled.
/** Every reason a return can give, which the compiler holds to `ReturnReason`. */
export const RETURN_REASONS: { readonly [Reason in ReturnReason]: Reason } = {
  hand_over: "hand_over",
  owner_ended: "owner_ended",
  no_session: "no_session",
  drain_expired: "drain_expired",
};

// Each route keyed by itself, so the compiler refuses a route missing or misspelled.
const HANDOVER_ROUTES: { readonly [Route in HandoverRoute]: Route } = {
  receive: "receive",
  fetch: "fetch",
  report_in: "report_in",
};

const storedMessageId: z.ZodType<MessageId, string> = z.string().transform((input, context) => {
  const made = messageId(input);
  if (made.ok) return made.value;
  context.issues.push({ code: "custom", input, message: made.error.code });
  return z.NEVER;
});

const createdFields = {
  message: storedMessageId,
  sender: storedMessageSender,
  kind: storedMessageKind,
  stamp: storedAuthorityStamp,
  bodyBytes: z.int().min(0).max(MESSAGE_BODY_MAX_BYTES),
  reference: storedMessageReference.exactOptional(),
};

const deliveryEvents = z.discriminatedUnion("type", [
  z.discriminatedUnion("v", [
    z
      .strictObject({
        type: z.literal("DeliveryCreated"),
        v: z.literal(1),
        payload: z.strictObject({ ...createdFields, recipient: storedMessageRecipient }),
      })
      .transform((body) => ({ type: body.type, v: 2 as const, payload: upcastDeliveryCreatedV1(body.payload) })),
    z.strictObject({
      type: z.literal("DeliveryCreated"),
      v: z.literal(2),
      payload: z.strictObject({ ...createdFields, recipient: storedDeliveryRecipient }),
    }),
  ]),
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
  z.discriminatedUnion("v", [
    z
      .strictObject({
        type: z.literal("ProcessingAcked"),
        v: z.literal(1),
        payload: z.strictObject({
          outcome: z.enum(PROCESSING_OUTCOMES),
          generation: z.int().min(1).exactOptional(),
        }),
      })
      .transform((body) => ({ type: body.type, v: 2 as const, payload: upcastProcessingAckedV1(body.payload) })),
    z.strictObject({
      type: z.literal("ProcessingAcked"),
      v: z.literal(2),
      payload: z.strictObject({ generation: z.int().min(1).exactOptional() }),
    }),
  ]),
  z.discriminatedUnion("v", [
    z
      .strictObject({
        type: z.literal("DeliveryReturned"),
        v: z.literal(1),
        payload: z.strictObject({
          sender: storedMessageSender,
          recipient: z.strictObject({ kind: z.literal("position"), position: storedPositionId }),
          message: storedMessageId,
          kind: storedMessageKind,
          reason: z.enum(RETURN_REASONS_V1),
        }),
      })
      .transform((body) => ({ type: body.type, v: 2 as const, payload: upcastDeliveryReturnedV1(body.payload) })),
    z.strictObject({
      type: z.literal("DeliveryReturned"),
      v: z.literal(2),
      payload: z.strictObject({
        sender: storedMessageSender,
        recipient: z.strictObject({ kind: z.literal("position"), position: storedPositionId }),
        message: storedMessageId,
        kind: storedMessageKind,
        reason: z.enum(RETURN_REASONS),
      }),
    }),
  ]),
]);

/**
 * Each status carries only what exists in it: a delivery not created has no
 * message, and only a receipt acked one has a receipt. A delivery is handed over from its first handover on, receipt
 * acked from its first receipt and processing acked from its processing
 * ack, which ends it; a handover after an ack leaves it as it is. The
 * receipt is the latest: a later session's replaces an earlier one's. A
 * return ends a delivery no session acked receipt of.
 */
export type DeliveryState =
  | { readonly status: "absent" }
  | ({ readonly status: "created" } & DeliveryCreatedPayload)
  | ({ readonly status: "handed_over" } & DeliveryCreatedPayload)
  | ({ readonly status: "receipt_acked"; readonly receipt: ReceiptAckedPayload } & DeliveryCreatedPayload)
  | ({ readonly status: "processing_acked" } & DeliveryCreatedPayload)
  | ({
      readonly status: "returned";
      readonly reason: ReturnReason;
    } & DeliveryCreatedPayload);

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

/** `caller` says they are done with the delivery's message, in `topology`. */
export type AckProcessing = AckReceipt;

/**
 * Return the delivery `delivery`, in the mailbox of `position`, whose drain
 * ended, giving `reason`, read from how it ended. Issued once the drain has
 * ended by the operation that returns the position's uncollected mail, never
 * by a caller.
 */
export type ReturnDelivery = Command & {
  readonly delivery: DeliveryId;
  readonly position: PositionId;
  readonly reason: ReturnReason;
};

/**
 * The delivery was returned already: a second finish of the same drain's
 * returns, run while the first was still running, met it between its read
 * and its command.
 */
export type ReturnError = { readonly code: "delivery_already_returned" };

/** Create the delivery `delivery` of a message stored. Issued by the message's policy, never by a caller. */
export type CreateDelivery = Command & { readonly delivery: DeliveryId } & DeliveryCreatedPayload;

type Decision<E extends DeliveryError | ReceiptAckError | ProcessingAckError | ReturnError> = Result<
  readonly DeliveryEvent[],
  E
>;

/** The type and payload of an event a decision of this model decides, each type with its own payload. */
type RecipientEventBody =
  | Pick<DeliveryHandedOver, "type" | "v" | "payload">
  | Pick<ReceiptAcked, "type" | "v" | "payload">
  | Pick<ProcessingAcked, "type" | "v" | "payload">
  | Pick<DeliveryReturned, "type" | "v" | "payload">;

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
      case "returned":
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
    const readBack = Delivery.events.safeParse({ type: "DeliveryCreated", v: 2, payload });
    if (!readBack.success) {
      throw new Error(`CreateDelivery decided an event its own schema refuses:\n${z.prettifyError(readBack.error)}`);
    }
    return ok([
      {
        type: "DeliveryCreated",
        v: 2,
        stream: Delivery.stream(command.delivery),
        assertedBy: { kind: "control_plane" },
        occurredAt: context.now,
        commandId: command.commandId,
        payload,
      },
    ]);
  }

  /**
   * Record that the message is given to `caller`, when the caller may ask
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
        body: { type: "DeliveryHandedOver", v: 1, payload },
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
      this.#decided({ body: { type: "ReceiptAcked", v: 1, payload }, command, context, by: asserter(command.caller) }),
    ]);
  }

  /**
   * Record that `caller` is done with the delivery's message, when the
   * delivery's current receipt is from the caller's own session, or for a
   * person's delivery from the person. It ends the delivery: every ack after
   * it is refused. The caller is judged and the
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
    const payload: ProcessingAckedPayload = sessionOf(command.caller);
    return ok([
      this.#decided({
        body: { type: "ProcessingAcked", v: 2, payload },
        command,
        context,
        by: asserter(command.caller),
      }),
    ]);
  }

  /**
   * Return the delivery to its sender, when no session of its position acked
   * receipt of it: created, or handed over by any route. A delivery returned
   * already is refused, so the returns of one drain can be finished twice
   * at once. The operation names only what its read of the inbox found
   * uncollected in the position's mailbox, after the drain ended, and no
   * session of a retired position is let ack, so a delivery that is absent,
   * in another mailbox or collected is a bug, which throws.
   */
  returnToSender(command: ReturnDelivery, context: CallContext): Decision<ReturnError> {
    const { state } = this;
    switch (state.status) {
      case "absent":
        throw new Error(`Delivery ${command.delivery} is returned, but was never created`);
      case "created":
      case "handed_over":
        break;
      case "receipt_acked":
      case "processing_acked":
        throw new Error(`Delivery ${command.delivery} is returned, but a session acked receipt of it`);
      case "returned":
        return err({ code: "delivery_already_returned" });
      default:
        return unreachable(state);
    }
    if (state.recipient.kind !== "position" || state.recipient.position !== command.position) {
      throw new Error(
        `Delivery ${command.delivery} is returned from another mailbox than position ${command.position}'s`,
      );
    }
    const payload: DeliveryReturnedPayload = {
      sender: state.sender,
      recipient: { kind: "position", position: state.recipient.position },
      message: state.message,
      kind: state.kind,
      reason: command.reason,
    };
    return ok([
      this.#decided({
        body: { type: "DeliveryReturned", v: 2, payload },
        command,
        context,
        by: { kind: "control_plane" },
      }),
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
  ): Result<Exclude<CreatedState, { readonly status: "returned" }>, HandOverError> {
    const judged = judgeCaller({ caller: command.caller, topology: command.topology, reading });
    if (!judged.ok) return judged;
    const { state } = this;
    if (state.status === "absent" || !isRecipient(command.caller, state.recipient)) {
      return err({ code: "delivery_unknown" });
    }
    // Only a retired position's mail is returned, and the caller was judged
    // first: a session of a retired position is refused, and a person's mail
    // is never returned.
    if (state.status === "returned")
      throw new Error(`Delivery of ${state.message} was returned, but its recipient was let call`);
    return ok(state);
  }

  /**
   * One event of a decision, read back as a load will read it, so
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
    const { type, v, payload } = body;
    const readBack = Delivery.events.safeParse({ type, v, payload });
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
        if (state.status === "returned") throw cannotFollow(event, state);
        // A later handover, and one after a receipt, leave the delivery as it is.
        return state.status === "created" ? new Delivery({ status: "handed_over", ...createdOf(state) }) : this;
      }
      case "ReceiptAcked": {
        const state = this.#created(event);
        checkSessionKind(event, state.recipient);
        switch (state.status) {
          case "created":
          case "processing_acked":
          case "returned":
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
        return new Delivery({ status: "processing_acked", ...createdOf(state) });
      }
      case "DeliveryReturned": {
        const state = this.#created(event);
        switch (state.status) {
          case "created":
          case "handed_over":
            break;
          // Mail a session said it had is collected: only uncollected mail goes back.
          case "receipt_acked":
          case "processing_acked":
          case "returned":
            throw cannotFollow(event, state);
          default:
            return unreachable(state);
        }
        const { payload } = event;
        if (state.recipient.kind !== "position") {
          const mailbox = state.recipient.kind === "person" ? "a person's mailbox" : "one session's mailbox";
          throw new Error(`DeliveryReturned of a delivery in ${mailbox}, ${where(event)}`);
        }
        if (
          !senderAsRecorded(payload.sender, state.sender) ||
          payload.recipient.position !== state.recipient.position ||
          payload.message !== state.message ||
          payload.kind !== state.kind
        ) {
          throw new Error(`DeliveryReturned names another message than the delivery's creation, ${where(event)}`);
        }
        return new Delivery({ status: "returned", ...createdOf(state), reason: payload.reason });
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
      const { status: _status, ...created } = state;
      return created;
    }
    case "returned": {
      const { status: _status, reason: _reason, ...created } = state;
      return created;
    }
    default:
      return unreachable(state);
  }
}

/** Whether a return names its delivery's sender exactly as the creation recorded it, generation included. */
function senderAsRecorded(named: MessageSender, recorded: MessageSender): boolean {
  switch (named.kind) {
    case "position":
      return (
        recorded.kind === "position" && named.position === recorded.position && named.generation === recorded.generation
      );
    case "person":
      return recorded.kind === "person" && named.person === recorded.person;
    default:
      return unreachable(named);
  }
}

/**
 * An ack names a generation exactly when its delivery is a position's or one
 * session's: a person's has none. A session's delivery is acked by that
 * session alone, since no other is its recipient (#360).
 */
function checkSessionKind(event: StoredEvent<ReceiptAcked | ProcessingAcked>, recipient: DeliveryRecipient): void {
  const { generation } = event.payload;
  switch (recipient.kind) {
    case "position":
      if (generation !== undefined) return;
      break;
    case "session":
      if (generation === recipient.generation) return;
      if (generation !== undefined) {
        throw new Error(`${event.type} by another session than its delivery's recipient, ${where(event)}`);
      }
      break;
    case "person":
      if (generation === undefined) return;
      break;
    default:
      unreachable(recipient);
  }
  throw new Error(`${event.type} by a session of another kind than its delivery's recipient, ${where(event)}`);
}

function cannotFollow(event: StoredEvent<DeliveryEvent>, state: DeliveryState): Error {
  return new Error(`${event.type} cannot follow a delivery that is ${state.status}, ${where(event)}`);
}

function where(event: StoredEvent): string {
  return `in delivery/${event.stream.id} at stream version ${event.streamVersion}`;
}
