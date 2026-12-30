import type { PersonRole } from "../role-bindings/role-bindings.ts";
import type { GrantKind } from "../topology-document/topology-roles.ts";

// The grants between people's roles and positions that every topology has,
// built in rather than recorded in its grant set. They need no scope: a
// person role reaches every position of its topology, and every position
// reaches the holders of a person role there. So there is nothing for an
// apply to resolve and nothing for replay to work out again. The authority
// check and the charter both read these two lists, as they both read the
// recorded grant set, so what a session is told and what a send is checked
// against cannot drift. Person roles the topology file declares will be
// recorded in the grant set instead, as a new version of its event, when
// they arrive.

/** A grant of one kind, held by or reaching the holders of one person role. */
export type PersonRoleGrant = { readonly role: PersonRole; readonly kind: GrantKind };

/**
 * What the holders of each person role may do to every position of their
 * topology. An owner or admin may direct, message and read the threads of each.
 */
export const PEOPLE_OVER_POSITIONS: readonly PersonRoleGrant[] = [
  { role: "owner", kind: "direct" },
  { role: "owner", kind: "message" },
  { role: "owner", kind: "read_threads" },
  { role: "admin", kind: "direct" },
  { role: "admin", kind: "message" },
  { role: "admin", kind: "read_threads" },
];

/**
 * What every position may do to the holders of each person role in its
 * topology. Each may message the owners or admins, which is how a position escalates
 * to a person; none may direct a person.
 */
export const POSITIONS_OVER_PEOPLE: readonly PersonRoleGrant[] = [
  { role: "owner", kind: "message" },
  { role: "admin", kind: "message" },
];
