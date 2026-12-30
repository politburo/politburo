import { countDeliveries } from "../delivery/delivery-counts.ts";
import type { StoredEvent } from "../event/event.ts";
import { parseEvent } from "../model/model.ts";
import { countMessage } from "../send-counts/send-counts.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import { Message } from "./message.ts";

/**
 * Keeps the counts the limits on sending read for every event given, in the
 * caller's transaction: each message stored counts for its pair's minute,
 * and the delivery events take and free places among the mail not taken. A
 * send's handler calls it with the command's events, and a rebuild with the
 * log's. See `send-counts/send-counts.ts`.
 */
export async function countSending(tx: StorageTransaction, events: readonly StoredEvent[]): Promise<void> {
  // One after another: calls on one storage transaction are never made together.
  for (const event of events) {
    if (event.stream.kind !== Message.streamKind) continue;
    const message = parseEvent(Message, event);
    if (message.payload.stamp === undefined) throw new Error("Counting multicast deliveries requires #592");
    const { sender, to } = message.payload;
    const at = event.recordedAt;
    if (to.kind === "people") {
      for (const role of to.roles) await countMessage(tx, { sender, to: { kind: "person_role", role }, at });
    } else {
      await countMessage(tx, { sender, to, at });
    }
  }
  await countDeliveries(tx, events);
}
