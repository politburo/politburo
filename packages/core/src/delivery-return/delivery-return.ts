import { z } from "zod";
import { collectionExpired, Delivery, type ReturnDelivery, type ReturnError } from "../delivery/delivery.ts";
import { countDeliveries } from "../delivery/delivery-counts.ts";
import type { DeliveryId } from "../delivery-id/delivery-id.ts";
import { clearDue, collectionDueAt, DUE_RETRY, markDueUnlessMarked, postponeDue } from "../due/due.ts";
import { type CommandId, commandId, type StoredEvent } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import { type Handler, handle } from "../handler/handler.ts";
import type { Host } from "../host/host.ts";
import { countGoingBack, type GoingBack, INBOX_PAGE_MAX, readGoingBack } from "../inbox/inbox.ts";
import { type MessageSender, storedPositionId } from "../message-party/message-party.ts";
import { load, parseEvent } from "../model/model.ts";
import { Position } from "../position/position.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { ok } from "../result/result.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import { addDuration, type Instant } from "../time/time.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// A group session retiring its position leaves no successor. All unfinished
// mail goes back, including deliveries it took but did not finish (#586).
// Once a numbered position's drain ends, the position's mail no session of it acked
// receipt of goes back to its senders (23 Dec 2026, #259): a delivery handed
// over and not acked is returned too, since nobody said they had it. A
// position's mail a session acked receipt of stays where it is, its sender's
// to follow up. Mail to one session goes back once a later session is bound,
// or once the drain ends, whether or not that session acked receipt, since no
// later session can take it (26 Dec 2026, #360, part 4). A position an apply
// retired with no session bound gives its mail back too, as `no_session` (24
// Dec 2026, #259). Each return is a command of its own on the delivery's
// stream, as each handover is.

const returnError: z.ZodType<ReturnError> = z.strictObject({ code: z.literal("delivery_already_returned") });

/** A return as the operation asks for it: the reason is the handler's to read. */
type ReturnUncollected = Omit<ReturnDelivery, "reason" | "groupGeneration"> & { readonly limited: boolean };

// The reason is read from the position in the command's own transaction, so a
// return finished by an owner's end after a hand-over gives the hand-over's,
// and for each delivery from the recipient it was for (#360, part 4): a
// position's mail by how the position retired, one session's by how that
// session ended, replaced by a later binding or holding the position to the
// end of its drain. The operations read only mail whose recipient ended, and
// nothing undoes a retirement or a replacement, so a recipient met here that
// has not ended is a bug, and so is a delivery never created.
const returnHandler: Handler<ReturnUncollected, ReturnError> = {
  name: "ReturnDelivery",
  error: returnError,
  streams: (command) => ({
    reads: [Position.stream(command.position), Delivery.stream(command.delivery)],
    writes: [Delivery.stream(command.delivery)],
  }),
  async decide(models, command, context) {
    const { model: position } = await models.load(Position, command.position);
    const { model: delivery } = await models.load(Delivery, command.delivery);
    const reason = endedBy({ position, delivery, command });
    const { state } = position;
    const group =
      state.status === "retired" && state.origin.kind === "join" && state.retiredBy !== "apply"
        ? { groupGeneration: state.lastGeneration }
        : {};
    return delivery.returnToSender({ ...command, reason, ...group }, context);
  },
  // A return frees the place the delivery took among its pair's mail not taken.
  async writeIndexes(tx, { command, events }) {
    if (command.limited) await clearDue(tx, { kind: "collection", stream: command.delivery });
    await countDeliveries(tx, events, "append");
  },
};

// The discovery read supplies only the immutable recipient. A receipt or
// another return may win before the command, so judge again under handle.
const expireHandler: Handler<ReturnUncollected, ReturnError> = {
  ...returnHandler,
  name: "ExpireCollection",
  async decide(models, command, context) {
    const { model: delivery } = await models.load(Delivery, command.delivery);
    const { state } = delivery;
    if (state.status === "returned" || !collectionExpired(state, context.now)) return ok([]);
    const { model: position } = await models.load(Position, command.position);
    if (position.state.status === "absent") throw new Error("Expired delivery has no position");
    const generation = position.state.origin.kind === "join" ? lastBound(position) : undefined;
    return delivery.returnToSender(
      {
        ...command,
        reason: "collection_expired",
        ...(generation === undefined ? {} : { groupGeneration: generation }),
      },
      context,
    );
  },
};

/** Finish overdue mail even when the alarm is late. A stale mark cannot undo a receipt. */
export async function expireCollection(
  host: Pick<Host, "storage"> & Partial<Pick<Host, "notify">>,
  { delivery, context }: { readonly delivery: DeliveryId; readonly context: CallContext },
): Promise<void> {
  const position = await host.storage.transaction(async (tx) => {
    const { state } = (await load(tx, Delivery, delivery)).model;
    const work = { kind: "collection", stream: delivery } as const;
    if ((state.status !== "created" && state.status !== "handed_over") || state.collectBy === undefined) {
      await clearDue(tx, work);
      return undefined;
    }
    if (context.now <= state.collectBy) {
      await postponeDue(tx, {
        due: { kind: "collection", delivery, at: context.now },
        until: collectionDueAt(state.collectBy),
      });
      return undefined;
    }
    if (state.recipient.kind === "person") throw new Error("Personal mail has a collection limit");
    return state.recipient.position;
  });
  if (position === undefined) return;
  const handled = await handle(host.storage, {
    handler: expireHandler,
    command: { commandId: newCommandId(context), delivery, position, limited: true },
    context,
  });
  if (!handled.ok || handled.value.length === 0) return;
  const sender = senderOf(handled.value);
  if (sender.kind === "position") await host.notify?.mailWaiting(sender.position);
}

/** How the recipient of `delivery` ended, which a return of it gives as its reason. */
function endedBy(read: {
  readonly position: Position;
  readonly delivery: Delivery;
  readonly command: ReturnUncollected;
}): ReturnDelivery["reason"] {
  const { position, delivery, command } = read;
  const { state } = delivery;
  if (state.status === "absent") {
    throw new Error(`Delivery ${command.delivery} is returned, but was never created`);
  }
  const { recipient } = state;
  const notEnded = new Error(
    `Delivery ${command.delivery} is returned, but its recipient in position ${command.position} has not ended`,
  );
  switch (recipient.kind) {
    // A person's mail is never returned: the delivery decides that it is in another mailbox.
    case "person":
    case "position": {
      const reason = position.returnReason();
      if (reason === undefined) throw notEnded;
      return reason;
    }
    case "session": {
      const standing = position.standing(recipient.generation);
      switch (standing) {
        case "replaced":
          return "session_replaced";
        case "retired": {
          const reason = position.returnReason();
          if (reason === undefined) throw notEnded;
          return reason;
        }
        case "current":
        case "unbound":
          throw notEnded;
        default:
          return unreachable(standing);
      }
    }
    default:
      return unreachable(recipient);
  }
}

/**
 * At retirement return all unfinished mail for a group or a named session,
 * and all uncollected mail for a numbered position. The mailbox is read in a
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
  const returned = await returnEach(host, { position, deliveries: uncollected, context });
  await host.storage.transaction((tx) => clearDue(tx, { kind: "returns", stream: position }));
  return returned;
}

// One command each, with an id from the call context, passing over a delivery
// another run returned between the read and its command.
async function returnEach(
  host: Pick<Host, "storage" | "notify">,
  call: { readonly position: PositionId; readonly deliveries: readonly Returning[]; readonly context: CallContext },
): Promise<readonly DeliveryId[]> {
  const { position, deliveries, context } = call;
  const returned: DeliveryId[] = [];
  for (const { delivery, limited } of deliveries) {
    const handled = await handle(host.storage, {
      handler: returnHandler,
      command: { commandId: newCommandId(context), delivery, position, limited },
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

/** A group has no successor to finish the mail its session took. */
async function retirement(tx: StorageTransaction, position: PositionId): Promise<GoingBack | undefined> {
  const { model } = await load(tx, Position, position);
  if (model.state.status !== "retired" || model.returnReason() === undefined) return undefined;
  return { kind: model.state.origin.kind === "join" ? "group_ended" : "position_ended", position };
}

/**
 * How many deliveries a retired position still holds uncollected: those a
 * return of its mail has yet to give back. None for a position not retired,
 * whose mail is not returned.
 */
export async function uncollectedAt(tx: StorageTransaction, position: PositionId): Promise<number> {
  const from = await retirement(tx, position);
  return from === undefined ? 0 : countGoingBack(tx, from);
}

/**
 * The deliveries of a retired position that go back, by the inbox's one
 * rule, those of every session it had among them (#360, part 4): none for a
 * position not retired.
 */
async function readUncollected(tx: StorageTransaction, position: PositionId): Promise<readonly Returning[]> {
  const from = await retirement(tx, position);
  return from === undefined ? [] : readAllGoingBack(tx, from);
}

type Returning = { readonly delivery: DeliveryId; readonly limited: boolean };

// Every page of what goes back at the end `from` names, in one transaction.
async function readAllGoingBack(tx: StorageTransaction, from: GoingBack): Promise<readonly Returning[]> {
  const found: Returning[] = [];
  for (let after = 0; ; ) {
    const page = await readGoingBack(tx, { from, after, limit: INBOX_PAGE_MAX });
    for (const entry of page.entries) found.push({ delivery: entry.delivery, limited: entry.collectBy !== undefined });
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

/**
 * Return to their senders the mail of `position` sent to one of its sessions
 * that a later binding replaced, as `session_replaced` (#360, part 4): the
 * work of the position's `session_returns` mark, which the binding wrote.
 * The mail below the generation bound last is read in a transaction of its
 * own, then each delivery is returned by a command of its own, as
 * {@link returnUncollected} returns, and passed over when another run
 * returned it first.
 *
 * The mark is taken away only in a transaction that first looks again for
 * open mail sent to a generation below the one bound last, whether that
 * session still holds the position or the position has since retired: a
 * binding between the read and that look leaves its replaced session's mail
 * open, and its own mark found this one there and wrote nothing, so the look
 * finds that mail and moves the mark {@link DUE_RETRY} on for the next run.
 * The last session of a retired position is the drain's to return, by the
 * position's own `returns` mark, so a hand-over before this run leaves
 * nothing more for it. Safe to run again, and late: a run that finds nothing
 * takes the mark away. Gives the deliveries it returned.
 */
export async function returnReplacedSessionMail(
  host: Pick<Host, "storage" | "notify">,
  call: { readonly position: PositionId; readonly context: CallContext },
): Promise<readonly DeliveryId[]> {
  const { position, context } = call;
  const replaced = await host.storage.transaction(async (tx) => {
    const below = lastBound((await load(tx, Position, position)).model);
    return below === undefined ? [] : readAllGoingBack(tx, { kind: "sessions_before", position, generation: below });
  });
  const returned = await returnEach(host, { position, deliveries: replaced, context });
  await host.storage.transaction(async (tx) => {
    const below = lastBound((await load(tx, Position, position)).model);
    const left =
      below === undefined ? 0 : await countGoingBack(tx, { kind: "sessions_before", position, generation: below });
    const work = { kind: "session_returns", stream: position } as const;
    if (left === 0) await clearDue(tx, work);
    else
      await postponeDue(tx, {
        due: { kind: "session_returns", position, at: context.now },
        until: addDuration(context.now, DUE_RETRY),
      });
  });
  return returned;
}

/**
 * The generation of the session bound last to `position`, whether it holds
 * the position now or held it when the position retired; none for a position
 * never bound, or one an apply retired with none bound.
 */
function lastBound(position: Position): number | undefined {
  const { state } = position;
  switch (state.status) {
    case "absent":
    case "created":
      return undefined;
    case "bound":
    case "draining":
      return state.session.generation;
    case "retired":
      return state.retiredBy === "apply" ? undefined : state.lastGeneration;
    default:
      return unreachable(state);
  }
}

/**
 * Marks, in a binding's own transaction, that the mail its earlier sessions
 * left open is due to go back (`due`, kind `session_returns`, due at once),
 * for each `SessionBound` among `events` whose position holds open mail sent
 * to a generation below the one bound (#360, part 4). A mark already there is
 * kept: one run returns all of it. A binding with no such mail marks nothing,
 * so a first binding, and every binding of a position no session's mail has
 * reached, costs no alarm. Report-in, a standing invite's join and a role
 * invite's policy bind, and each calls it from its handler's `writeIndexes`;
 * the report-in route, which a join goes through too, asks wake for the mark
 * once the command is stored. A standing invite binds a position again, so
 * its join can find such mail (#490). A role invite's binding finds nothing
 * today, since a role invite binds only a position no session has held; the
 * call is kept for the day it binds one again, and no test can reach it
 * until then.
 */
export async function markReplacedSessionMail(
  tx: StorageTransaction,
  written: { readonly events: readonly StoredEvent[]; readonly now: Instant },
): Promise<void> {
  // One after another: calls on one storage transaction are never made together.
  for (const each of written.events) {
    if (each.stream.kind !== Position.streamKind) continue;
    const event = parseEvent(Position, each);
    if (event.type !== "SessionBound") continue;
    const position = storedPositionId.parse(each.stream.id);
    const from = { kind: "sessions_before", position, generation: event.payload.generation } as const;
    if ((await countGoingBack(tx, from)) === 0) continue;
    await markDueUnlessMarked(tx, { kind: "session_returns", position, at: written.now });
  }
}
