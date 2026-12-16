import { type Id, type IdConstructor, idConstructor } from "../id/id.ts";

// A message's id is taken from the call context before a send is handled, so
// it can name the message's stream before anything is loaded. It sits in a
// folder of its own so the message, its deliveries and its body can all use
// it without importing one another.

/** A message's stable id: the id of its stream and the key of its body. */
export type MessageId = Id<"MessageId">;
export const messageId: IdConstructor<"MessageId"> = idConstructor("MessageId");
