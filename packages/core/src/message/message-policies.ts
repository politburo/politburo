import { Delivery, type DeliveryEvent } from "../delivery/delivery.ts";
import type { DeclaredStreams, Policy } from "../handler/handler.ts";
import { messageId } from "../message-id/message-id.ts";
import type { EventBody } from "../model/model.ts";
import { ok } from "../result/result.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import { Message, type MessageEvent } from "./message.ts";

// What a message's events lead to on other streams. The message decides the
// send; each delivery decides its own creation. The policy sits here, beside
// the event it reads, so the delivery does not depend on the message.

/**
 * Opens a stream for each delivery a stored message names, with one
 * DeliveryCreated each, repeating what the recipient's mailbox shows of the
 * message.
 */
export const createDeliveries: Policy<EventBody<MessageEvent>> = {
  name: "CreateDeliveries",
  source: Message,
  streams(event) {
    switch (event.type) {
      case "MessageStored": {
        const streams = event.payload.deliveries.map(({ delivery }) => Delivery.stream(delivery));
        return { reads: streams, writes: streams } satisfies DeclaredStreams;
      }
      default:
        return unreachable(event.type);
    }
  },
  async decide(models, event, context) {
    switch (event.type) {
      case "MessageStored": {
        const collectBy = event.v === 4 ? event.payload.collectBy : undefined;
        const { deliveries, sender, kind, stamp, bodyBytes, reference } = event.payload;
        const message = messageId(event.stream.id);
        if (!message.ok)
          throw new Error(`MessageStored is stored in a stream whose id does not parse: ${message.error.code}`);
        const created: DeliveryEvent[] = [];
        // One after another: calls on one storage transaction are never made together.
        for (const entry of deliveries) {
          const { delivery: id, recipient } = entry;
          const authority = "stamp" in entry ? entry.stamp : stamp;
          if (authority === undefined) throw new Error("A delivery has no authority stamp");
          const { model: delivery } = await models.load(Delivery, id);
          const decided = delivery.create(
            {
              commandId: event.commandId,
              delivery: id,
              message: message.value,
              recipient,
              sender,
              kind,
              stamp: authority,
              bodyBytes,
              ...(collectBy === undefined ? {} : { collectBy }),
              ...(reference === undefined ? {} : { reference }),
            },
            context,
          );
          if (!decided.ok) return decided;
          created.push(...decided.value);
        }
        return ok(created);
      }
      default:
        return unreachable(event.type);
    }
  },
};
