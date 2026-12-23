import type { Handler } from "../handler/handler.ts";
import { readHoldings } from "../position-holdings/position-holdings.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import { normaliseTopology } from "../topology-document/topology-document.ts";
import { planHash } from "./plan-hash.ts";
import { type ApplyTopology, Topology, type TopologyError, topologyError } from "./topology.ts";
import { applyPositionVersions, bindFirstOwner, createPositions, retirePositions } from "./topology-policies.ts";

// Thin: declare the topology's stream and its role bindings, load both and
// ask the topology to decide, the bindings telling it who owns it. The
// kernel appends what it returns, then, in the same transaction, creates the
// positions the apply adds, binds the first owner of a first apply and carries
// the positions it keeps to its version and retires each key it removes,
// through the policies, in that order. What each position of the current
// version holds, a session or mail, is read from the query models, in the
// command's transaction, for the decision to judge each key removed by.
// A command that names a plan's hash is given the hash its document has on
// the current version, taken here since a digest is asynchronous and the
// decision is not.

export const applyTopology: Handler<ApplyTopology, TopologyError> = {
  name: "ApplyTopology",
  error: topologyError,
  streams: (command) => ({
    reads: [Topology.stream(command.topology), RoleBindings.stream(command.topology)],
    writes: [Topology.stream(command.topology)],
  }),
  async decide(models, command, context, tables) {
    const { model: topology } = await models.load(Topology, command.topology);
    const { model: bindings } = await models.load(RoleBindings, command.topology);
    const positions = topology.at(topology.version)?.positions ?? [];
    const holdings = await tables.read((tx) => readHoldings(tx, { topology: command.topology, positions }));
    if (command.planHash === undefined) return topology.apply(command, { bindings, context, holdings });
    const document = normaliseTopology(command.document);
    // A document that does not read has no hash: the decision refuses it first.
    if (!document.ok) return topology.apply(command, { bindings, context, holdings });
    const applied = topology.at(topology.version)?.document;
    const currentHash = await planHash({
      baseVersion: topology.version,
      ...(applied === undefined ? {} : { applied }),
      document: document.value,
    });
    return topology.apply(command, { bindings, context, holdings, currentHash });
  },
  policies: [createPositions, bindFirstOwner, applyPositionVersions, retirePositions],
};
