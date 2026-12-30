import type { StandingInviteIssuedPayload, StandingInviteIssuedV2Payload } from "./standing-invite-events.ts";

/** Both original covers, including their owner's word and replacement chain, remain valid unchanged. */
export function upcastStandingInviteIssuedV1(payload: StandingInviteIssuedPayload): StandingInviteIssuedV2Payload {
  return payload;
}
