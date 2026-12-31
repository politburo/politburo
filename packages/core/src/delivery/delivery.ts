import { z } from "zod";
import { type AuthorityStamp, storedAuthorityStamp, storedOwnerStamp } from "../authority/authority.ts";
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
  storedDeliveryRecipientV2,
  storedMessageRecipient,
  storedMessageSender,
  storedPositionId,
} from "../message-party/message-party.ts";
import { storedMessageReference } from "../message-reference/message-reference.ts";
import type { EventBody } from "../model/model.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import { type Instant, storedInstant } from "../time/time.ts";
import type { TopologyName } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import {
  type DeliveryCreatedV2,
  type DeliveryCreatedV3,
  type DeliveryHandedOverV1,
  type DeliveryHandedOverV1Payload,
  type DeliveryReturnedV3,
  RETURN_REASONS_V1,
  upcastDeliveryCreatedV1,
  upcastDeliveryCreatedV2,
  upcastDeliveryCreatedV3,
  upcastDeliveryHandedOverV1,
  upcastDeliveryReturnedV1,
  upcastDeliveryReturnedV2,
  upcastDeliveryReturnedV3,
  upcastProcessingAckedV1,
} from "./delivery-upcasters.ts";

// One message to one recipient, in a stream of its own whose id is the
// delivery's id. The send that stores the message opens it, through a policy,
// and the event repeats what the recipient's mailbox shows of the message, so
// the inbox reads delivery streams alone and the delivery never reads the
// message's stream. Handing over and the acks are recorded here as they come,
// and so is a return, which ends a delivery whose position retired, or one
// sent to a session that a later session replaced.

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
  /** The last instant to ack receipt, if recorded. */
  readonly collectBy?: Instant;
};

type DeliveryCreatedV4 = NewEvent<"DeliveryCreated", 4, DeliveryCreatedPayload>;

/**
 * Asserted by the control plane: creating a delivery is its own decision
 * about its own records. It claims only that the message is stored for the
 * recipient, not that anyone has it. Version 2 lets the recipient be one
 * session of a position (#360); version 1, which named a position or a
 * person, reads as version 2 unchanged. Version 3 also admits admins.
 * Version 4 permits a collection limit for a position or named session.
 */
export type DeliveryCreated = DeliveryCreatedV2 | DeliveryCreatedV3 | DeliveryCreatedV4;

/** The operation that handed mail to its recipient. */
export type HandoverRoute = DeliveryHandedOverV1Payload["route"] | "reply" | "choose" | "mark_received";

export type DeliveryHandedOverPayload = {
  readonly route: HandoverRoute;
  /** The generation of the position's session that asked. Absent when a person asked. */
  readonly generation?: number;
};

/**
 * Asserted by the control plane: it gave the message, by the route named, to
 * a caller it judged to be the recipient. It claims only that something
 * asked, not that anyone read it. Since #417 an event is recorded only for a
 * giving that adds a fact (the first to each session, a generation of the
 * position or a person, while the delivery is open), so the events do not
 * count how often a message was given; a log from before records one for every giving.
 */
export type DeliveryHandedOverV2 = NewEvent<"DeliveryHandedOver", 2, DeliveryHandedOverPayload>;
export type DeliveryHandedOver = DeliveryHandedOverV1 | DeliveryHandedOverV2;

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
 * declared its hand-over, an owner or admin ended the drain, the
 * apply that removed the position's key found no session to wait for, or the
 * drain ran past the limit its apply gave it (#297). It is read from the
 * position, whoever finished the returns, and names nothing of the
 * recipient's work. Version 1 of `DeliveryReturned` gives only the first
 * three; `drain_expired` came with version 2.
 */
export type ReturnReason = "hand_over" | "owner_ended" | "no_session" | "drain_expired";

/**
 * How the session a delivery was for ended (#360): a later session bound its
 * position, or it held the position to the end of its drain, which ended by
 * one of the drain's own reasons. A position retired with no session bound
 * had no session to send to, so `no_session` is not among them.
 */
export type SessionReturnReason = "session_replaced" | Exclude<ReturnReason, "no_session">;

/** The reasons a return can give, including those read only at version 4. */
export type GivenReturnReason = ReturnReason | SessionReturnReason | "replaced" | "collection_expired";

type SessionEnd = Exclude<SessionReturnReason, "session_replaced"> | "replaced";
type Taken<Reason extends string> =
  | { readonly reason: Reason; readonly taken: boolean }
  | { readonly reason: "collection_expired"; readonly taken: false };

/** A group's position names its last session even when the send named only the position. */
export type ReturnedRecipient =
  | { readonly kind: "position"; readonly position: PositionId; readonly reason: ReturnReason | "collection_expired" }
  | ({ readonly kind: "session"; readonly position: PositionId; readonly generation: number } & Taken<
      SessionEnd | "session_replaced"
    >)
  | ({
      readonly kind: "group_position";
      readonly position: PositionId;
      readonly generation: number;
    } & Taken<SessionEnd>);

export type DeliveryReturnedPayload = {
  /** Whose mailbox the return goes to, as the delivery's creation recorded the sender, generation included. */
  readonly sender: MessageSender;
  /** The recipient the creation named, and how it ended. A person's mail is never returned. */
  readonly recipient: ReturnedRecipient;
  readonly message: MessageId;
  readonly kind: MessageKind;
};

/**
 * Asserted by the control plane, whatever ended the recipient: returning is
 * its own decision about its own records. It took the delivery out of its
 * recipient's open mail and put a return in its sender's mailbox. A
 * numbered position's mail goes back when its drain ends, if no session of it acked
 * receipt; a session's mail goes back when that session ends, if it is not
 * done with the message, and says whether the session had acked receipt. It
 * claims only what sessions said: not that the sender saw the return, and
 * not that no session fetched the message without saying so. A return ends
 * the delivery: no event follows it.
 *
 * Version 4 (#582) reads returns of a group's position, including mail
 * taken but not done, and collection expiry before receipt (#297). Version
 * 3 upcasts without changing the payload. All new returns use version 4.
 * Version 3 (26 Dec 2026, #360 part 4) lets the recipient be one session,
 * and moves the reason into the recipient, since each kind has reasons of
 * its own. Version 2 (25 Dec 2026, #297) widened the reason with
 * `drain_expired`. Each released version upcasts to the next.
 */
type DeliveryReturnedV4 = NewEvent<"DeliveryReturned", 4, DeliveryReturnedPayload>;
export type DeliveryReturned = DeliveryReturnedV3 | DeliveryReturnedV4;
export type DeliveryEvent = DeliveryCreated | DeliveryHandedOver | ReceiptAcked | ProcessingAcked | DeliveryReturned;

// Each reason keyed by itself, so the compiler refuses a reason missing or misspelled.
/** Every reason a return of a position's mail can give, which the compiler holds to `ReturnReason`. */
export const RETURN_REASONS: { readonly [Reason in ReturnReason]: Reason } = {
  hand_over: "hand_over",
  owner_ended: "owner_ended",
  no_session: "no_session",
  drain_expired: "drain_expired",
};

/** Every reason a return of one session's mail can give, which the compiler holds to `SessionReturnReason`. */
export const SESSION_RETURN_REASONS: { readonly [Reason in SessionReturnReason]: Reason } = {
  session_replaced: "session_replaced",
  hand_over: "hand_over",
  owner_ended: "owner_ended",
  drain_expired: "drain_expired",
};

/** Every reason any return can give, which the compiler holds to `GivenReturnReason`. */
export const GIVEN_RETURN_REASONS: { readonly [Reason in GivenReturnReason]: Reason } = {
  ...RETURN_REASONS,
  session_replaced: "session_replaced",
  replaced: "replaced",
  collection_expired: "collection_expired",
};

// Each route keyed by itself, so the compiler refuses a route missing or misspelled.
const HANDOVER_ROUTES_V1: { readonly [Route in DeliveryHandedOverV1Payload["route"]]: Route } = {
  receive: "receive",
  fetch: "fetch",
  report_in: "report_in",
};

const HANDOVER_ROUTES: { readonly [Route in HandoverRoute]: Route } = {
  ...HANDOVER_ROUTES_V1,
  reply: "reply",
  choose: "choose",
  mark_received: "mark_received",
};

const deliveryHandedOverV1 = z.strictObject({
  type: z.literal("DeliveryHandedOver"),
  v: z.literal(1),
  payload: z.strictObject({
    route: z.enum(HANDOVER_ROUTES_V1),
    generation: z.int().min(1).exactOptional(),
  }),
});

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
  stamp: storedOwnerStamp,
  bodyBytes: z.int().min(0).max(MESSAGE_BODY_MAX_BYTES),
  reference: storedMessageReference.exactOptional(),
};

const deliveryV2 = z.strictObject({
  type: z.literal("DeliveryCreated"),
  v: z.literal(2),
  payload: z.strictObject({ ...createdFields, recipient: storedDeliveryRecipientV2 }),
});

const createdV3 = z.strictObject({ ...createdFields, stamp: storedAuthorityStamp, recipient: storedDeliveryRecipient });
const deliveryV3 = z.strictObject({
  type: z.literal("DeliveryCreated"),
  v: z.literal(3),
  payload: createdV3,
});

const createdV4 = createdV3
  .extend({ collectBy: storedInstant.exactOptional() })
  .refine(
    ({ recipient, collectBy }) =>
      collectBy === undefined || recipient.kind === "position" || recipient.kind === "session",
    { path: ["collectBy"], message: "Only a position or named session may have a collection limit" },
  );

const returnV3 = z.strictObject({
  type: z.literal("DeliveryReturned"),
  v: z.literal(3),
  payload: z.strictObject({
    sender: storedMessageSender,
    recipient: z.discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("position"),
        position: storedPositionId,
        reason: z.enum(RETURN_REASONS),
      }),
      z.strictObject({
        kind: z.literal("session"),
        position: storedPositionId,
        generation: z.int().min(1),
        reason: z.enum(SESSION_RETURN_REASONS),
        taken: z.boolean(),
      }),
    ]),
    message: storedMessageId,
    kind: storedMessageKind,
  }),
});

const groupReasons: { readonly [Reason in SessionEnd]: Reason } = {
  hand_over: "hand_over",
  owner_ended: "owner_ended",
  drain_expired: "drain_expired",
  replaced: "replaced",
};

// Expiry returns only mail whose receipt was never acked.
function withSession<Kind extends "session" | "group_position", Reason extends string>(
  kind: Kind,
  reasons: Record<Reason, Reason>,
) {
  const fields = { kind: z.literal(kind), position: storedPositionId, generation: z.int().min(1) };
  return z.discriminatedUnion("reason", [
    z.strictObject({ ...fields, reason: z.enum(reasons), taken: z.boolean() }),
    z.strictObject({ ...fields, reason: z.literal("collection_expired"), taken: z.literal(false) }),
  ]);
}

const deliveryEvents = z.discriminatedUnion("type", [
  z.discriminatedUnion("v", [
    z
      .strictObject({
        type: z.literal("DeliveryCreated"),
        v: z.literal(1),
        payload: z.strictObject({ ...createdFields, recipient: storedMessageRecipient }),
      })
      .transform((body) => ({
        type: body.type,
        v: 4 as const,
        payload: upcastDeliveryCreatedV3(upcastDeliveryCreatedV2(upcastDeliveryCreatedV1(body.payload))),
      })),
    deliveryV2.transform((body) => ({
      type: body.type,
      v: 4 as const,
      payload: upcastDeliveryCreatedV3(upcastDeliveryCreatedV2(body.payload)),
    })),
    deliveryV3.transform((body) => ({
      type: body.type,
      v: 4 as const,
      payload: upcastDeliveryCreatedV3(body.payload),
    })),
    z.strictObject({ type: z.literal("DeliveryCreated"), v: z.literal(4), payload: createdV4 }),
  ]),
  z.discriminatedUnion("v", [
    deliveryHandedOverV1.transform((body) => ({
      type: body.type,
      v: 2 as const,
      payload: upcastDeliveryHandedOverV1(body.payload),
    })),
    z.strictObject({
      type: z.literal("DeliveryHandedOver"),
      v: z.literal(2),
      payload: z.strictObject({
        route: z.enum(HANDOVER_ROUTES),
        generation: z.int().min(1).exactOptional(),
      }),
    }),
  ]),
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
      .transform((body) => ({
        type: body.type,
        v: 4 as const,
        payload: upcastDeliveryReturnedV3(upcastDeliveryReturnedV2(upcastDeliveryReturnedV1(body.payload))),
      })),
    z
      .strictObject({
        type: z.literal("DeliveryReturned"),
        v: z.literal(2),
        payload: z.strictObject({
          sender: storedMessageSender,
          recipient: z.strictObject({ kind: z.literal("position"), position: storedPositionId }),
          message: storedMessageId,
          kind: storedMessageKind,
          reason: z.enum(RETURN_REASONS),
        }),
      })
      .transform((body) => ({
        type: body.type,
        v: 4 as const,
        payload: upcastDeliveryReturnedV3(upcastDeliveryReturnedV2(body.payload)),
      })),
    returnV3.transform((body) => ({
      type: body.type,
      v: 4 as const,
      payload: upcastDeliveryReturnedV3(body.payload),
    })),
    z.strictObject({
      type: z.literal("DeliveryReturned"),
      v: z.literal(4),
      payload: z.strictObject({
        sender: storedMessageSender,
        recipient: z.discriminatedUnion("kind", [
          z.strictObject({
            kind: z.literal("position"),
            position: storedPositionId,
            reason: z.enum({ ...RETURN_REASONS, collection_expired: "collection_expired" } as const),
          }),
          withSession("session", { ...groupReasons, session_replaced: "session_replaced" }),
          withSession("group_position", groupReasons),
        ]),
        message: storedMessageId,
        kind: storedMessageKind,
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
 * return ends a position's delivery no session acked receipt of, or one
 * session's delivery that session is not done with.
 */
export type DeliveryState =
  | { readonly status: "absent" }
  | ({ readonly status: "created" } & DeliveryCreatedPayload)
  | ({ readonly status: "handed_over"; readonly handedOverTo: HandedOverTo } & DeliveryCreatedPayload)
  | ({
      readonly status: "receipt_acked";
      readonly receipt: ReceiptAckedPayload;
      readonly handedOverTo: HandedOverTo;
    } & DeliveryCreatedPayload)
  | ({ readonly status: "processing_acked" } & DeliveryCreatedPayload)
  | ({
      readonly status: "returned";
      /** The recipient as the return named it, with its reason and, for one session's mail, whether that session had taken it. */
      readonly returned: ReturnedRecipient;
    } & DeliveryCreatedPayload);

/**
 * The latest session the delivery was handed over to: the generation of the
 * position's session, or none for a person, who has one session. Only the
 * current session may ask for mail, so a session past the latest is one the
 * delivery was never given to, and one at it was (#417).
 */
export type HandedOverTo = { readonly generation?: number };

/** Once returned for expiry the refusal holds even if the clock moves back. */
export function collectionExpired(state: DeliveryState, now: Instant): boolean {
  if (state.status === "returned") return state.returned.reason === "collection_expired";
  return (
    (state.status === "created" || state.status === "handed_over") &&
    state.collectBy !== undefined &&
    now > state.collectBy
  );
}

/** The delivery's stream is already open. Only a policy creates deliveries, with new ids, so this is a bug where it is seen. */
export type DeliveryError = { readonly code: "delivery_already_created" };

export type HandOverError =
  | CallerError
  /**
   * No such delivery, or one in another mailbox than the caller's, alike, so
   * a caller learns nothing of deliveries that are not theirs.
   */
  | { readonly code: "delivery_unknown" }
  | { readonly code: "delivery_collection_expired" };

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
 * Return the delivery `delivery`, in the mailbox of `position`, whose
 * recipient ended, giving `reason`, read from how it ended: a position's
 * from its drain's end, one session's from that session's end. Issued by the
 * operation that returns the mail that goes back, never by a caller.
 */
export type ReturnDelivery = Command & {
  readonly delivery: DeliveryId;
  readonly position: PositionId;
  readonly reason: GivenReturnReason;
  /** Only a group position returns its own mail with the last generation. */
  readonly groupGeneration?: number;
};

/**
 * The delivery was returned already: a second run of the same returns, a
 * drain's end, an apply's or a later binding's, started while the first was
 * still running, met it between its read and its command.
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
  | Pick<DeliveryHandedOverV2, "type" | "v" | "payload">
  | Pick<ReceiptAcked, "type" | "v" | "payload">
  | Pick<ProcessingAcked, "type" | "v" | "payload">
  | Pick<DeliveryReturnedV4, "type" | "v" | "payload">;

/** A delivery's state once it is created. */
type CreatedState = Exclude<DeliveryState, { readonly status: "absent" }>;

/**
 * The body parser cannot see the envelope. The fold and inbox both check
 * against the creation itself, even if the store recorded it later.
 */
export function checkCollectionTime(event: NewEvent & EventBody<DeliveryCreated>): void {
  if (event.v === 4 && event.payload.collectBy !== undefined && event.payload.collectBy < event.occurredAt) {
    throw new Error(`DeliveryCreated collectBy precedes creation in delivery/${event.stream.id}`);
  }
}

export class Delivery {
  static readonly streamKind: string = "delivery";
  static readonly events: z.ZodType<
    EventBody<Exclude<DeliveryEvent, DeliveryCreatedV2 | DeliveryCreatedV3 | DeliveryHandedOverV1 | DeliveryReturnedV3>>
  > = deliveryEvents;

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
      ...(command.collectBy === undefined ? {} : { collectBy: command.collectBy }),
      ...(command.reference === undefined ? {} : { reference: command.reference }),
    };
    // Read back as a load will read it, so an event the model could not load
    // is never appended: that would make every later load of the stream throw.
    const readBack = createdV4.safeParse(payload);
    if (!readBack.success) {
      throw new Error(`CreateDelivery decided an event its own schema refuses:\n${z.prettifyError(readBack.error)}`);
    }
    const creation: DeliveryCreatedV4 = {
      type: "DeliveryCreated",
      v: 4,
      payload: readBack.data,
      stream: Delivery.stream(command.delivery),
      assertedBy: { kind: "control_plane" },
      occurredAt: context.now,
      commandId: command.commandId,
    };
    checkCollectionTime(creation);
    return ok([creation]);
  }

  /**
   * Record that the message is given to `caller`, when the caller may ask
   * for mail in the topology named and the delivery is in their mailbox. The
   * caller is judged first, from `reading`, the stream `callerStream`
   * names: a position whose session is not the current one is refused before
   * anything of the delivery is looked at. A delivery never created and one
   * in another mailbox are refused alike. A handover that adds no fact, as
   * {@link handOverAddsFact} says, records nothing.
   */
  handOver(command: HandOverDelivery, reading: CallerReading, context: CallContext): Decision<HandOverError> {
    const adds = this.handOverAddsFact(command, reading, context.now);
    if (!adds.ok) return adds;
    if (!adds.value) return ok([]);
    const payload: DeliveryHandedOverPayload = { route: command.route, ...sessionOf(command.caller) };
    return ok([
      this.#decided({
        body: { type: "DeliveryHandedOver", v: 2, payload },
        command,
        context,
        by: { kind: "control_plane" },
      }),
    ]);
  }

  /**
   * Whether handing the delivery over to `caller` now records a fact, once
   * the caller is judged and the delivery found in their mailbox as for a
   * handover, which is refused alike (26 Dec 2026, #417). It does for a
   * delivery never handed over, and for an open one, receipt acked or not, the
   * caller's session was not given before: a position's later session. It
   * does not for a session given it already, nor for one processing acked,
   * since a handover then leaves the delivery's state as it is and tells no
   * one anything. A receive, a report-in and a fetch ask it before they hand
   * over, so a look back through old mail writes nothing.
   */
  handOverAddsFact(
    command: { readonly topology: TopologyName; readonly caller: MailboxCaller },
    reading: CallerReading,
    now: Instant,
  ): Result<boolean, HandOverError> {
    const mine = this.#recipients(command, reading, now);
    if (!mine.ok) return mine;
    const state = mine.value;
    switch (state.status) {
      case "created":
        return ok(true);
      case "handed_over":
      case "receipt_acked":
        return ok(laterGeneration(state.handedOverTo, sessionOf(command.caller)));
      case "processing_acked":
        return ok(false);
      default:
        return unreachable(state);
    }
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
    const mine = this.#recipients(command, reading, context.now);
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

  /** Decide both facts before a reply commits. Fold a new handover exactly as a load will. */
  receiveForReply(command: HandOverDelivery, reading: CallerReading, context: CallContext): Decision<HandOverError> {
    const handed = this.handOver(command, reading, context);
    if (!handed.ok) return handed;
    const [event] = handed.value;
    let next: Delivery = this;
    if (event !== undefined) {
      if (event.type !== "DeliveryHandedOver" || this.state.status === "absent" || this.state.status === "returned")
        throw new Error("A handover must name an open delivery");
      next = this.#afterHandover(this.state, event.payload);
    }
    const receipt = next.ackReceipt(command, reading, context);
    if (receipt.ok) return ok([...handed.value, ...receipt.value]);
    if (
      receipt.error.code === "delivery_receipt_already_acked" ||
      receipt.error.code === "delivery_processing_already_acked"
    )
      return ok([]);
    if (receipt.error.code === "delivery_not_handed_over")
      throw new Error("Reply handover did not reach the recipient");
    return err(receipt.error);
  }

  /**
   * Record that `caller` is done with the delivery's message, when the
   * delivery's current receipt is from the caller's own session, or for a
   * person's delivery from the person. It ends the delivery: every ack after
   * it is refused. The caller is judged and the
   * delivery found in their mailbox as for a handover.
   */
  ackProcessing(command: AckProcessing, reading: CallerReading, context: CallContext): Decision<ProcessingAckError> {
    const mine = this.#recipients(command, reading, context.now);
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
   * Return the delivery to its sender, as the inbox's one rule says what goes
   * back: a position's mail when no session of it acked receipt, created or
   * handed over by any route; one session's mail when that session is not
   * done with it, saying whether it acked receipt (`taken`). A delivery
   * returned already is refused, so two runs can reach one delivery. The
   * operation names only what its read of the inbox found going back, once
   * its recipient ended, and no session that ended is let ack, so a delivery
   * that is absent, in another mailbox, collected or done is a bug, which
   * throws, and so is a reason the recipient's kind cannot give.
   */
  returnToSender(command: ReturnDelivery, context: CallContext): Decision<ReturnError> {
    const { state } = this;
    switch (state.status) {
      case "absent":
        throw new Error(`Delivery ${command.delivery} is returned, but was never created`);
      case "created":
      case "handed_over":
      case "receipt_acked":
        break;
      case "processing_acked":
        throw new Error(`Delivery ${command.delivery} is returned, but a session acked receipt of it`);
      case "returned":
        return err({ code: "delivery_already_returned" });
      default:
        return unreachable(state);
    }
    const { recipient } = state;
    if (recipient.kind === "person" || recipient.position !== command.position) {
      throw new Error(
        `Delivery ${command.delivery} is returned from another mailbox than position ${command.position}'s`,
      );
    }
    if (command.reason === "collection_expired" && !collectionExpired(state, context.now))
      throw new Error("Only an overdue delivery without a receipt can expire");
    const returned = returnedRecipient({
      delivery: command.delivery,
      state: { ...state, recipient },
      reason: command.reason,
      ...(command.groupGeneration === undefined ? {} : { groupGeneration: command.groupGeneration }),
    });
    const payload: DeliveryReturnedPayload = {
      sender: state.sender,
      recipient: returned,
      message: state.message,
      kind: state.kind,
    };
    return ok([
      this.#decided({
        body: { type: "DeliveryReturned", v: 4, payload },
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
    now: Instant,
  ): Result<Exclude<CreatedState, { readonly status: "returned" }>, HandOverError> {
    const judged = judgeCaller({ caller: command.caller, topology: command.topology, reading });
    if (!judged.ok) return judged;
    const { state } = this;
    if (state.status === "absent" || !isRecipient(command.caller, state.recipient)) {
      return err({ code: "delivery_unknown" });
    }
    if (collectionExpired(state, now)) return err({ code: "delivery_collection_expired" });
    // Apart from expiry, only a retired position's mail, and mail to a session a later binding
    // replaced, is returned, and the caller was judged first: a session of a
    // retired position and a replaced session are refused, a later session is
    // not the recipient of an earlier one's mail, and a person's mail is never
    // returned.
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

  #afterHandover(
    state: Exclude<CreatedState, { readonly status: "returned" }>,
    payload: DeliveryHandedOverPayload,
  ): Delivery {
    // A later handover, and one after a receipt, leave the delivery's
    // status as it is, and move the session it was handed over to on.
    // Only the latest counts, and a log never holds an earlier one after
    // it, since a replaced session is refused; the fold keeps the later of
    // the two all the same, as it never refuses an event.
    const handedOverTo = latestHandedOverTo(state, payload);
    switch (state.status) {
      case "created":
      case "handed_over":
        return new Delivery({ status: "handed_over", ...createdOf(state), handedOverTo });
      case "receipt_acked":
        return new Delivery({ ...state, handedOverTo });
      case "processing_acked":
        return this;
      default:
        return unreachable(state);
    }
  }

  // Never refuses an event: the decisions above already did. An event that
  // cannot follow the state is a bug or corruption, so it throws.
  #evolve(event: StoredEvent<DeliveryEvent>): Delivery {
    switch (event.type) {
      case "DeliveryCreated":
        if (this.state.status !== "absent") throw cannotFollow(event, this.state);
        checkCollectionTime(event);
        return new Delivery({ status: "created", ...event.payload });
      case "DeliveryHandedOver": {
        const state = this.#created(event);
        if (state.status === "returned") throw cannotFollow(event, state);
        return this.#afterHandover(state, event.payload);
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
        return new Delivery({
          status: "receipt_acked",
          ...createdOf(state),
          receipt: event.payload,
          handedOverTo: state.handedOverTo,
        });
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
          case "receipt_acked":
            break;
          case "processing_acked":
          case "returned":
            throw cannotFollow(event, state);
          default:
            return unreachable(state);
        }
        const { payload } = event;
        const { recipient } = state;
        if (recipient.kind === "person") {
          throw new Error(`DeliveryReturned of a delivery in a person's mailbox, ${where(event)}`);
        }
        // DeliveryCreated names a position without saying whether it belongs
        // to a group. Only the writer can check that origin before giving
        // group_position. For that kind alone, position mail can go back
        // after receipt, as a named session's mail can.
        if (
          recipient.kind === "position" &&
          payload.recipient.kind !== "group_position" &&
          state.status === "receipt_acked"
        )
          throw cannotFollow(event, state);
        if (
          !senderAsRecorded(payload.sender, state.sender) ||
          payload.recipient.position !== recipient.position ||
          payload.message !== state.message ||
          payload.kind !== state.kind
        ) {
          throw new Error(`DeliveryReturned names another message than the delivery's creation, ${where(event)}`);
        }
        if (!matchesReturn(payload.recipient, { ...state, recipient })) {
          throw new Error(`DeliveryReturned names its recipient otherwise than the delivery's state, ${where(event)}`);
        }
        return new Delivery({ status: "returned", ...createdOf(state), returned: payload.recipient });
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

/** Whether `caller` is a later session of the position than the one the delivery was handed over to. A person, never. */
function laterGeneration(handedOverTo: HandedOverTo, caller: HandedOverTo): boolean {
  return (
    handedOverTo.generation !== undefined &&
    caller.generation !== undefined &&
    caller.generation > handedOverTo.generation
  );
}

/** The session a handover leaves the delivery handed over to: the event's, or the one before when that is later. */
function latestHandedOverTo(
  state: Exclude<CreatedState, { readonly status: "returned" }>,
  payload: DeliveryHandedOverPayload,
): HandedOverTo {
  const handed: HandedOverTo = payload.generation === undefined ? {} : { generation: payload.generation };
  if (state.status !== "handed_over" && state.status !== "receipt_acked") return handed;
  return laterGeneration(handed, state.handedOverTo) ? state.handedOverTo : handed;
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

/** A delivery that can go back: one in a position's mailbox, to the position or one session of it. */
type Returnable = Extract<CreatedState, { readonly status: "created" | "handed_over" | "receipt_acked" }> & {
  readonly recipient: Exclude<DeliveryRecipient, { readonly kind: "person" }>;
};

/**
 * The recipient a return of `state` names, giving `reason`. A numbered position's
 * mail a session acked receipt of stays under the version 3 rule; a reason only a
 * session's end gives, or only a position's, is refused for the other kind.
 * Each throws, as only a bug asks for one.
 */
function returnedRecipient(
  asked: Pick<ReturnDelivery, "reason" | "groupGeneration"> & {
    readonly delivery: string;
    readonly state: Returnable;
  },
): DeliveryReturnedPayload["recipient"] {
  const { delivery, state, reason } = asked;
  const { recipient } = state;
  if (reason === "collection_expired") {
    if (recipient.kind === "session") return { ...recipient, reason, taken: false };
    if (asked.groupGeneration === undefined) return { ...recipient, reason };
    return {
      kind: "group_position",
      position: recipient.position,
      generation: asked.groupGeneration,
      reason,
      taken: false,
    };
  }
  switch (recipient.kind) {
    case "position":
      if (asked.groupGeneration !== undefined) {
        if (reason === "no_session" || reason === "session_replaced")
          throw new Error(`Delivery ${delivery} cannot leave a group as ${reason}`);
        const returned = {
          kind: "group_position" as const,
          position: recipient.position,
          generation: asked.groupGeneration,
          taken: state.status === "receipt_acked",
          reason,
        };
        if (!matchesReturn(returned, state)) throw new Error(`Delivery ${delivery} was held by a later session`);
        return returned;
      }
      if (reason === "replaced") throw new Error(`Delivery ${delivery} has no group generation`);
      if (state.status === "receipt_acked")
        throw new Error(`Delivery ${delivery} is returned, but a session acked receipt of it`);
      if (reason === "session_replaced")
        throw new Error(`Delivery ${delivery} to a position is returned as its session's replacement`);
      return { kind: "position", position: recipient.position, reason };
    case "session":
      if (reason === "no_session")
        throw new Error(`Delivery ${delivery} to one session is returned as a position's with none bound`);
      return {
        kind: "session",
        position: recipient.position,
        generation: recipient.generation,
        reason,
        taken: state.status === "receipt_acked",
      };
    default:
      return unreachable(recipient);
  }
}

/** A group position keeps its mail across bindings. Its last session can be
 * later than the last handover or receipt, but never earlier. */
function matchesReturn(returned: ReturnedRecipient, state: Returnable): boolean {
  const taken = state.status === "receipt_acked";
  switch (returned.kind) {
    case "position":
      return state.recipient.kind === "position";
    case "session":
      return (
        state.recipient.kind === "session" &&
        returned.generation === state.recipient.generation &&
        returned.taken === taken
      );
    case "group_position":
      return (
        state.recipient.kind === "position" &&
        returned.taken === taken &&
        (state.status === "created" || returned.generation >= (state.handedOverTo.generation ?? 0)) &&
        (!taken || returned.generation >= (state.receipt.generation ?? 0))
      );
    default:
      return unreachable(returned);
  }
}

/** What a delivery's creation recorded, without what later events added. */
// Each status's own keys taken off by name, so a key the creation gains is carried along.
function createdOf(state: CreatedState): DeliveryCreatedPayload {
  switch (state.status) {
    case "created": {
      const { status: _status, ...created } = state;
      return created;
    }
    case "handed_over": {
      const { status: _status, handedOverTo: _handedOverTo, ...created } = state;
      return created;
    }
    case "receipt_acked": {
      const { status: _status, receipt: _receipt, handedOverTo: _handedOverTo, ...created } = state;
      return created;
    }
    case "processing_acked": {
      const { status: _status, ...created } = state;
      return created;
    }
    case "returned": {
      const { status: _status, returned: _returned, ...created } = state;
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
