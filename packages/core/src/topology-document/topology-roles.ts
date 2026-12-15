import type { IdError } from "../id/id.ts";
import type { Result } from "../result/result.ts";
import { type RoleName, roleName } from "./topology-names.ts";

// What a role may do, as the file states it. A grant here is relative to the
// team of whoever holds the role; the grant set resolves it to team paths.

/**
 * What a grant allows. An open set: each grant names its kind, so a later
 * kind such as "may assign" is a new value, not a new shape. `direct` does not
 * imply `message`; each kind is granted on its own.
 */
export type GrantKind = "message" | "direct" | "read_threads";
export const GRANT_KINDS: readonly GrantKind[] = ["message", "direct", "read_threads"];

/**
 * The teams a grant reaches, relative to the holder's team: `team` its own,
 * `subtree` its own and every team below, `parent` the team above (none at the
 * root), `topology` every team.
 */
export type GrantScope = "team" | "subtree" | "parent" | "topology";
export const GRANT_SCOPES: readonly GrantScope[] = ["team", "subtree", "parent", "topology"];

/** One grant of a role: what it allows, over which teams, and to which roles there when `to` is given. */
export type RoleGrant = {
  readonly may: GrantKind;
  readonly over: GrantScope;
  readonly to?: readonly RoleName[];
};

/**
 * A role as the normalised document records it: its name and its grants,
 * sorted and without repeats, each grant's `to` sorted and without repeats.
 */
export type NormalisedRole = { readonly name: RoleName; readonly grants: readonly RoleGrant[] };

function builtInName(text: string): RoleName {
  const made: Result<RoleName, IdError> = roleName(text);
  if (!made.ok) throw new Error(`A built-in role's name does not parse: ${made.error.code}`);
  return made.value;
}

const LEAD = builtInName("lead");
const WORKER = builtInName("worker");

/**
 * The roles a file may use without declaring them. A file that declares a
 * role of the same name replaces it.
 */
export const BUILT_IN_ROLES: readonly NormalisedRole[] = [
  {
    name: LEAD,
    grants: [
      { may: "direct", over: "subtree" },
      { may: "message", over: "parent", to: [LEAD] },
      { may: "message", over: "subtree" },
      { may: "read_threads", over: "subtree" },
    ],
  },
  {
    name: WORKER,
    grants: [
      { may: "message", over: "team", to: [LEAD] },
      { may: "read_threads", over: "team" },
    ],
  },
];
