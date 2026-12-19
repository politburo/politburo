import { type Id, type IdConstructor, idConstructor } from "../id/id.ts";

// A role invite's id names the invite's own stream. It sits in a folder of its
// own so the position, which records the invite a session was bound by, can
// name it without importing the role invite, which will import the position.

/** A role invite's id: the id of the invite's stream. */
export type RoleInviteId = Id<"RoleInviteId">;
export const roleInviteId: IdConstructor<"RoleInviteId"> = idConstructor("RoleInviteId");
