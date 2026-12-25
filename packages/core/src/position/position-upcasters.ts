import type { EnrolmentCodeId } from "../enrolment-code-id/enrolment-code-id.ts";
import type { NewEvent } from "../event/event.ts";
import type { PositionDrainAppliedPayload, SessionBoundPayload } from "./position.ts";

// The released versions of the Position model's events that the code no
// longer writes, and a pure function from each to the next. The model's
// `events` schema reads every released version and applies these in turn, so
// the fold, the policies and every reader of a stored outcome see only the
// current version of each event. An upcaster never invents a fact the older
// event did not record: what it lacks stays absent.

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
export function upcastSessionBoundV2(payload: SessionBoundV2Payload): SessionBoundPayload {
  const boundBy = { kind: "enrolment_code", id: payload.enrolmentCode } as const;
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
