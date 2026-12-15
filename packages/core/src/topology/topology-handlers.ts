import type { Handler } from "../handler/handler.ts";
import { type ApplyTopology, Topology, type TopologyError, topologyError } from "./topology.ts";

// Thin: declare the one stream, load the topology and ask it to decide. The
// kernel appends what it returns. Creating the positions it names is the
// Position package's policy, which reads the event this appends.

export const applyTopology: Handler<ApplyTopology, TopologyError> = {
  name: "ApplyTopology",
  error: topologyError,
  streams: (command) => ({ reads: [Topology.stream(command.topology)], writes: [Topology.stream(command.topology)] }),
  async decide(models, command, context) {
    const { model: topology } = await models.load(Topology, command.topology);
    return topology.apply(command, context);
  },
};
