import type { EnrolmentCodeId } from "../enrolment-code-id/enrolment-code-id.ts";
import type { NewEvent } from "../event/event.ts";
import type { RoleInviteId } from "../role-invite-id/role-invite-id.ts";
import type { PositionKey, RoleName, TeamPath, TopologyName } from "../topology-document/topology-names.ts";
import type { PositionCreatedPayload, PositionDrainAppliedPayload, SessionBoundPayload } from "./position.ts";

// Earlier versions of the Position model's events, including a version still
// written while a newer reader ships. Each has a pure function to the next. The model's
// `events` schema reads every released version and applies these in turn, so
// the fold, the policies and every reader of a stored outcome see only the
// current version of each event. An upcaster never invents a fact the older
// event did not record: what it lacks stays absent.

/** `PositionCreated` as version 1 recorded it: a position an apply created, with no origin. */
export type PositionCreatedV1Payload = {
  /** The topology whose apply created the position. */
  readonly topology: TopologyName;
  /** The version of the topology that apply made. */
  readonly topologyVersion: number;
  readonly key: PositionKey;
  /** The team the position sits in and the role it holds there: its one membership, until memberships are a list. */
  readonly team: TeamPath;
  readonly role: RoleName;
};

export type PositionCreatedV1 = NewEvent<"PositionCreated", 1, PositionCreatedV1Payload>;

/**
 * A version 1 creation as version 2. Every position before version 2 was
 * created by an apply, the one way there was, which is the origin it gives.
 */
export function upcastPositionCreatedV1(payload: PositionCreatedV1Payload): PositionCreatedPayload {
  return {
    topology: payload.topology,
    topologyVersion: payload.topologyVersion,
    key: payload.key,
    team: payload.team,
    role: payload.role,
    origin: { kind: "apply" },
  };
}

/** `SessionBound` as version 1 recorded it: the generation and the code redeemed. */
export type SessionBoundV1Payload = {
  readonly generation: number;
  readonly enrolmentCode: EnrolmentCodeId;
};

export type SessionBoundV1 = NewEvent<"SessionBound", 1, SessionBoundV1Payload>;

/** `SessionBound` as version 2 recorded it: the generation, the code redeemed and the charter version given. */
export type SessionBoundV2Payload = {
  readonly generation: number;
  readonly enrolmentCode: EnrolmentCodeId;
  /** Absent only from a version 1 binding read as version 2, which was given no charter. */
  readonly charterVersion?: number;
};

export type SessionBoundV2 = NewEvent<"SessionBound", 2, SessionBoundV2Payload>;

/**
 * A version 1 binding as version 2. Version 1 bindings were given no charter,
 * so the result has no charter version: the key is absent, never a number.
 */
export function upcastSessionBoundV1(payload: SessionBoundV1Payload): SessionBoundV2Payload {
  return { generation: payload.generation, enrolmentCode: payload.enrolmentCode };
}

/**
 * A version 2 binding as version 3. Every binding before version 3 was made
 * by redeeming an enrolment code, the one way there was, so the code it
 * recorded is what bound it. A charter version it lacks stays absent.
 */
export function upcastSessionBoundV2(payload: SessionBoundV2Payload): SessionBoundV3Payload {
  const boundBy = { kind: "enrolment_code", id: payload.enrolmentCode } as const;
  return payload.charterVersion === undefined
    ? { generation: payload.generation, boundBy }
    : { generation: payload.generation, boundBy, charterVersion: payload.charterVersion };
}

/** `SessionBound` as version 3 recorded it: bound by an enrolment code or a role invite, never a standing invite. */
export type SessionBoundV3Payload = {
  readonly generation: number;
  readonly boundBy:
    | { readonly kind: "enrolment_code"; readonly id: EnrolmentCodeId }
    | { readonly kind: "role_invite"; readonly id: RoleInviteId };
  /** Absent only from a version 1 binding read as version 3, which was given no charter. */
  readonly charterVersion?: number;
};

export type SessionBoundV3 = NewEvent<"SessionBound", 3, SessionBoundV3Payload>;

/**
 * A version 3 binding as version 4. Version 4 only widens what bound a
 * session with the standing invite, which version 3 could not name, so every
 * field is copied as it stands, and a charter version it lacks stays absent.
 */
export function upcastSessionBoundV3(payload: SessionBoundV3Payload): SessionBoundPayload {
  const boundBy =
    payload.boundBy.kind === "enrolment_code"
      ? ({ kind: "enrolment_code", id: payload.boundBy.id } as const)
      : ({ kind: "role_invite", id: payload.boundBy.id } as const);
  return payload.charterVersion === undefined
    ? { generation: payload.generation, boundBy }
    : { generation: payload.generation, boundBy, charterVersion: payload.charterVersion };
}

/** `PositionDrainApplied` as version 1 recorded it: the topology version and the session's generation. */
export type PositionDrainAppliedV1Payload = {
  readonly topologyVersion: number;
  readonly generation: number;
};

export type PositionDrainAppliedV1 = NewEvent<"PositionDrainApplied", 1, PositionDrainAppliedV1Payload>;

/**
 * A version 1 drain as version 2. Version 1 could hold no limit, so the
 * result has no `drainEndsBy`: the key is absent, as for a drain given none.
 */
export function upcastPositionDrainAppliedV1(payload: PositionDrainAppliedV1Payload): PositionDrainAppliedPayload {
  return { topologyVersion: payload.topologyVersion, generation: payload.generation };
}

/** Version 1 records only the topology version that removed the key. */
export type PositionRetiredV1Payload = { readonly topologyVersion: number };
export type PositionRetiredV1 = NewEvent<"PositionRetired", 1, PositionRetiredV1Payload>;

/** A marker for the fold alone. No stored version may contain it. */
export type EarlierRetirement = {
  readonly topologyVersion: number;
  readonly ended: { readonly by: "earlier" };
};

/** Only the preceding stream distinguishes an apply from a drain and tells how the drain ended. */
export function upcastPositionRetiredV1(payload: PositionRetiredV1Payload): EarlierRetirement {
  return { topologyVersion: payload.topologyVersion, ended: { by: "earlier" } };
}
