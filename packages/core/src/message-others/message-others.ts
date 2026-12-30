import { z } from "zod";
import { Message, type MessageEvent } from "../message/message.ts";
import type { MessageId } from "../message-id/message-id.ts";
import type { EventBody } from "../model/model.ts";
import type { Projector } from "../projection/projection.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// How many others each message went to besides one recipient: the entries in
// its `deliveries` less one, as the message recorded them (#592). A query
// model over message streams alone, so a team or group is never resolved
// again to count it; no decision reads it, and step 6 of multicast (#571)
// shows it to a client.

const othersRow = z.strictObject({ others: z.int().min(0) });

/** The query model's projector: one row for each message stored. */
export const messageOthersProjector: Projector<EventBody<MessageEvent>> = {
  name: "message_others",
  version: 1,
  source: Message,
  tables: ["message_others"],
  async project(tx, event) {
    switch (event.type) {
      case "MessageStored": {
        // Through the reader's parser first, so no row is written that could not be read.
        const row = othersRow.parse({ others: event.payload.deliveries.length - 1 });
        await tx.exec("INSERT INTO message_others (message, others) VALUES (?, ?)", [event.stream.id, row.others]);
        return;
      }
      default:
        unreachable(event.type);
    }
  },
};

/** How many others `message` went to besides one recipient, or nothing for a message not stored. */
export async function readMessageOthers(
  tx: Pick<StorageTransaction, "query">,
  message: MessageId,
): Promise<number | undefined> {
  const [row] = await tx.query("SELECT others FROM message_others WHERE message = ?", [message]);
  return row === undefined ? undefined : othersRow.parse(row).others;
}
