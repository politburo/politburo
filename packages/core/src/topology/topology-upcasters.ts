import type { NewEvent } from "../event/event.ts";
import type { GrantSet } from "../grant-set/grant-set.ts";
import type { RecordedPerson } from "../identity/identity.ts";
import type { NormalisedTopology } from "../topology-document/topology-document.ts";
import type { PositionKey } from "../topology-document/topology-names.ts";
import type { PositionIdEntry, TopologyAppliedPayload, TopologyAppliedV7Payload } from "./topology.ts";

// The released versions of the Topology model's events that the code no
// longer writes, and a pure function from each to the next. The model's
// `events` schema reads every released version and applies these in turn, so
// the fold, the policies and every reader of a stored outcome see only the
// current version. An upcaster never invents a fact the older event did not
// record. A value that follows from what the older version alone could record
// is that fact read in the new terms: version 1 was written only by a first
// apply, so its keys were all added, version 2 only by an apply that refused
// a key removed, so it retired none, version 3 only by an apply that could
// not terminate a position, so it terminated none, and version 4 only by an
// apply that could not limit a drain, so it records no drain's end.

/** `TopologyApplied` as version 1 recorded it: no keys added or kept, since only a first apply wrote it. */
export type TopologyAppliedV1Payload = {
  readonly version: number;
  readonly document: NormalisedTopology;
  readonly grants: GrantSet;
  readonly positions: readonly PositionIdEntry[];
  readonly appliedBy: RecordedPerson;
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
  readonly appliedBy: RecordedPerson;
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
  readonly appliedBy: RecordedPerson;
};

export type TopologyAppliedV3 = NewEvent<"TopologyApplied", 3, TopologyAppliedV3Payload>;

/**
 * `TopologyApplied` as version 4 recorded it: the keys terminated, and no
 * drain's end, since no apply could limit a drain before version 5.
 */
export type TopologyAppliedV4Payload = {
  readonly version: number;
  readonly document: NormalisedTopology;
  readonly grants: GrantSet;
  readonly positions: readonly PositionIdEntry[];
  readonly added: readonly PositionKey[];
  readonly kept: readonly PositionKey[];
  readonly retired: readonly PositionIdEntry[];
  readonly terminated: readonly PositionKey[];
  readonly appliedBy: RecordedPerson;
};

export type TopologyAppliedV4 = NewEvent<"TopologyApplied", 4, TopologyAppliedV4Payload>;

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
export function upcastTopologyAppliedV3(payload: TopologyAppliedV3Payload): TopologyAppliedV4Payload {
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

/**
 * A version 4 apply as version 5. No apply that wrote version 4 could limit
 * its drains: the apply took no limit, so each drain it began runs until it
 * is handed over or ended. The result has no `drainEndsBy`: the key is
 * absent, as for an apply given no limit, never a time made up for it.
 */
export function upcastTopologyAppliedV4(payload: TopologyAppliedV4Payload): TopologyAppliedV5Payload {
  return {
    version: payload.version,
    document: payload.document,
    grants: payload.grants,
    positions: payload.positions,
    added: payload.added,
    kept: payload.kept,
    retired: payload.retired,
    terminated: payload.terminated,
    appliedBy: payload.appliedBy,
  };
}

/** The payload of a version 5 apply: version 6's, from before a topology could set limits. */
export type TopologyAppliedV5Payload = TopologyAppliedPayload;

/**
 * A version 5 apply as version 6. No apply that wrote version 5 could set
 * limits, and its stored document was refused a key for them, so the
 * document is version 6's as it stands: one without `limits` or
 * `teamLimits`, whose positions the send holds to the defaults.
 */
export function upcastTopologyAppliedV5(payload: TopologyAppliedV5Payload): TopologyAppliedPayload {
  return {
    version: payload.version,
    document: payload.document,
    grants: payload.grants,
    positions: payload.positions,
    added: payload.added,
    kept: payload.kept,
    retired: payload.retired,
    terminated: payload.terminated,
    appliedBy: payload.appliedBy,
    ...(payload.drainEndsBy === undefined ? {} : { drainEndsBy: payload.drainEndsBy }),
  };
}

// No file through version 6 could have a group, keep its positions or retire it.
export function upcastTopologyAppliedV6(payload: TopologyAppliedPayload): TopologyAppliedV7Payload {
  return { ...payload, groups: [], groupsRetired: [] };
}
