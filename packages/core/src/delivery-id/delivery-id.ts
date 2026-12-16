import { type Id, type IdConstructor, idConstructor } from "../id/id.ts";

// A delivery's id is made when a message is stored, one for each recipient,
// recorded in the message's event, and is the id of the delivery's own
// stream: a person's id does not fit a stream id, so the stream cannot be
// keyed by the message and the recipient. It sits in a folder of its own so
// the message and the delivery can both use it without importing each other.

/** One delivery's stable id: one message to one recipient. */
export type DeliveryId = Id<"DeliveryId">;
export const deliveryId: IdConstructor<"DeliveryId"> = idConstructor("DeliveryId");
