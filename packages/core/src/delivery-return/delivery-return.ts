import { z } from "zod";
import { Delivery, type ReturnDelivery, type ReturnError, type ReturnReason } from "../delivery/delivery.ts";
import type { DeliveryId } from "../delivery-id/delivery-id.ts";
import { type CommandId, commandId } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import { type Handler, handle } from "../handler/handler.ts";
import type { Host } from "../host/host.ts";
import { INBOX_PAGE_MAX, readOutstanding } from "../inbox/inbox.ts";
import { load } from "../model/model.ts";
import { type DrainEndedBy, Position } from "../position/position.ts";
import type { PositionId } from "../position-id/position-id.ts";

// Once a position's drain ends, the mail no session of it acked receipt of
// goes back to its senders (23 Dec 2026, #259): a delivery handed over and
// not acked is returned too, since nobody said they had it. Mail a session
// acked receipt of stays where it is, its sender's to follow up. Each return
// is a command of its own on the delivery's stream, as each handover is.

/** The reason a return gives for each way a drain ends. */
const REASONS: { readonly [Ended in DrainEndedBy]: ReturnReason } = {
  hand_over: "hand_over",
  owner: "owner_ended",
};

const returnError: z.ZodType<ReturnError> = z.strictObject({ code: z.literal("delivery_already_returned") });

// The reason is read from the position in the command's own transaction, so a
// return finished by an owner's end after a hand-over gives the hand-over's.
// A position whose drain has not ended returns nothing: the operation reads
// that first, and nothing undoes a drain's end, so meeting one here is a bug.
const returnHandler: Handler<ReturnDelivery, ReturnError> = {
  name: "ReturnDelivery",
  error: returnError,
  streams: (command) => ({
    reads: [Position.stream(command.position), Delivery.stream(command.delivery)],
    writes: [Delivery.stream(command.delivery)],
  }),
  async decide(models, command, context) {
    const { model: position } = await models.load(Position, command.position);
    const ended = position.drainEnd();
    if (ended === undefined || REASONS[ended] !== command.reason) {
      throw new Error(
        `Delivery ${command.delivery} is returned as ${command.reason}, which position ${command.position}'s drain did not end by`,
      );
    }
    const { model: delivery } = await models.load(Delivery, command.delivery);
    return delivery.returnToSender(command, context);
  },
};

/**
 * Return to their senders the deliveries in `position`'s mailbox that no
 * session acked receipt of, once its drain has ended; before then, or for a
 * position an apply retired, it returns nothing. The mailbox is read in a
 * transaction of its own, then each delivery is returned by a command of its
 * own with an id from the call context.
 *
 * It is safe to run again: a delivery returned is no longer read as the
 * mailbox's, and one another run returned between the read and its command
 * is passed over. A run cut off partway leaves the rest for the next run: an
 * owner's end of the drain, run again or refused as already done, makes one,
 * and a session's hand-over over HTTP does not, since its token stops first.
 * Gives the deliveries it returned.
 */
export async function returnUncollected(
  host: Pick<Host, "storage">,
  call: { readonly position: PositionId; readonly context: CallContext },
): Promise<readonly DeliveryId[]> {
  const { position, context } = call;
  const read = await host.storage.transaction(async (tx) => {
    const ended = (await load(tx, Position, position)).model.drainEnd();
    if (ended === undefined) return undefined;
    const mailbox = { kind: "position", position } as const;
    const uncollected: DeliveryId[] = [];
    for (let after = 0; ; ) {
      const page = await readOutstanding(tx, { mailbox, after, limit: INBOX_PAGE_MAX });
      for (const entry of page.entries) {
        if (entry.state === "created" || entry.state === "handed_over") uncollected.push(entry.delivery);
      }
      if (page.entries.length < INBOX_PAGE_MAX) break;
      after = page.next;
    }
    return { reason: REASONS[ended], uncollected };
  });
  if (read === undefined) return [];
  const returned: DeliveryId[] = [];
  for (const delivery of read.uncollected) {
    const handled = await handle(host.storage, {
      handler: returnHandler,
      command: { commandId: newCommandId(context), delivery, position, reason: read.reason },
      context,
    });
    if (handled.ok) returned.push(delivery);
  }
  return returned;
}

function newCommandId(context: CallContext): CommandId {
  const made = commandId(context.newId());
  if (!made.ok) throw new Error(`The call context gave a new id that does not parse: ${made.error.code}`);
  return made.value;
}
