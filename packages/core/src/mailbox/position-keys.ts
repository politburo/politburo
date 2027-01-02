import { load } from "../model/model.ts";
import { Position } from "../position/position.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import { Topology } from "../topology/topology.ts";
import type { PositionKey, RoleName, TopologyName } from "../topology-document/topology-names.ts";

export type MailPosition = {
  readonly key?: PositionKey;
  readonly currentSenderRole?: { readonly name: string; readonly index: number };
};

// A key survives retirement. Only a sender, never a recipient, can supply
// a current role. Cache both allowed and denied lookups within this read.
export function positionKeys(tx: StorageTransaction, viewer: string, visibleSenders?: Map<PositionId, number>) {
  const positions = new Map<
    PositionId,
    { key: PositionKey; bound?: { topology: TopologyName; role: RoleName; generation: number } }
  >();
  const orders = new Map<TopologyName, Map<RoleName, number>>();
  async function roles(topology: TopologyName) {
    const order = new Map<RoleName, number>();
    const { model } = await load(tx, RoleBindings, topology);
    if (!model.mayManage(viewer)) return order;
    const { state } = (await load(tx, Topology, topology)).model;
    if (state.status === "applied") {
      state.document.roles.forEach(({ name }, index) => {
        order.set(name, index);
      });
    }
    return order;
  }
  return async (id: PositionId | undefined, sendingTopology?: TopologyName): Promise<MailPosition> => {
    if (id === undefined) return {};
    let position = positions.get(id);
    if (!position) {
      const { state } = (await load(tx, Position, id)).model;
      if (state.status === "absent") throw new Error("Missing mail position");
      position =
        state.status === "bound"
          ? {
              key: state.key,
              bound: { topology: state.topology, role: state.role, generation: state.session.generation },
            }
          : { key: state.key };
      positions.set(id, position);
    }
    const { key, bound } = position;
    if (!bound || bound.topology !== sendingTopology) return { key };
    let order = orders.get(sendingTopology);
    if (!order) {
      order = await roles(sendingTopology);
      orders.set(sendingTopology, order);
    }
    const index = order.get(bound.role);
    if (index === undefined) return { key };
    visibleSenders?.set(id, bound.generation);
    return { key, currentSenderRole: { name: bound.role, index } };
  };
}
