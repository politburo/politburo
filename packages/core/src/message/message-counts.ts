import { countDeliveries } from "../delivery/delivery-counts.ts";
import type { StoredEvent } from "../event/event.ts";
import { parseEvent } from "../model/model.ts";
import { countMessage } from "../send-counts/send-counts.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import { Message } from "./message.ts";

/**
 * Keeps the counts the limits on sending read for every event given, in the
 * caller's transaction: each message stored counts for its pair's minute,
 * a multicast once for each session it recorded,
 * and the delivery events take and free places among the mail not taken. A
 * send's handler calls it with the command's events, and a rebuild with the
 * log's. See `send-counts/send-counts.ts`.
 */
export async function countSending(
  tx: StorageTransaction,
  events: readonly StoredEvent[],
  mode: "append" | "rebuild" = "rebuild",
): Promise<void> {
  // One after another: calls on one storage transaction are never made together.
  for (const event of events) {
    if (event.stream.kind !== Message.streamKind) continue;
    const message = parseEvent(Message, event);
    const { payload } = message;
    const { sender } = payload;
    const at = event.recordedAt;
    // A multicast counts each recorded entry as a message to its session's
    // position, so the pair and sender counts come from the sessions chosen at
    // send time and a team or group is never resolved again on replay (#592).
    if (payload.stamp === undefined) {
      for (const { recipient } of payload.deliveries) {
        await countMessage(tx, { sender, to: { kind: "position", position: recipient.position }, at });
      }
      continue;
    }
    const { to } = payload;
    if (to.kind === "people") {
      for (const role of to.roles) await countMessage(tx, { sender, to: { kind: "person_role", role }, at });
    } else {
      await countMessage(tx, { sender, to, at });
    }
  }
  await countDeliveries(tx, events, mode);
}
