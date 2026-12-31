import { countGoingBack, countOpenToPosition } from "../inbox/inbox.ts";
import { lastHeardFrom } from "../last-heard/last-heard.ts";
import { load } from "../model/model.ts";
import { Position } from "../position/position.ts";
import type { PositionId } from "../position-id/position-id.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import type { Instant } from "../time/time.ts";
import type { PositionKey } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// What positions of a topology's version hold, in the caller's transaction: a
// session, from each position's own stream, when it was last heard from, and
// open deliveries, from the inbox. A plan lists it for every position, so an
// owner sees what removing one would drain, cut off or give back (#259). The
// topology's decision reads none of it: it is given the positions it removes,
// loaded from their streams.

/**
 * What a position holds: whether a session was ever bound to it, which, since
 * nothing unbinds yet, is whether one is, and how many of its deliveries have
 * no processing ack, a receipt ack alone still holding one.
 */
export type PositionHolding = {
  readonly bound: boolean;
  /**
   * How many of its deliveries are open, with no processing ack, those to
   * any of its sessions included (#360, part 4). The key keeps
   * the older word, since a plan's answer spreads it and the key is released (#314).
   */
  readonly outstanding: number;
  /**
   * How many of those go back to their senders if the position retires
   * (#326): its own mail no session collected, acking its receipt, and the
   * mail of any of its sessions that is not done with it (#360, part 4).
   * For a group position every unfinished delivery goes back (#587).
   */
  readonly uncollected: number;
  /**
   * When the bound session was last heard from: absent for a position with
   * no session bound, and for one whose session has made no contact since it
   * was bound, an earlier session's contact saying nothing of it.
   */
  readonly lastHeardAt?: Instant;
};

/** What each of `positions` holds, by key. */
export async function readHoldings(
  tx: StorageTransaction,
  positions: readonly { readonly key: PositionKey; readonly id: PositionId }[],
  now: Instant,
): Promise<ReadonlyMap<PositionKey, PositionHolding>> {
  const holdings = new Map<PositionKey, PositionHolding>();
  // One after another: calls on one storage transaction are never made together.
  for (const { key, id } of positions) {
    const { model } = await load(tx, Position, id);
    const bound = boundOf(model, key);
    const outstanding = await countOpenToPosition(tx, id, now);
    const uncollected =
      model.state.status === "bound" && model.state.origin.kind === "join"
        ? outstanding
        : await countGoingBack(tx, { kind: "position_ended", position: id }, now);
    const heard = model.state.status === "bound" ? await lastHeardFrom(tx, id) : undefined;
    const current = model.state.status === "bound" && heard?.generation === model.state.session.generation;
    holdings.set(key, {
      bound,
      outstanding,
      uncollected,
      ...(current && heard !== undefined ? { lastHeardAt: heard.at } : {}),
    });
  }
  return holdings;
}

/** Whether a session is bound to the position of `key`, which a version holds, so it exists and is not retired. */
function boundOf(position: Position, key: PositionKey): boolean {
  const { status } = position.state;
  switch (status) {
    case "bound":
      return true;
    case "created":
      return false;
    // A position drains only for an apply that no longer holds its key, and a
    // key added back while its earlier position drains is refused, so no
    // version since holds a draining one: only given events reach it.
    case "absent":
    case "draining":
    case "retired":
      throw new Error(`The version applied holds ${key}, whose position is ${status}`);
    default:
      return unreachable(status);
  }
}

/**
 * Whether the earlier position of each key added back drains, by key, as the
 * plan judges it. Only a key's latest earlier
 * position can (see `Topology.addedBackBy`). One retired, which a drain that
 * ended leaves too, does not; any other state is a bug elsewhere, and throws.
 */
export async function readDrains(
  tx: StorageTransaction,
  positions: readonly { readonly key: PositionKey; readonly id: PositionId }[],
): Promise<ReadonlyMap<PositionKey, boolean>> {
  const drains = new Map<PositionKey, boolean>();
  // One after another: calls on one storage transaction are never made together.
  for (const { key, id } of positions) {
    const { status } = (await load(tx, Position, id)).model.state;
    switch (status) {
      case "draining":
        drains.set(key, true);
        break;
      case "retired":
        drains.set(key, false);
        break;
      case "absent":
      case "created":
      case "bound":
        throw new Error(`A version retired ${key}, whose position is ${status}`);
      default:
        unreachable(status);
    }
  }
  return drains;
}
