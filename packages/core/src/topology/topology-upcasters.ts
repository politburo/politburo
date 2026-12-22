import type { NewEvent } from "../event/event.ts";
import type { GrantSet } from "../grant-set/grant-set.ts";
import type { NormalisedTopology } from "../topology-document/topology-document.ts";
import type { Applier, PositionIdEntry, TopologyAppliedPayload } from "./topology.ts";

// The released versions of the Topology model's events that the code no
// longer writes, and a pure function from each to the next. The model's
// `events` schema reads every released version and applies these in turn, so
// the fold, the policies and every reader of a stored outcome see only the
// current version. An upcaster never invents a fact the older event did not
// record. A value that follows from what the older version alone could record
// is that fact read in the new terms: version 1 was written only by a first
// apply, so its keys were all added.

/** `TopologyApplied` as version 1 recorded it: no keys added or kept, since only a first apply wrote it. */
export type TopologyAppliedV1Payload = {
  readonly version: number;
  readonly document: NormalisedTopology;
  readonly grants: GrantSet;
  readonly positions: readonly PositionIdEntry[];
  readonly appliedBy: Applier;
};

export type TopologyAppliedV1 = NewEvent<"TopologyApplied", 1, TopologyAppliedV1Payload>;

/**
 * A version 1 apply as version 2. Version 1 was written only by a first
 * apply, which re-apply refused to go past, so every key it gave an id was
 * added and none was kept: that is what the event recorded, read in the new
 * terms, not a fact made up for it.
 */
export function upcastTopologyAppliedV1(payload: TopologyAppliedV1Payload): TopologyAppliedPayload {
  return {
    version: payload.version,
    document: payload.document,
    grants: payload.grants,
    positions: payload.positions,
    added: payload.positions.map((entry) => entry.key),
    kept: [],
    appliedBy: payload.appliedBy,
  };
}
