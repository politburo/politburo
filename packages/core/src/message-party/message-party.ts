import { z } from "zod";
import { isPersonId } from "../identity/identity.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import { type PersonRole, storedPersonRole } from "../role-bindings/role-bindings.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// Who a message is from and to, as a send names them and as the message's and
// the delivery's events record them. A position is named by its id; a person
// by the id of the workspace user they sign in as, which need not fit the id
// syntax, so it is in payloads and never in a stream id. It sits in a folder
// of its own so the message and the delivery can both use it without
// importing each other.

/**
 * Who sent a message: a position, with the generation of the session that
 * sent it, which its session token proved, or a person the host identified.
 */
export type MessageSender =
  | { readonly kind: "position"; readonly position: PositionId; readonly generation: number }
  | { readonly kind: "person"; readonly person: string };

/**
 * Whom a send is addressed to: one position, whichever session holds it when
 * the mail is handed over; one session of a position, named by the generation
 * of its binding, which must hold the position when the message is sent and
 * whose mail no later session is given (#360); or the holders of a person
 * role in the topology the send names.
 */
export type Addressee =
  | { readonly kind: "position"; readonly position: PositionId }
  | { readonly kind: "session"; readonly position: PositionId; readonly generation: number }
  | { readonly kind: "person_role"; readonly role: PersonRole };

/**
 * One recipient of a message, whose mailbox its delivery is in: a position,
 * or a person who held the role addressed when the message was sent, with
 * that role.
 */
export type MessageRecipient =
  | { readonly kind: "position"; readonly position: PositionId }
  | { readonly kind: "person"; readonly person: string; readonly role: PersonRole };

/**
 * One recipient of a delivery, whose mailbox it is in: a message's recipient,
 * or one session of a position, named by the generation of its binding, whose
 * mail no other session of the position is given (#360). A session's mail is
 * in its position's mailbox, and only that session reads it there.
 */
export type DeliveryRecipient =
  | MessageRecipient
  | { readonly kind: "session"; readonly position: PositionId; readonly generation: number };

/** A position's id as an event records it. */
export const storedPositionId: z.ZodType<PositionId, string> = z.string().transform((input, context) => {
  const made = positionId(input);
  if (made.ok) return made.value;
  context.issues.push({ code: "custom", input, message: made.error.code });
  return z.NEVER;
});

const storedPerson = z.string().refine(isPersonId, "not a person's id");

export const storedMessageSender: z.ZodType<MessageSender> = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("position"), position: storedPositionId, generation: z.int().min(1) }),
  z.strictObject({ kind: z.literal("person"), person: storedPerson }),
]);

export const storedAddressee: z.ZodType<Addressee> = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("position"), position: storedPositionId }),
  z.strictObject({ kind: z.literal("session"), position: storedPositionId, generation: z.int().min(1) }),
  z.strictObject({ kind: z.literal("person_role"), role: storedPersonRole }),
]);

export const storedMessageRecipient: z.ZodType<MessageRecipient> = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("position"), position: storedPositionId }),
  z.strictObject({ kind: z.literal("person"), person: storedPerson, role: storedPersonRole }),
]);

export const storedDeliveryRecipient: z.ZodType<DeliveryRecipient> = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("position"), position: storedPositionId }),
  z.strictObject({ kind: z.literal("person"), person: storedPerson, role: storedPersonRole }),
  z.strictObject({ kind: z.literal("session"), position: storedPositionId, generation: z.int().min(1) }),
]);

/** Whether two senders are the same party: the same position, whatever the generation, or the same person. */
export function sameSender(a: MessageSender, b: MessageSender): boolean {
  switch (a.kind) {
    case "position":
      return b.kind === "position" && a.position === b.position;
    case "person":
      return b.kind === "person" && a.person === b.person;
    default:
      return unreachable(a);
  }
}
