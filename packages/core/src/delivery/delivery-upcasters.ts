import type { NewEvent } from "../event/event.ts";
import type { ProcessingAckedPayload, ProcessingOutcome } from "./delivery.ts";

// The released versions of the Delivery model's events that the code no
// longer writes, and a pure function from each to the next. The model's
// `events` schema reads every released version and applies these in turn, so
// the fold, the policies and every reader of a stored outcome see only the
// current version of each event. An upcaster never invents a fact the older
// event did not record: what it lacks stays absent.

/** `ProcessingAcked` as version 1 recorded it: an outcome of the work, and the session's generation. */
export type ProcessingAckedV1Payload = {
  readonly outcome: ProcessingOutcome;
  readonly generation?: number;
};

export type ProcessingAckedV1 = NewEvent<"ProcessingAcked", 1, ProcessingAckedV1Payload>;

/**
 * A version 1 processing ack as version 2. The outcome was a claim about the
 * work the message asked for, which Politburo does not keep (23 Dec 2026,
 * #296), so it is dropped: version 2 has no field for it, and nothing is
 * invented in its place. The generation is kept as it was, present exactly
 * when a position's session acked.
 */
export function upcastProcessingAckedV1(payload: ProcessingAckedV1Payload): ProcessingAckedPayload {
  return payload.generation === undefined ? {} : { generation: payload.generation };
}
