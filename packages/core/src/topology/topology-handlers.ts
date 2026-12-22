import type { Handler } from "../handler/handler.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import { type ApplyTopology, Topology, type TopologyError, topologyError } from "./topology.ts";
import { applyPositionVersions, bindFirstOwner, createPositions } from "./topology-policies.ts";

// Thin: declare the topology's stream and its role bindings, load both and
// ask the topology to decide, the bindings telling it who owns it. The
// kernel appends what it returns, then, in the same transaction, creates the
// positions the apply adds, binds the first owner of a first apply and carries
// the positions it keeps to its version, through the policies, in that order.

export const applyTopology: Handler<ApplyTopology, TopologyError> = {
  name: "ApplyTopology",
  error: topologyError,
  streams: (command) => ({
    reads: [Topology.stream(command.topology), RoleBindings.stream(command.topology)],
    writes: [Topology.stream(command.topology)],
  }),
  async decide(models, command, context) {
    const { model: topology } = await models.load(Topology, command.topology);
    const { model: bindings } = await models.load(RoleBindings, command.topology);
    return topology.apply(command, bindings, context);
  },
  policies: [createPositions, bindFirstOwner, applyPositionVersions],
};
