import { z } from "zod";
import { Delivery, type ReturnDelivery, type ReturnError } from "../delivery/delivery.ts";
import type { DeliveryId } from "../delivery-id/delivery-id.ts";
import { clearDue } from "../due/due.ts";
import { type CommandId, commandId, type StoredEvent } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import { type Handler, handle } from "../handler/handler.ts";
import type { Host } from "../host/host.ts";
import { countGoingBack, INBOX_PAGE_MAX, readGoingBack } from "../inbox/inbox.ts";
import type { MessageSender } from "../message-party/message-party.ts";
import { load, parseEvent } from "../model/model.ts";
import { Position } from "../position/position.ts";
import type { PositionId } from "../position-id/position-id.ts";
import type { StorageTransaction } from "../storage/storage.ts";

// Once a position's drain ends, the mail no session of it acked receipt of
// goes back to its senders (23 Dec 2026, #259): a delivery handed over and
// not acked is returned too, since nobody said they had it. Mail a session
// acked receipt of stays where it is, its sender's to follow up. A position
// an apply retired with no session bound gives its mail back too, as
// `no_session` (24 Dec 2026, #259). Each return is a command of its own on
// the delivery's stream, as each handover is.

const returnError: z.ZodType<ReturnError> = z.strictObject({ code: z.literal("delivery_already_returned") });

/** A return as the operation asks for it: the reason is the handler's to read. */
type ReturnUncollected = Omit<ReturnDelivery, "reason">;

// The reason is read from the position in the command's own transaction, so a
// return finished by an owner's end after a hand-over gives the hand-over's.
// A position not retired returns nothing: the operation reads that first, and
// nothing undoes a retirement, so meeting one here is a bug.
const returnHandler: Handler<ReturnUncollected, ReturnError> = {
  name: "ReturnDelivery",
  error: returnError,
  streams: (command) => ({
    reads: [Position.stream(command.position), Delivery.stream(command.delivery)],
    writes: [Delivery.stream(command.delivery)],
  }),
  async decide(models, command, context) {
    const { model: position } = await models.load(Position, command.position);
    const reason = position.returnReason();
    if (reason === undefined) {
      throw new Error(`Delivery ${command.delivery} is returned, but position ${command.position} is not retired`);
    }
    const { model: delivery } = await models.load(Delivery, command.delivery);
    return delivery.returnToSender({ ...command, reason }, context);
  },
};

/**
 * Return to their senders the deliveries in `position`'s mailbox that no
 * session acked receipt of, once it has retired, by its drain's end or by
 * an apply with no session bound; before then it returns nothing. The mailbox is read in a
 * transaction of its own, then each delivery is returned by a command of its
 * own with an id from the call context.
 *
 * It is safe to run again: a delivery returned is no longer read as the
 * mailbox's, and one another run returned between the read and its command
 * is passed over. A run that gets through every delivery takes away the
 * position's mark that its returns are due (`due`, kind `returns`), in a
 * transaction of its own, so a run cut off partway leaves the mark and the
 * rest for the next run: the alarm's `runDue` makes one, and so does an
 * owner's end of the drain, run again or refused as already done, and the
 * apply that retired it, sent again; a session's hand-over over HTTP does
 * not, since its token stops first.
 * Once each return has committed, it tells the host's notify that the
 * sender's position has mail, a person being never notified, as a send does
 * for its recipient; a run again tells them again, a notice being a hint.
 * Gives the deliveries it returned.
 */
export async function returnUncollected(
  host: Pick<Host, "storage" | "notify">,
  call: { readonly position: PositionId; readonly context: CallContext },
): Promise<readonly DeliveryId[]> {
  const { position, context } = call;
  const uncollected = await host.storage.transaction((tx) => readUncollected(tx, position));
  const returned: DeliveryId[] = [];
  for (const delivery of uncollected) {
    const handled = await handle(host.storage, {
      handler: returnHandler,
      command: { commandId: newCommandId(context), delivery, position },
      context,
    });
    if (!handled.ok) continue;
    returned.push(delivery);
    // After the return's commit, as a send tells its recipient, so a sender's
    // held receive ends and its next answer carries the return (#259). After
    // every return, not once per sender: the first notice ends the hold the
    // sender had, and a hold it takes again before a later return commits
    // would hear nothing of that return until its limit.
    const sender = senderOf(handled.value);
    if (sender.kind === "position") await host.notify.mailWaiting(sender.position);
  }
  await host.storage.transaction((tx) => clearDue(tx, { kind: "returns", stream: position }));
  return returned;
}

/** Whose return a stored `ReturnDelivery` outcome is: its one event, `DeliveryReturned`. */
function senderOf(stored: readonly StoredEvent[]): MessageSender {
  const [only, ...more] = stored;
  if (only === undefined || more.length > 0)
    throw new Error("ReturnDelivery stored an outcome of other than one event");
  const event = parseEvent(Delivery, only);
  if (event.type !== "DeliveryReturned") throw new Error(`ReturnDelivery stored a ${event.type}`);
  return event.payload.sender;
}

/**
 * How many deliveries a retired position still holds uncollected: those a
 * return of its mail has yet to give back. None for a position not retired,
 * whose mail is not returned.
 */
export async function uncollectedAt(tx: StorageTransaction, position: PositionId): Promise<number> {
  if ((await load(tx, Position, position)).model.returnReason() === undefined) return 0;
  return countGoingBack(tx, { kind: "position", position });
}

/** The deliveries of a retired position that go back, by the inbox's one rule: none for a position not retired. */
async function readUncollected(tx: StorageTransaction, position: PositionId): Promise<readonly DeliveryId[]> {
  if ((await load(tx, Position, position)).model.returnReason() === undefined) return [];
  const mailbox = { kind: "position", position } as const;
  const found: DeliveryId[] = [];
  for (let after = 0; ; ) {
    const page = await readGoingBack(tx, { mailbox, after, limit: INBOX_PAGE_MAX });
    for (const entry of page.entries) found.push(entry.delivery);
    if (page.entries.length < INBOX_PAGE_MAX) break;
    after = page.next;
  }
  return found;
}

function newCommandId(context: CallContext): CommandId {
  const made = commandId(context.newId());
  if (!made.ok) throw new Error(`The call context gave a new id that does not parse: ${made.error.code}`);
  return made.value;
}
