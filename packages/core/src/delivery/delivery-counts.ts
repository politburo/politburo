import { deliveryId } from "../delivery-id/delivery-id.ts";
import { clearDue, collectionDueAt, markDue } from "../due/due.ts";
import type { StoredEvent } from "../event/event.ts";
import { readStream } from "../event-store/event-store.ts";
import { parseEvent } from "../model/model.ts";
import { placeFreed, placeTaken } from "../send-counts/send-counts.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import { Delivery, type DeliveryCreated } from "./delivery.ts";

/**
 * Keeps the counts of mail not taken for the delivery events a command
 * appended, in its transaction: a creation takes a place among its pair's,
 * and a receipt ack or a return frees it. Events of other streams change
 * nothing. Only a live append changes collection marks. A rebuild must
 * preserve postponed work and leave completed work alone. See `send-counts/send-counts.ts`.
 */
export async function countDeliveries(
  tx: StorageTransaction,
  events: readonly StoredEvent[],
  mode: "append" | "rebuild",
): Promise<void> {
  // One after another: calls on one storage transaction are never made together.
  for (const event of events) {
    if (event.stream.kind !== Delivery.streamKind) continue;
    const delivery = parseEvent(Delivery, event);
    switch (delivery.type) {
      case "DeliveryCreated":
        if (mode === "append" && delivery.payload.collectBy !== undefined) {
          const id = deliveryId(delivery.stream.id);
          if (!id.ok) throw new Error(id.error.code);
          await markDue(tx, {
            kind: "collection",
            delivery: id.value,
            at: collectionDueAt(delivery.payload.collectBy),
          });
        }
        await placeTaken(tx, { ...delivery.payload, delivery: delivery.stream.id });
        break;
      case "ReceiptAcked": {
        const created = await creationOf(tx, delivery.stream);
        if (mode === "append" && "collectBy" in created && created.collectBy !== undefined)
          await clearDue(tx, { kind: "collection", stream: delivery.stream.id });
        await placeFreed(tx, { ...created, delivery: delivery.stream.id });
        break;
      }
      // A return names its pair itself, in every version, so it frees its place without reading its stream.
      case "DeliveryReturned": {
        const { sender, recipient } = delivery.payload;
        await placeFreed(tx, {
          sender,
          recipient: { kind: "position", position: recipient.position },
          delivery: delivery.stream.id,
        });
        break;
      }
      case "DeliveryHandedOver":
      case "ProcessingAcked":
        break;
      default:
        unreachable(delivery);
    }
  }
}

/** The creation of the delivery a receipt ack is about, whose pair the ack does not name. */
async function creationOf(tx: StorageTransaction, stream: StoredEvent["stream"]): Promise<DeliveryCreated["payload"]> {
  for (const event of await readStream(tx, stream)) {
    const stored = parseEvent(Delivery, event);
    if (stored.type === "DeliveryCreated") return stored.payload;
  }
  throw new Error(`Delivery ${stream.id} was acked or returned with no creation in its stream`);
}
