import type { NewEvent } from "../event/event.ts";
import type { PositionId } from "../position-id/position-id.ts";
import type { RoleInviteIssuedPayload } from "./role-invite.ts";

/** Version 1 named only positions, in the order redemption must try them. */
export type RoleInviteIssuedV1Payload = Omit<RoleInviteIssuedPayload, "target"> & {
  readonly positions: readonly PositionId[];
};
export type RoleInviteIssuedV1 = NewEvent<"RoleInviteIssued", 1, RoleInviteIssuedV1Payload>;

export function upcastRoleInviteIssuedV1(payload: RoleInviteIssuedV1Payload): RoleInviteIssuedPayload {
  const { positions, ...fields } = payload;
  return { ...fields, target: { kind: "positions", positions } };
}
