import type { AuthorityStamp } from "../authority/authority.ts";
import type { NewEvent } from "../event/event.ts";
import type { MessageId } from "../message-id/message-id.ts";
import type { MessageKind } from "../message-kind/message-kind.ts";
import type { DeliveryRecipient, MessageRecipient, MessageSender } from "../message-party/message-party.ts";
import type { PositionId } from "../position-id/position-id.ts";
import type {
  DeliveryCreatedPayload,
  DeliveryHandedOverPayload,
  DeliveryReturnedPayload,
  ProcessingAckedPayload,
  ProcessingOutcome,
  ReturnReason,
  SessionReturnReason,
} from "./delivery.ts";

// The released versions of the Delivery model's events before the current reader,
// and a pure function from each to the next. The model's
// `events` schema reads every released version and applies these in turn, so
// the fold, the policies and every reader of a stored outcome see only the
// current version of each event. An upcaster never invents a fact the older
// event did not record: what it lacks stays absent.

/** `DeliveryCreated` as version 1 recorded it: the same fields as version 2, to a position or a person. */
export type DeliveryCreatedV1Payload = Omit<DeliveryCreatedV2Payload, "recipient"> & {
  readonly recipient: MessageRecipient<"owner">;
};

export type DeliveryCreatedV1 = NewEvent<"DeliveryCreated", 1, DeliveryCreatedV1Payload>;

/**
 * A version 1 creation as version 2. Version 2 only lets the recipient be one
 * session of a position (#360), and every recipient version 1 names is one of
 * version 2's, so each field is kept as it was, copied by name, and nothing
 * is invented: a version 1 creation never reads as a session's mail.
 */
export function upcastDeliveryCreatedV1(payload: DeliveryCreatedV1Payload): DeliveryCreatedV2Payload {
  return {
    message: payload.message,
    recipient: payload.recipient,
    sender: payload.sender,
    kind: payload.kind,
    stamp: payload.stamp,
    bodyBytes: payload.bodyBytes,
    ...(payload.reference === undefined ? {} : { reference: payload.reference }),
  };
}

export type DeliveryCreatedV2Payload = Omit<DeliveryCreatedV3Payload, "stamp" | "recipient"> & {
  readonly stamp: AuthorityStamp<"owner">;
  readonly recipient: DeliveryRecipient<"owner">;
};
export type DeliveryCreatedV2 = NewEvent<"DeliveryCreated", 2, DeliveryCreatedV2Payload>;

// Version 3 adds roles, without changing any recipient or stamp already recorded.
export function upcastDeliveryCreatedV2(payload: DeliveryCreatedV2Payload): DeliveryCreatedV3Payload {
  return payload;
}

export type DeliveryCreatedV3Payload = Omit<DeliveryCreatedPayload, "collectBy">;
export type DeliveryCreatedV3 = NewEvent<"DeliveryCreated", 3, DeliveryCreatedV3Payload>;

// Version 3 had no collection limit. Its absence stays an absent key.
export function upcastDeliveryCreatedV3(payload: DeliveryCreatedV3Payload): DeliveryCreatedPayload {
  return payload;
}

/** `ProcessingAcked` as version 1 recorded it: an outcome of the work, and the session's generation. */
export type ProcessingAckedV1Payload = {
  readonly outcome: ProcessingOutcome;
  readonly generation?: number;
};

export type ProcessingAckedV1 = NewEvent<"ProcessingAcked", 1, ProcessingAckedV1Payload>;

/**
 * A version 1 processing ack as version 2. The outcome was a claim about the
 * work the message asked for, which Politburo does not keep (23 Dec 2026,
 * #296), so it is dropped: version 2 has no field for it, and nothing is
 * invented in its place. The generation is kept as it was, present exactly
 * when a position's session acked.
 */
export function upcastProcessingAckedV1(payload: ProcessingAckedV1Payload): ProcessingAckedPayload {
  return payload.generation === undefined ? {} : { generation: payload.generation };
}

/** The reasons `DeliveryReturned` version 1 could give, before a drain could expire. */
export type ReturnReasonV1 = "hand_over" | "owner_ended" | "no_session";

// Each reason keyed by itself, so the compiler refuses a reason missing or misspelled.
/** Every reason version 1 could give, which the compiler holds to `ReturnReasonV1`. */
export const RETURN_REASONS_V1: { readonly [Reason in ReturnReasonV1]: Reason } = {
  hand_over: "hand_over",
  owner_ended: "owner_ended",
  no_session: "no_session",
};

/** `DeliveryReturned` as version 2 recorded it: a position's mail alone, with the reason beside the recipient. */
export type DeliveryReturnedV2Payload = {
  readonly sender: MessageSender;
  readonly recipient: { readonly kind: "position"; readonly position: PositionId };
  readonly message: MessageId;
  readonly kind: MessageKind;
  readonly reason: ReturnReason;
};

export type DeliveryReturnedV2 = NewEvent<"DeliveryReturned", 2, DeliveryReturnedV2Payload>;

/** `DeliveryReturned` as version 1 recorded it: the same fields as version 2, with one of three reasons. */
export type DeliveryReturnedV1Payload = Omit<DeliveryReturnedV2Payload, "reason"> & {
  readonly reason: ReturnReasonV1;
};

export type DeliveryReturnedV1 = NewEvent<"DeliveryReturned", 1, DeliveryReturnedV1Payload>;

/**
 * A version 1 return as version 2. Version 2 only widens the reason, and
 * every reason version 1 gives is one of version 2's, so each field is kept as
 * it was, copied by name, and nothing is invented: a version 1 return never
 * reads as `drain_expired`.
 */
export function upcastDeliveryReturnedV1(payload: DeliveryReturnedV1Payload): DeliveryReturnedV2Payload {
  return {
    sender: payload.sender,
    recipient: payload.recipient,
    message: payload.message,
    kind: payload.kind,
    reason: payload.reason,
  };
}

/**
 * A version 2 return as version 3. Version 2 returned a position's mail
 * alone, so its recipient is a position's, and its reason, one of a
 * position's, moves under that recipient as it was. Nothing is invented: a
 * version 2 return never reads as one session's, and `taken`, which only a
 * session's return has, has nothing to be read from.
 */
export function upcastDeliveryReturnedV2(payload: DeliveryReturnedV2Payload): DeliveryReturnedV3Payload {
  return {
    sender: payload.sender,
    recipient: { kind: "position", position: payload.recipient.position, reason: payload.reason },
    message: payload.message,
    kind: payload.kind,
  };
}

/** Version 3 names a numbered position or one session and carries the reason under it. */
export type DeliveryReturnedV3Payload = Omit<DeliveryReturnedV2Payload, "recipient" | "reason"> & {
  readonly recipient:
    | { readonly kind: "position"; readonly position: PositionId; readonly reason: ReturnReason }
    | {
        readonly kind: "session";
        readonly position: PositionId;
        readonly generation: number;
        readonly reason: SessionReturnReason;
        readonly taken: boolean;
      };
};

export type DeliveryReturnedV3 = NewEvent<"DeliveryReturned", 3, DeliveryReturnedV3Payload>;

/** Version 4 adds cases only. No earlier return names a group's position or an expiry of collection. */
export function upcastDeliveryReturnedV3(payload: DeliveryReturnedV3Payload): DeliveryReturnedPayload {
  return payload;
}

/** Only these operations could hand mail over in version 1. */
export type DeliveryHandedOverV1Payload = {
  readonly route: "receive" | "fetch" | "report_in";
  readonly generation?: number;
};

export type DeliveryHandedOverV1 = NewEvent<"DeliveryHandedOver", 1, DeliveryHandedOverV1Payload>;

/** Version 2 adds routes. Every earlier route and any session generation keep their meaning. */
export function upcastDeliveryHandedOverV1(payload: DeliveryHandedOverV1Payload): DeliveryHandedOverPayload {
  return payload;
}
