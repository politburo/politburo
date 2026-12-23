import fc from "fast-check";
import { describe, expect, expectTypeOf, it } from "vitest";
import { asFile, heldRoles, ROLE_NAMES, roles, trees } from "../../test-support/topology/arbitrary-topology.ts";
import { made } from "../../test-support/topology/topology-world.ts";
import type { JsonArray } from "../json/json.ts";
import { parsePlainJson } from "../json/plain-json.ts";
import {
  type NormalisedTopology,
  normaliseTopology,
  storedNormalisedTopology,
} from "../topology-document/topology-document.ts";
import { parseTeamPath, roleName } from "../topology-document/topology-names.ts";
import {
  type Grant,
  type GrantSet,
  grantSet,
  type RoleInTeam,
  reaches,
  reachesByPath,
  sameRoleInTeam,
  storedGrantSet,
} from "./grant-set.ts";

// Given a topology file, when it is normalised and its grant set worked out,
// then the grants an apply would record.

function normalised(value: unknown): NormalisedTopology {
  const result = normaliseTopology(value);
  if (!result.ok) throw new Error(`Expected a normalised topology, got ${JSON.stringify(result.error.issues)}`);
  return result.value;
}

function grantsOf(teams: unknown, roles?: unknown): GrantSet {
  return grantSet(normalised(roles === undefined ? { topology: "build", teams } : { topology: "build", teams, roles }));
}

/** The same value with the keys of every object in reverse order. */
function reversed(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reversed);
  if (typeof value !== "object" || value === null) return value;
  return JSON.parse(
    `{${Object.keys(value)
      .reverse()
      .map((key) => `${JSON.stringify(key)}:${JSON.stringify(reversed(Reflect.get(value, key)))}`)
      .join(",")}}`,
  );
}

const holder = (role: string, team: string) => ({ role, team });

describe("the built-in roles' grants", () => {
  it("give a lead and its workers exactly their grants, on a tree with a sub-team, leaving out the root lead's parent grant", () => {
    const teams = {
      payments: {
        lead: { role: "lead" },
        workers: { role: "worker", count: 2 },
        teams: { api: { lead: { role: "lead" }, reviewer: { role: "worker" } } },
      },
    };

    expect(grantsOf(teams)).toEqual([
      { kind: "direct", holder: holder("lead", "payments"), scope: { teams: ["payments", "payments/api"] } },
      { kind: "message", holder: holder("lead", "payments"), scope: { teams: ["payments", "payments/api"] } },
      { kind: "read_threads", holder: holder("lead", "payments"), scope: { teams: ["payments", "payments/api"] } },
      { kind: "message", holder: holder("worker", "payments"), scope: { teams: ["payments"], roles: ["lead"] } },
      { kind: "read_threads", holder: holder("worker", "payments"), scope: { teams: ["payments"] } },
      { kind: "direct", holder: holder("lead", "payments/api"), scope: { teams: ["payments/api"] } },
      { kind: "message", holder: holder("lead", "payments/api"), scope: { teams: ["payments"], roles: ["lead"] } },
      { kind: "message", holder: holder("lead", "payments/api"), scope: { teams: ["payments/api"] } },
      { kind: "read_threads", holder: holder("lead", "payments/api"), scope: { teams: ["payments/api"] } },
      {
        kind: "message",
        holder: holder("worker", "payments/api"),
        scope: { teams: ["payments/api"], roles: ["lead"] },
      },
      { kind: "read_threads", holder: holder("worker", "payments/api"), scope: { teams: ["payments/api"] } },
    ]);
  });

  it("give a worker no right to direct, and a lead's right to direct no right to message", () => {
    const grants = grantsOf({ a: { w: { role: "worker" } } }, { lead: { grants: [{ may: "direct", over: "team" }] } });

    expect(grants.filter((grant) => grant.holder.role === "worker").map((grant) => grant.kind)).toEqual([
      "message",
      "read_threads",
    ]);
    expect(grantsOf({ a: { l: { role: "lead" } } }, { lead: { grants: [{ may: "direct", over: "team" }] } })).toEqual([
      { kind: "direct", holder: holder("lead", "a"), scope: { teams: ["a"] } },
    ]);
  });
});

describe("the design's authority example", () => {
  // The lead directs only the supervisor; the supervisor directs only the
  // workers; the lead may read the workers' threads and inform them.
  const roles = {
    lead: {
      grants: [
        { may: "direct", over: "team", to: ["supervisor"] },
        { may: "message", over: "team" },
        { may: "read_threads", over: "team" },
      ],
    },
    supervisor: {
      grants: [
        { may: "direct", over: "team", to: ["worker"] },
        { may: "message", over: "team" },
      ],
    },
    worker: { grants: [{ may: "message", over: "team", to: ["supervisor"] }] },
  };
  const teams = {
    app: { lead: { role: "lead" }, supervisor: { role: "supervisor" }, workers: { role: "worker", count: 3 } },
  };

  it("is expressible, and gives the lead direction of the supervisor and the supervisor direction of the workers only", () => {
    const grants = grantsOf(teams, roles);

    expect(grants.filter((grant) => grant.kind === "direct")).toEqual([
      { kind: "direct", holder: holder("lead", "app"), scope: { teams: ["app"], roles: ["supervisor"] } },
      { kind: "direct", holder: holder("supervisor", "app"), scope: { teams: ["app"], roles: ["worker"] } },
    ]);
    expect(grants).toEqual([
      { kind: "direct", holder: holder("lead", "app"), scope: { teams: ["app"], roles: ["supervisor"] } },
      { kind: "message", holder: holder("lead", "app"), scope: { teams: ["app"] } },
      { kind: "read_threads", holder: holder("lead", "app"), scope: { teams: ["app"] } },
      { kind: "direct", holder: holder("supervisor", "app"), scope: { teams: ["app"], roles: ["worker"] } },
      { kind: "message", holder: holder("supervisor", "app"), scope: { teams: ["app"] } },
      { kind: "message", holder: holder("worker", "app"), scope: { teams: ["app"], roles: ["supervisor"] } },
    ]);
  });
});

describe("a grant set", () => {
  // root
  // ├── root/a
  // │   └── root/a/deep
  // └── root/b
  // root-x, a team beside root whose path begins with root's
  const tree = {
    root: {
      teams: { a: { h: { role: "h" }, teams: { deep: {} } }, b: {} },
    },
    "root-x": {},
  };
  const scoped = (over: string) => grantsOf(tree, { h: { grants: [{ may: "message", over }] } });

  it.each([
    ["team", ["root/a"]],
    ["subtree", ["root/a", "root/a/deep"]],
    ["parent", ["root"]],
    ["topology", ["root", "root-x", "root/a", "root/a/deep", "root/b"]],
  ])("resolves the scope %s to team paths from the holder's team", (over, paths) => {
    expect(scoped(over)).toEqual([{ kind: "message", holder: holder("h", "root/a"), scope: { teams: paths } }]);
  });

  it("does not reach a team beside the holder's whose path begins with its own", () => {
    expect(grantsOf(tree, { h: { grants: [{ may: "message", over: "subtree" }] } })).toEqual([
      { kind: "message", holder: holder("h", "root/a"), scope: { teams: ["root/a", "root/a/deep"] } },
    ]);
    expect(
      grantsOf({ root: { h: { role: "h" } }, "root-x": {} }, { h: { grants: [{ may: "message", over: "subtree" }] } }),
    ).toEqual([{ kind: "message", holder: holder("h", "root"), scope: { teams: ["root"] } }]);
  });

  it("leaves out a grant whose scope reaches no team, and keeps the role's other grants", () => {
    const grants = [
      { may: "message", over: "parent" },
      { may: "direct", over: "team" },
    ];

    expect(grantsOf({ root: { h: { role: "h" } } }, { h: { grants } })).toEqual([
      { kind: "direct", holder: holder("h", "root"), scope: { teams: ["root"] } },
    ]);
  });

  it("gives one grant per role held in a team, however many positions hold it, and none for a role no one holds", () => {
    const roles = {
      h: { grants: [{ may: "message", over: "team" }] },
      idle: { grants: [{ may: "direct", over: "topology" }] },
    };

    expect(grantsOf({ a: { x: { role: "h", count: 3 }, y: { role: "h" } }, b: { z: { role: "h" } } }, roles)).toEqual([
      { kind: "message", holder: holder("h", "a"), scope: { teams: ["a"] } },
      { kind: "message", holder: holder("h", "b"), scope: { teams: ["b"] } },
    ]);
  });

  it("gives one grant for two of a role's grants that resolve alike", () => {
    const grants = [
      { may: "message", over: "subtree" },
      { may: "message", over: "team" },
    ];

    expect(grantsOf({ leaf: { h: { role: "h" } } }, { h: { grants } })).toEqual([
      { kind: "message", holder: holder("h", "leaf"), scope: { teams: ["leaf"] } },
    ]);
  });

  it("narrows a scope to the roles in to, and leaves roles out when to is absent", () => {
    const grants = [
      { may: "direct", over: "team", to: ["worker", "h"] },
      { may: "direct", over: "team" },
    ];

    expect(grantsOf({ a: { h: { role: "h" } } }, { h: { grants } })).toEqual([
      { kind: "direct", holder: holder("h", "a"), scope: { teams: ["a"] } },
      { kind: "direct", holder: holder("h", "a"), scope: { teams: ["a"], roles: ["h", "worker"] } },
    ]);
  });

  it("is plain JSON, the same each time", () => {
    const topology = normalised({
      topology: "build",
      teams: tree,
      roles: { h: { grants: [{ may: "direct", over: "topology" }] } },
    });
    const first = grantSet(topology);

    expect(parsePlainJson(first)).toEqual({ ok: true, value: first });
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
    expect(grantSet(topology)).toEqual(first);
  });

  it("is plain JSON to the compiler, so it can be an event payload", () => {
    expectTypeOf<GrantSet>().toExtend<JsonArray>();
  });

  it("does not depend on the order of the document's lists, or on repeats in them", () => {
    const topology = normalised({
      topology: "build",
      teams: { a: { h: { role: "h" }, w: { role: "worker" }, teams: { b: { l: { role: "lead" } } } }, c: {} },
      roles: {
        h: {
          grants: [
            { may: "message", over: "topology", to: ["worker", "lead"] },
            { may: "direct", over: "team" },
          ],
        },
      },
    });
    const shuffled: NormalisedTopology = {
      topology: topology.topology,
      teams: [...topology.teams].reverse(),
      positions: [...topology.positions].reverse(),
      roles: [...topology.roles].reverse().map((role) => ({
        name: role.name,
        grants: [...role.grants, ...role.grants]
          .reverse()
          .map((grant) => (grant.to === undefined ? grant : { ...grant, to: [...grant.to, ...grant.to].reverse() })),
      })),
    };

    expect(grantSet(shuffled)).toEqual(grantSet(topology));
  });

  it("throws on a document that names a role it does not define, which normalising never gives", () => {
    const topology = normalised({ topology: "build", teams: { a: { w: { role: "worker" } } } });

    expect(() => grantSet({ ...topology, roles: [] })).toThrow("does not define: worker");
  });
});

describe("whether a grant reaches a role in a team", () => {
  const at = (role: string, team: string) => ({ role: made(roleName(role)), team: made(parseTeamPath(team)) });
  const grant = (teams: readonly string[], roles?: readonly string[]): Grant => ({
    kind: "message",
    holder: at("h", "a"),
    scope: {
      teams: teams.map((team) => made(parseTeamPath(team))),
      ...(roles === undefined ? {} : { roles: roles.map((role) => made(roleName(role))) }),
    },
  });

  it("reaches every role in a team its scope names, when the scope names no roles", () => {
    expect(reaches(grant(["a", "a/b"]), at("worker", "a/b"))).toBe(true);
    expect(reaches(grant(["a", "a/b"]), at("lead", "a"))).toBe(true);
  });

  it("reaches no role in a team its scope leaves out, whatever the roles", () => {
    expect(reaches(grant(["a"]), at("worker", "a/b"))).toBe(false);
    expect(reaches(grant(["a"], ["worker"]), at("worker", "a/b"))).toBe(false);
  });

  it("reaches only the roles its scope names, in the teams it names", () => {
    expect(reaches(grant(["a"], ["lead", "worker"]), at("worker", "a"))).toBe(true);
    expect(reaches(grant(["a"], ["lead"]), at("worker", "a"))).toBe(false);
  });

  it("holds a role in a team the same as another only when both the role and the team match", () => {
    expect(sameRoleInTeam(at("lead", "a"), at("lead", "a"))).toBe(true);
    expect(sameRoleInTeam(at("lead", "a"), at("lead", "a/b"))).toBe(false);
    expect(sameRoleInTeam(at("lead", "a"), at("worker", "a"))).toBe(false);
  });
});

describe("the grant set of any valid topology", () => {
  it("reaches only teams in the document, is held only where a position holds the role, and ignores key order", () => {
    fc.assert(
      fc.property(trees, roles, (teams, declared) => {
        const value = { topology: "build", teams: asFile(teams), roles: declared };
        const topology = normalised(value);
        const grants = grantSet(topology);
        const paths = new Set<string>(topology.teams.map((team) => team.path));
        const held = new Set(topology.positions.map((position) => `${position.team} ${position.role}`));

        for (const grant of grants) {
          expect(grant.scope.teams.length).toBeGreaterThan(0);
          for (const team of grant.scope.teams) expect(paths).toContain(team);
          expect(held).toContain(`${grant.holder.team} ${grant.holder.role}`);
        }
        expect(new Set(grants.map((grant) => JSON.stringify(grant))).size).toBe(grants.length);
        expect(grantSet(normalised(reversed(value)))).toEqual(grants);
      }),
    );
  });
});

describe("whether a role's grants reach a team path and role, read from the document", () => {
  // A chief in `pay/cards` holds one grant of each scope; `pay/cards/old` and
  // `pay/gone` are paths the document does not declare, as after an apply
  // removed them.
  const topology = normalised({
    topology: "build",
    teams: {
      pay: {
        lead: { role: "lead" },
        teams: { cards: { chief: { role: "chief" } }, cardsx: { w: { role: "worker" } } },
      },
    },
    roles: {
      chief: {
        grants: [
          { may: "direct", over: "subtree" },
          { may: "message", over: "parent", to: ["lead"] },
          { may: "read_threads", over: "team" },
        ],
      },
      auditor: { grants: [{ may: "direct", over: "topology" }] },
    },
  });
  const at = (role: string, team: string): RoleInTeam => ({
    role: made(roleName(role)),
    team: made(parseTeamPath(team)),
  });
  const chief = at("chief", "pay/cards");
  const ask = (kind: Grant["kind"], holder: RoleInTeam, target: RoleInTeam) =>
    reachesByPath(topology, { kind, holder, target });

  it("reaches by a subtree its own team and a path below it the document no longer declares, and not a team beside it whose path begins with its own", () => {
    expect(ask("direct", chief, at("worker", "pay/cards"))).toBe(true);
    expect(ask("direct", chief, at("worker", "pay/cards/old"))).toBe(true);
    expect(ask("direct", chief, at("worker", "pay/cardsx"))).toBe(false);
    expect(ask("direct", chief, at("worker", "pay"))).toBe(false);
  });

  it("reaches by its parent the team above alone, not its own team or one further up", () => {
    expect(ask("message", chief, at("lead", "pay"))).toBe(true);
    expect(ask("message", chief, at("lead", "pay/cards"))).toBe(false);
    expect(ask("message", at("chief", "pay/cards/old"), at("lead", "pay"))).toBe(false);
  });

  it("reaches by its team its own path alone, not a path below it", () => {
    expect(ask("read_threads", chief, at("worker", "pay/cards"))).toBe(true);
    expect(ask("read_threads", chief, at("worker", "pay/cards/old"))).toBe(false);
  });

  it("reaches by the topology a path the document does not declare", () => {
    expect(ask("direct", at("auditor", "pay"), at("worker", "pay/gone"))).toBe(true);
  });

  it("reaches only the roles a grant names, when it names any", () => {
    expect(ask("message", chief, at("lead", "pay"))).toBe(true);
    expect(ask("message", chief, at("worker", "pay"))).toBe(false);
  });

  it("reaches nothing by a grant of another kind, or for a role the document does not declare", () => {
    expect(ask("message", chief, at("worker", "pay/cards"))).toBe(false);
    expect(ask("direct", at("gone", "pay/cards"), at("worker", "pay/cards"))).toBe(false);
  });

  it("agrees with the grant set for every role held and every role in a team any valid topology declares", () => {
    fc.assert(
      fc.property(trees, roles, (teams, declared) => {
        const document = normalised({ topology: "build", teams: asFile(teams), roles: declared });
        const grants = grantSet(document);
        for (const holder of heldRoles(document)) {
          for (const team of document.teams) {
            for (const role of ROLE_NAMES) {
              const target = at(role, team.path);
              for (const kind of ["direct", "message", "read_threads"] as const) {
                const recorded = grants.some(
                  (grant) => grant.kind === kind && sameRoleInTeam(grant.holder, holder) && reaches(grant, target),
                );
                expect(reachesByPath(document, { kind, holder, target })).toBe(recorded);
              }
            }
          }
        }
      }),
    );
  }, 30_000);
});

describe("what an apply records, read back from storage", () => {
  it("parses any valid topology's normalised document and grant set back to the same values", () => {
    fc.assert(
      fc.property(trees, roles, (teams, declared) => {
        const topology = normalised({ topology: "build", teams: asFile(teams), roles: declared });
        const grants = grantSet(topology);
        const stored = (value: unknown): unknown => {
          const parsed = parsePlainJson(JSON.parse(JSON.stringify(value)));
          if (!parsed.ok) throw new Error(`Not plain JSON: ${parsed.error.code}`);
          return parsed.value;
        };

        expect(storedNormalisedTopology.parse(stored(topology))).toEqual(topology);
        expect(storedGrantSet.parse(stored(grants))).toEqual(grants);
      }),
    );
  });

  it("refuses a grant with an unknown key, an empty list of teams or roles, or a malformed team path", () => {
    const grant = { kind: "message", holder: { role: "lead", team: "payments" }, scope: { teams: ["payments"] } };

    expect(storedGrantSet.safeParse([grant]).success).toBe(true);
    for (const refused of [
      { ...grant, via: "file" },
      { ...grant, holder: { ...grant.holder, since: 1 } },
      { ...grant, scope: { teams: [] } },
      { ...grant, scope: { teams: ["payments"], roles: [] } },
      { ...grant, scope: { teams: ["payments"], extra: [] } },
      { ...grant, scope: { teams: ["payments/"] } },
      { ...grant, kind: "assign" },
    ]) {
      expect(storedGrantSet.safeParse([refused]).success).toBe(false);
    }
  });
});
