import { countOutstanding } from "../inbox/inbox.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { POSITION_LIST_PAGE_MAX, readPositionList } from "../position-list/position-list.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import type { PositionHolding } from "../topology/topology.ts";
import type { PositionKey, TopologyName } from "../topology-document/topology-names.ts";

// What each position of a topology's version holds, read from the query
// models in the caller's transaction: whether a session is bound, from the
// position list, and its outstanding mail, from the inbox. A plan lists it,
// and an apply judges each key it removes by it, so both read it here.

/** What each of `positions`, of `topology`, holds, by key. */
export async function readHoldings(
  tx: StorageTransaction,
  of: {
    readonly topology: TopologyName;
    readonly positions: readonly { readonly key: PositionKey; readonly id: PositionId }[];
  },
): Promise<ReadonlyMap<PositionKey, PositionHolding>> {
  const bound = await boundPositions(tx, of.topology);
  const holdings = new Map<PositionKey, PositionHolding>();
  // One after another: calls on one storage transaction are never made together.
  for (const { key, id } of of.positions) {
    holdings.set(key, {
      bound: bound.has(id),
      outstanding: await countOutstanding(tx, { kind: "position", position: id }),
    });
  }
  return holdings;
}

/** The positions of `topology` with a session bound, read from the whole position list. */
async function boundPositions(tx: StorageTransaction, topology: TopologyName): Promise<ReadonlySet<PositionId>> {
  const bound = new Set<PositionId>();
  for (let after = 0; ; ) {
    const page = await readPositionList(tx, { topology, after, limit: POSITION_LIST_PAGE_MAX });
    for (const entry of page.entries) if (entry.generation !== undefined) bound.add(entry.position);
    if (!page.more) return bound;
    after = page.next;
  }
}
