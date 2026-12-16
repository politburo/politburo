import type { EnrolmentCodeId } from "../enrolment-code-id/enrolment-code-id.ts";
import type { NewEvent } from "../event/event.ts";
import type { SessionBoundPayload } from "./position.ts";

// The released versions of the Position model's events that the code no
// longer writes, and a pure function from each to the next. The model's
// `events` schema reads every released version and applies these, so the
// fold, the policies and every reader of a stored outcome see only the
// current version of each event. An upcaster never invents a fact the older
// event did not record: what it lacks stays absent.

/** `SessionBound` as version 1 recorded it: the generation and the code redeemed. */
export type SessionBoundV1Payload = {
  readonly generation: number;
  readonly enrolmentCode: EnrolmentCodeId;
};

export type SessionBoundV1 = NewEvent<"SessionBound", 1, SessionBoundV1Payload>;

/**
 * A version 1 binding as version 2. Version 1 bindings were given no charter,
 * so the result has no charter version: the key is absent, never a number.
 */
export function upcastSessionBoundV1(payload: SessionBoundV1Payload): SessionBoundPayload {
  return { generation: payload.generation, enrolmentCode: payload.enrolmentCode };
}
