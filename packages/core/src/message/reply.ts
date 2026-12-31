import { z } from "zod";
import type { AuthorityStamp } from "../authority/authority.ts";
import type { HandOverError } from "../delivery/delivery.ts";
import type { DeliveryId } from "../delivery-id/delivery-id.ts";
import type { MessageId } from "../message-id/message-id.ts";
import { type MessageSender, storedMessageSender } from "../message-party/message-party.ts";
import { err, ok, type Result } from "../result/result.ts";
import { type SendError, type SendMessage, type SendMessageAs, sendRefusal } from "./message.ts";

/** The reviewed target declares a read. Only the source decides the address. */
export type ReplyMessage = Omit<SendMessage, "to" | "collectWithin"> & {
  readonly source: DeliveryId;
  readonly to: Extract<SendMessage["to"], { kind: "session" }> | { readonly kind: "person" };
};
export type ReplyMessageAs = ReplyMessage & { readonly message: MessageId };

const owners = "send --to-owners writes to all owners.";
export type ReplyError =
  | SendError
  | HandOverError
  | { readonly code: "reply_target_mismatch" }
  | { readonly code: "reply_to_person"; readonly message?: typeof owners };
export type ReplyRefusal = ReplyError & { readonly sender: MessageSender };

export const replyRefusal: z.ZodType<ReplyRefusal> = z.union([
  sendRefusal,
  z.strictObject({
    code: z.enum([
      "delivery_unknown",
      "delivery_collection_expired",
      "mailbox_unknown",
      "mailbox_session_not_current",
      "reply_target_mismatch",
    ]),
    sender: storedMessageSender,
  }),
  z.strictObject({
    code: z.literal("reply_to_person"),
    message: z.literal(owners).exactOptional(),
    sender: storedMessageSender,
  }),
]);

/** Never turn a person's role into an audience or fall back to a later session. */
export function addressedReply(
  command: ReplyMessageAs,
  source: { readonly sender: MessageSender; readonly stamp: AuthorityStamp },
): Result<SendMessageAs, ReplyRefusal> {
  const { sender, to } = command;
  const { sender: recorded, stamp } = source;
  if (recorded.kind === "person") {
    if (stamp.actedAs === "person" && stamp.role === "owner")
      return err({ code: "reply_to_person", message: owners, sender });
    return err({ code: "reply_to_person", sender });
  }
  const { position, generation } = recorded;
  if (to.kind !== "session" || to.position !== position || to.generation !== generation)
    return err({ code: "reply_target_mismatch", sender });
  return ok({ ...command, to: { kind: "session", position, generation } });
}
