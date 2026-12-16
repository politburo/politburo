import fc from "fast-check";
import type { RoleInTeam } from "../../src/grant-set/grant-set.ts";
import type { NormalisedTopology } from "../../src/topology-document/topology-document.ts";

// A random tree of teams holding positions in a few roles, and random grants
// for those roles, as a topology file states them. Team names start with "t"
// and position names with "p", and neither holds a dash, so the tree is
// always valid. It stays within the bounds: at most four levels of three
// teams (120) with three entries of a count up to 2 each (720 positions).

type TeamTree = {
  readonly positions: Readonly<Record<string, { role: string; count?: number }>>;
  readonly teams?: TeamTrees;
};
export type TeamTrees = Readonly<Record<string, TeamTree>>;

export const ROLE_NAMES = ["lead", "worker", "sup", "rev"] as const;

const positionEntries = fc.dictionary(
  fc.stringMatching(/^p[a-z0-9]{0,4}$/),
  fc.record(
    { role: fc.constantFrom(...ROLE_NAMES), count: fc.integer({ min: 1, max: 2 }) },
    { requiredKeys: ["role"] },
  ),
  { maxKeys: 3 },
);
const { trees: teamTrees } = fc.letrec<{ tree: TeamTree; trees: TeamTrees }>((tie) => ({
  tree: fc.oneof(
    { maxDepth: 3 },
    fc.record({ positions: positionEntries }),
    fc.record({ positions: positionEntries, teams: tie("trees") }),
  ),
  trees: fc.dictionary(fc.stringMatching(/^t[a-z0-9]{0,4}$/), tie("tree"), { maxKeys: 3 }),
}));

/** A random tree of teams and their positions. Pass it through {@link asFile} for a file's `teams`. */
export const trees: fc.Arbitrary<TeamTrees> = teamTrees;

const roleGrant = fc.record(
  {
    may: fc.constantFrom("message", "direct", "read_threads"),
    over: fc.constantFrom("team", "subtree", "parent", "topology"),
    to: fc.array(fc.constantFrom(...ROLE_NAMES), { minLength: 1, maxLength: 4 }),
  },
  { requiredKeys: ["may", "over"] },
);
const role = fc.record({ grants: fc.array(roleGrant, { maxLength: 4 }) });

/** A file's `roles`: `sup` and `rev` always declared, `lead` and `worker` sometimes replacing the built-in roles. */
export const roles: fc.Arbitrary<Record<string, unknown>> = fc.record(
  { sup: role, rev: role, lead: role, worker: role },
  { requiredKeys: ["sup", "rev"] },
);

/** A tree as a topology file's `teams` states it. */
export function asFile(teams: TeamTrees): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(teams).map(([name, tree]) => [
      name,
      tree.teams === undefined ? { ...tree.positions } : { ...tree.positions, teams: asFile(tree.teams) },
    ]),
  );
}

/** Every role held in a team by a topology's positions, once each, in the order of the first position holding it. */
export function heldRoles(document: NormalisedTopology): readonly RoleInTeam[] {
  const held = new Map<string, RoleInTeam>();
  for (const { role, team } of document.positions) held.set(`${role} in ${team}`, { role, team });
  return [...held.values()];
}
