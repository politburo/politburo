import { z } from "zod";
import { type AuthorityStamp, storedAuthorityStamp } from "../authority/authority.ts";
import type { DeliveryId } from "../delivery-id/delivery-id.ts";
import type { NewEvent, StoredEvent, StreamRef } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { Command } from "../handler/handler.ts";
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
export type DeliveryEvent = DeliveryCreated;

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
]);

/** Each status carries only what exists in it: a delivery not created has no message. */
export type DeliveryState = { readonly status: "absent" } | ({ readonly status: "created" } & DeliveryCreatedPayload);

/** The delivery's stream is already open. Only a policy creates deliveries, with new ids, so this is a bug where it is seen. */
export type DeliveryError = { readonly code: "delivery_already_created" };

/** Create the delivery `delivery` of a message stored. Issued by the message's policy, never by a caller. */
export type CreateDelivery = Command & { readonly delivery: DeliveryId } & DeliveryCreatedPayload;

type Decision = Result<readonly DeliveryEvent[], DeliveryError>;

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

  create(command: CreateDelivery, context: CallContext): Decision {
    switch (this.state.status) {
      case "absent":
        break;
      case "created":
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

  // Never refuses an event: the decision above already did. An event that
  // cannot follow the state is a bug or corruption, so it throws.
  #evolve(event: StoredEvent<DeliveryEvent>): Delivery {
    switch (event.type) {
      case "DeliveryCreated":
        if (this.state.status !== "absent") {
          throw new Error(
            `DeliveryCreated cannot follow a delivery that is ${this.state.status}, in delivery/${event.stream.id} at stream version ${event.streamVersion}`,
          );
        }
        return new Delivery({ status: "created", ...event.payload });
      default:
        return unreachable(event.type);
    }
  }
}
