import { z } from "zod";

// What a message is, as its sender states it. A closed set that can grow: a
// question or a status report is an `inform`. Delivery records the kind on
// each message; the authority check decides from it which grant a send needs.

/** `direct` is a directive the recipient is to act on; `inform` is information only. */
export type MessageKind = "direct" | "inform";

/** A message's kind as an event records it. */
export const storedMessageKind: z.ZodType<MessageKind> = z.enum(["direct", "inform"]);
