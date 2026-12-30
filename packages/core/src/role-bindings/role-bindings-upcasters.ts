import type { NewEvent } from "../event/event.ts";
import type { RecordedPerson } from "../identity/identity.ts";
import type { RoleBoundPayload, RoleUnboundPayload } from "./role-bindings.ts";

// Version 1 records the same facts as version 2, but only for owners.
// Version 1 remains owner-only on replay. New bindings use version 2 (#553).
type OwnerBinding = { readonly person: string; readonly role: "owner" };
export type RoleBoundV1Payload = OwnerBinding & {
  readonly boundBy: { readonly kind: "control_plane" } | RecordedPerson;
};
export type RoleUnboundV1Payload = OwnerBinding & { readonly unboundBy: RecordedPerson };
export type RoleBoundV1 = NewEvent<"RoleBound", 1, RoleBoundV1Payload>;
export type RoleUnboundV1 = NewEvent<"RoleUnbound", 1, RoleUnboundV1Payload>;

export function upcastRoleBoundV1(payload: RoleBoundV1Payload): RoleBoundPayload {
  return payload;
}

export function upcastRoleUnboundV1(payload: RoleUnboundV1Payload): RoleUnboundPayload {
  return payload;
}
