import { countOutstanding } from "../inbox/inbox.ts";
import { load } from "../model/model.ts";
import { Position } from "../position/position.ts";
import type { PositionId } from "../position-id/position-id.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import type { PositionKey } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// What positions of a topology's version hold, in the caller's transaction: a
// session, from each position's own stream, and outstanding mail, from the
// inbox. A plan lists it for every position, and the operation that applies
// reads it for each key the document removes, before the command, so both
// judge a removal from one reading by one function (`removalHolds`, beside
// the topology). The topology's decision reads neither: it is given the
// positions it removes, loaded from their streams, and judges the session alone.

/**
 * What a position holds: whether a session was ever bound to it, which, since
 * nothing unbinds yet, is whether one is, and how many of its deliveries have
 * no processing ack, a receipt ack alone still holding one.
 */
export type PositionHolding = { readonly bound: boolean; readonly outstanding: number };

/** What each of `positions` holds, by key. */
export async function readHoldings(
  tx: StorageTransaction,
  positions: readonly { readonly key: PositionKey; readonly id: PositionId }[],
): Promise<ReadonlyMap<PositionKey, PositionHolding>> {
  const holdings = new Map<PositionKey, PositionHolding>();
  // One after another: calls on one storage transaction are never made together.
  for (const { key, id } of positions) {
    const { model } = await load(tx, Position, id);
    holdings.set(key, {
      bound: boundOf(model, key),
      outstanding: await countOutstanding(tx, { kind: "position", position: id }),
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
    // A draining position's key left the topology by an earlier apply, so no version since holds it.
    case "absent":
    case "draining":
    case "retired":
      throw new Error(`The version applied holds ${key}, whose position is ${status}`);
    default:
      return unreachable(status);
  }
}
