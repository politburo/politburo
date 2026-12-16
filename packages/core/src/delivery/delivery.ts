import { z } from "zod";
import { type AuthorityStamp, storedAuthorityStamp } from "../authority/authority.ts";
import type { DeliveryId } from "../delivery-id/delivery-id.ts";
import type { NewEvent, StoredEvent, StreamRef } from "../event/event.ts";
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
  type MessageRecipient,
  type MessageSender,
  storedMessageRecipient,
  storedMessageSender,
} from "../message-party/message-party.ts";
import { storedMessageReference } from "../message-reference/message-reference.ts";
import type { EventBody } from "../model/model.ts";
import { err, ok, type Result } from "../result/result.ts";
import type { TopologyName } from "../topology-document/topology-names.ts";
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

/**
 * How a message was returned to its recipient: by a receive, which returns
 * notices, by a fetch, which returns the body, or by report-in, which returns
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
 * Asserted by the control plane: it returned the message, by the route
 * named, to a caller it judged to be the recipient. It claims only that
 * something asked, not that anyone read it. Each return is one event, so a
 * message returned twice is handed over twice.
 */
export type DeliveryHandedOver = NewEvent<"DeliveryHandedOver", 1, DeliveryHandedOverPayload>;
export type DeliveryEvent = DeliveryCreated | DeliveryHandedOver;

// Each route keyed by itself, so the compiler refuses a route missing or misspelled.
const HANDOVER_ROUTES: { readonly [Route in HandoverRoute]: Route } = {
  receive: "receive",
  fetch: "fetch",
  report_in: "report_in",
};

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
  z.strictObject({
    type: z.literal("DeliveryHandedOver"),
    v: z.literal(1),
    payload: z.strictObject({
      route: z.enum(HANDOVER_ROUTES),
      generation: z.int().min(1).exactOptional(),
    }),
  }),
]);

/**
 * Each status carries only what exists in it: a delivery not created has no
 * message. A delivery is handed over from its first handover on; later ones
 * leave it so.
 */
export type DeliveryState =
  | { readonly status: "absent" }
  | ({ readonly status: "created" } & DeliveryCreatedPayload)
  | ({ readonly status: "handed_over" } & DeliveryCreatedPayload);

/** The delivery's stream is already open. Only a policy creates deliveries, with new ids, so this is a bug where it is seen. */
export type DeliveryError = { readonly code: "delivery_already_created" };

export type HandOverError =
  | CallerError
  /**
   * No such delivery, or one in another mailbox than the caller's, alike, so
   * a caller learns nothing of deliveries that are not theirs.
   */
  | { readonly code: "delivery_unknown" };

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

/** Create the delivery `delivery` of a message stored. Issued by the message's policy, never by a caller. */
export type CreateDelivery = Command & { readonly delivery: DeliveryId } & DeliveryCreatedPayload;

type Decision<E extends DeliveryError | HandOverError> = Result<readonly DeliveryEvent[], E>;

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

  /**
   * Record that the message is returned to `caller`, when the caller may ask
   * for mail in the topology named and the delivery is in their mailbox. The
   * caller is judged first, from `reading`, the stream `callerStream`
   * names: a position whose session is not the current one is refused before
   * anything of the delivery is looked at. A delivery never created and one
   * in another mailbox are refused alike.
   */
  handOver(command: HandOverDelivery, reading: CallerReading, context: CallContext): Decision<HandOverError> {
    const judged = judgeCaller({ caller: command.caller, topology: command.topology, reading });
    if (!judged.ok) return judged;
    switch (this.state.status) {
      case "absent":
        return err({ code: "delivery_unknown" });
      case "created":
      case "handed_over":
        break;
      default:
        return unreachable(this.state);
    }
    if (!isRecipient(command.caller, this.state.recipient)) return err({ code: "delivery_unknown" });
    const payload: DeliveryHandedOverPayload = {
      route: command.route,
      ...(command.caller.kind === "position" ? { generation: command.caller.generation } : {}),
    };
    const readBack = Delivery.events.safeParse({ type: "DeliveryHandedOver", v: 1, payload });
    if (!readBack.success) {
      throw new Error(`HandOverDelivery decided an event its own schema refuses:\n${z.prettifyError(readBack.error)}`);
    }
    return ok([
      {
        type: "DeliveryHandedOver",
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
      case "DeliveryHandedOver": {
        if (this.state.status === "absent") {
          throw new Error(
            `DeliveryHandedOver cannot follow a delivery that is absent, in delivery/${event.stream.id} at stream version ${event.streamVersion}`,
          );
        }
        const { status: _status, ...created } = this.state;
        return new Delivery({ status: "handed_over", ...created });
      }
      default:
        return unreachable(event);
    }
  }
}
