import type { NewEvent } from "../event/event.ts";
import type { StandingInviteCovers, StandingInviteIssuedPayload } from "./standing-invite-events.ts";

/** Version 1 covers only numbered positions and remains the writer until step 9. */
export type StandingInviteIssuedV1Payload = Omit<StandingInviteIssuedPayload, "covers"> & {
  readonly covers: StandingInviteCovers;
};
export type StandingInviteIssuedV1 = NewEvent<"StandingInviteIssued", 1, StandingInviteIssuedV1Payload>;

/** Both original covers, including their owner's word and replacement chain, remain valid unchanged. */
export function upcastStandingInviteIssuedV1(payload: StandingInviteIssuedV1Payload): StandingInviteIssuedPayload {
  return payload;
}
