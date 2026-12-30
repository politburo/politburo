import type { AuthorityStamp } from "../authority/authority.ts";
import type { DeliveryId } from "../delivery-id/delivery-id.ts";
import type { NewEvent } from "../event/event.ts";
import type { Addressee, DeliveryRecipient, MessageRecipient } from "../message-party/message-party.ts";
import type { PositionId } from "../position-id/position-id.ts";
import type { MessageStoredPayload } from "./message.ts";

// The released versions of the Message model's events before version 3,
// and a pure function from each to the next. The model's `events`
// schema reads every released version and applies these in turn, so the fold,
// the policy and every reader of a stored outcome see only the current
// version. An upcaster never invents a fact the older event did not record.

/** Whom version 1 could address a send to: one position, or the holders of a person role. */
export type AddresseeV1 =
  | { readonly kind: "position"; readonly position: PositionId }
  | { readonly kind: "person_role"; readonly role: "owner" };

/** `MessageStored` as version 1 recorded it: the same fields as version 2, with no session addressed or reached. */
export type MessageStoredV1Payload = Omit<MessageStoredV2Payload, "to" | "deliveries"> & {
  readonly to: AddresseeV1;
  readonly deliveries: readonly { readonly delivery: DeliveryId; readonly recipient: MessageRecipient<"owner"> }[];
};

export type MessageStoredV1 = NewEvent<"MessageStored", 1, MessageStoredV1Payload>;

/**
 * A version 1 message as version 2. Version 2 only lets a send be addressed
 * to one session of a position, and reach it (#360), and every addressee and
 * recipient version 1 names is one of version 2's, so each field is kept as
 * it was, copied by name, and nothing is invented: a version 1 message never
 * reads as one sent to a session.
 */
export function upcastMessageStoredV1(payload: MessageStoredV1Payload): MessageStoredV2Payload {
  return {
    sender: payload.sender,
    to: payload.to,
    kind: payload.kind,
    stamp: payload.stamp,
    bodyBytes: payload.bodyBytes,
    ...(payload.reference === undefined ? {} : { reference: payload.reference }),
    deliveries: payload.deliveries.map(({ delivery, recipient }) => ({ delivery, recipient })),
  };
}

export type MessageStoredV2Payload = Omit<MessageStoredPayload, "stamp" | "to" | "deliveries"> & {
  readonly stamp: AuthorityStamp<"owner">;
  readonly to: Addressee<"owner">;
  readonly deliveries: readonly { readonly delivery: DeliveryId; readonly recipient: DeliveryRecipient<"owner"> }[];
};
export type MessageStoredV2 = NewEvent<"MessageStored", 2, MessageStoredV2Payload>;

// An owner address stays owner-only. No earlier send addressed all people.
export function upcastMessageStoredV2(payload: MessageStoredV2Payload): MessageStoredPayload {
  return payload;
}
