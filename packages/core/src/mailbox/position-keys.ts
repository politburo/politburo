import { load } from "../model/model.ts";
import { Position } from "../position/position.ts";
import type { PositionId } from "../position-id/position-id.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import type { PositionKey } from "../topology-document/topology-names.ts";

// One cache per authorised read. A retired position keeps its own key,
// even when a new position has since taken the same name.
export function positionKeys(tx: StorageTransaction) {
  const keys = new Map<PositionId, PositionKey>();
  return async (id: PositionId | undefined): Promise<{ readonly key?: PositionKey }> => {
    if (id === undefined) return {};
    let key = keys.get(id);
    if (key === undefined) {
      const { state } = (await load(tx, Position, id)).model;
      if (state.status === "absent") throw new Error("Missing mail position");
      key = state.key;
      keys.set(id, key);
    }
    return { key };
  };
}
