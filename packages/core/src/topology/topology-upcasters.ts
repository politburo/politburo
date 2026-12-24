import type { NewEvent } from "../event/event.ts";
import type { GrantSet } from "../grant-set/grant-set.ts";
import type { NormalisedTopology } from "../topology-document/topology-document.ts";
import type { PositionKey } from "../topology-document/topology-names.ts";
import type { Applier, PositionIdEntry, TopologyAppliedPayload } from "./topology.ts";

// The released versions of the Topology model's events that the code no
// longer writes, and a pure function from each to the next. The model's
// `events` schema reads every released version and applies these in turn, so
// the fold, the policies and every reader of a stored outcome see only the
// current version. An upcaster never invents a fact the older event did not
// record. A value that follows from what the older version alone could record
// is that fact read in the new terms: version 1 was written only by a first
// apply, so its keys were all added, version 2 only by an apply that refused
// a key removed, so it retired none, and version 3 only by an apply that
// could not terminate a position, so it terminated none.

/** `TopologyApplied` as version 1 recorded it: no keys added or kept, since only a first apply wrote it. */
export type TopologyAppliedV1Payload = {
  readonly version: number;
  readonly document: NormalisedTopology;
  readonly grants: GrantSet;
  readonly positions: readonly PositionIdEntry[];
  readonly appliedBy: Applier;
};

export type TopologyAppliedV1 = NewEvent<"TopologyApplied", 1, TopologyAppliedV1Payload>;

/** `TopologyApplied` as version 2 recorded it: the keys added and kept, and none retired, since no apply retired one. */
export type TopologyAppliedV2Payload = {
  readonly version: number;
  readonly document: NormalisedTopology;
  readonly grants: GrantSet;
  readonly positions: readonly PositionIdEntry[];
  readonly added: readonly PositionKey[];
  readonly kept: readonly PositionKey[];
  readonly appliedBy: Applier;
};

export type TopologyAppliedV2 = NewEvent<"TopologyApplied", 2, TopologyAppliedV2Payload>;

/**
 * `TopologyApplied` as version 3 recorded it: the keys retired, and none
 * terminated, since no apply could terminate a position before version 4.
 */
export type TopologyAppliedV3Payload = {
  readonly version: number;
  readonly document: NormalisedTopology;
  readonly grants: GrantSet;
  readonly positions: readonly PositionIdEntry[];
  readonly added: readonly PositionKey[];
  readonly kept: readonly PositionKey[];
  readonly retired: readonly PositionIdEntry[];
  readonly appliedBy: Applier;
};

export type TopologyAppliedV3 = NewEvent<"TopologyApplied", 3, TopologyAppliedV3Payload>;

/**
 * A version 1 apply as version 2. Version 1 was written only by a first
 * apply, which re-apply refused to go past, so every key it gave an id was
 * added and none was kept: that is what the event recorded, read in the new
 * terms, not a fact made up for it.
 */
export function upcastTopologyAppliedV1(payload: TopologyAppliedV1Payload): TopologyAppliedV2Payload {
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

/**
 * A version 2 apply as version 3. No apply that wrote version 2 could take a
 * key away: a first apply has no version before it, and a re-apply refused a
 * key removed as `topology_reapply_not_supported`. So every key the version
 * before held is in its map, and it retired none: an empty `retired` is what
 * the event recorded, read in the new terms, not a fact made up for it.
 */
export function upcastTopologyAppliedV2(payload: TopologyAppliedV2Payload): TopologyAppliedV3Payload {
  return {
    version: payload.version,
    document: payload.document,
    grants: payload.grants,
    positions: payload.positions,
    added: payload.added,
    kept: payload.kept,
    retired: [],
    appliedBy: payload.appliedBy,
  };
}

/**
 * A version 3 apply as version 4. No apply that wrote version 3 could
 * terminate a position: the apply took no such option, and refused to remove
 * a key whose position a session was bound to. So it terminated none: an
 * empty `terminated` is what the event recorded, read in the new terms, not a
 * fact made up for it.
 */
export function upcastTopologyAppliedV3(payload: TopologyAppliedV3Payload): TopologyAppliedPayload {
  return {
    version: payload.version,
    document: payload.document,
    grants: payload.grants,
    positions: payload.positions,
    added: payload.added,
    kept: payload.kept,
    retired: payload.retired,
    terminated: [],
    appliedBy: payload.appliedBy,
  };
}
