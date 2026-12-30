import { z } from "zod";
import {
  compareLists,
  compareOptionalLists,
  compareText,
  distinct,
  type GroupDocument,
  type NormalisedTopology,
  storedRoleName,
  storedTeamPath,
} from "../topology-document/topology-document.ts";
import type { RoleName, TeamPath } from "../topology-document/topology-names.ts";
import { GRANT_KINDS, type GrantKind, type GrantScope, type RoleGrant } from "../topology-document/topology-roles.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// The grants an apply records, worked out from the normalised document once.
// The authority check reads only the recorded set, and replay reads it from
// the event, so a scope the file states relative to a team is resolved here
// to team paths and never again.

/** A role as held in one team: what a membership holds, what a grant is held by and what a grant's scope reaches. Never a position. */
export type RoleInTeam = { readonly role: RoleName; readonly team: TeamPath };

/** Who holds a grant: a role, as held in one team. Never a position, so a change of who holds a role invalidates nothing. */
export type GrantHolder = RoleInTeam;

/** The teams a grant reaches, never none, and when `roles` is given only the holders of those roles there. */
export type ResolvedScope = { readonly teams: readonly TeamPath[]; readonly roles?: readonly RoleName[] };

/** One recorded grant: its kind, its holder and the scope it reaches. */
export type Grant = { readonly kind: GrantKind; readonly holder: GrantHolder; readonly scope: ResolvedScope };

/**
 * Every grant a topology gives, without repeats, sorted by the holder's team,
 * then its role, then kind and scope, comparing UTF-16 code units. Plain JSON,
 * so it can be an event payload.
 */
export type GrantSet = readonly Grant[];

/** A grant set as an event records it, strict all the way down. Its order and lack of repeats are not checked. */
export const storedGrantSet: z.ZodType<GrantSet> = z.array(
  z.strictObject({
    kind: z.enum(GRANT_KINDS),
    holder: z.strictObject({ role: storedRoleName, team: storedTeamPath }),
    scope: z.strictObject({
      teams: z.array(storedTeamPath).min(1),
      roles: z.array(storedRoleName).min(1).exactOptional(),
    }),
  }),
);

/**
 * The grant set of a normalised topology: one grant per role, per team that
 * has a position in that role, per grant of the role, its scope resolved to
 * team paths. A grant whose scope reaches no team, such as `parent` held at
 * the root, is left out. Pure: the same document always gives the same set.
 */
export function grantSet(topology: GroupDocument): GrantSet {
  const roles = new Map(topology.roles.map((role) => [role.name, role]));
  const tree: Tree = {
    paths: topology.teams.map((team) => team.path).sort(compareText),
    parents: new Map(topology.teams.map((team) => [team.path, team.parent])),
  };
  const grants: Grant[] = [];
  // Every position in a role in a team gives the same grants; removing
  // repeats at the end leaves one grant per role held in a team.
  for (const position of [...topology.positions, ...(topology.groups ?? [])]) {
    const holder: GrantHolder = { role: position.role, team: position.team };
    const role = roles.get(holder.role);
    if (role === undefined) throw new Error(`A normalised topology names a role it does not define: ${holder.role}`);
    for (const grant of role.grants) {
      const teams = reach(tree, holder.team, grant.over);
      if (teams.length === 0) continue;
      grants.push({ kind: grant.may, holder, scope: scope(teams, grant) });
    }
  }
  return distinct(grants.sort(compareGrants), compareGrants);
}

/**
 * Whether a grant's scope reaches a role in a team: the team is in it, and the
 * role too when the scope names roles. The one reading of a scope: the charter
 * and the authority check both ask it, so what a session is told and what a
 * send is checked against cannot drift.
 */
export function reaches(grant: Grant, target: RoleInTeam): boolean {
  const { teams, roles } = grant.scope;
  return teams.includes(target.team) && (roles === undefined || roles.includes(target.role));
}

/**
 * Whether a grant of `kind` that the role `holder` names is given in
 * `topology` reaches `target`, read from the role's grants as the document
 * states them and with `target`'s team compared as a path, whether or not
 * `topology` declares a team there. A grant set holds only the teams a
 * version declares, so it cannot say this of a position whose team or role
 * an apply removed; a draining position's supervisors are judged by it at
 * the current version (see `grantedByPath` in the authority check, which
 * `supervisesDrained` in the message model calls). A role
 * `topology` does not declare gives no grant, and a grant that names roles
 * names only roles it declares, so a role it no longer declares is reached
 * only by a grant that names none.
 */
export function reachesByPath(
  topology: Pick<NormalisedTopology, "roles">,
  asked: { readonly kind: GrantKind; readonly holder: RoleInTeam; readonly target: RoleInTeam },
): boolean {
  const { kind, holder, target } = asked;
  const role = topology.roles.find((declared) => declared.name === holder.role);
  if (role === undefined) return false;
  return role.grants.some(
    (grant) =>
      grant.may === kind &&
      pathReached({ from: holder.team, over: grant.over, path: target.team }) &&
      (grant.to === undefined || grant.to.includes(target.role)),
  );
}

/** Whether a scope of `over` held in the team `from` reaches the team path `path`, by the paths alone. */
function pathReached(asked: { readonly from: TeamPath; readonly over: GrantScope; readonly path: TeamPath }): boolean {
  const { from, over, path } = asked;
  switch (over) {
    case "team":
      return path === from;
    case "subtree":
      return path === from || path.startsWith(`${from}/`);
    case "parent":
      return from.startsWith(`${path}/`) && !from.slice(path.length + 1).includes("/");
    case "topology":
      return true;
    default:
      return unreachable(over);
  }
}

/** Whether two roles in teams are the same role in the same team. */
export function sameRoleInTeam(a: RoleInTeam, b: RoleInTeam): boolean {
  return a.team === b.team && a.role === b.role;
}

function scope(teams: readonly TeamPath[], grant: RoleGrant): ResolvedScope {
  if (grant.to === undefined) return { teams };
  return { teams, roles: distinct([...grant.to].sort(compareText), compareText) };
}

/** Every team's path, sorted, and the team above each. */
type Tree = { readonly paths: readonly TeamPath[]; readonly parents: ReadonlyMap<TeamPath, TeamPath | undefined> };

/** The teams a scope reaches from the holder's team, sorted by path. */
function reach(tree: Tree, team: TeamPath, over: GrantScope): readonly TeamPath[] {
  switch (over) {
    case "team":
      return [team];
    case "subtree":
      return tree.paths.filter((path) => path === team || path.startsWith(`${team}/`));
    case "parent": {
      const parent = tree.parents.get(team);
      return parent === undefined ? [] : [parent];
    }
    case "topology":
      return tree.paths;
    default:
      return unreachable(over);
  }
}

function compareHolders(a: GrantHolder, b: GrantHolder): number {
  return compareText(a.team, b.team) || compareText(a.role, b.role);
}

function compareGrants(a: Grant, b: Grant): number {
  return (
    compareHolders(a.holder, b.holder) ||
    compareText(a.kind, b.kind) ||
    compareLists(a.scope.teams, b.scope.teams) ||
    compareOptionalLists(a.scope.roles, b.scope.roles)
  );
}
