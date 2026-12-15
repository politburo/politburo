import fc from "fast-check";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { JsonObject } from "../json/json.ts";
import { parsePlainJson } from "../json/plain-json.ts";
import type { Result } from "../result/result.ts";
import {
  type NormalisedTopology,
  normaliseTopology,
  POSITION_COUNT_MAX,
  POSITIONS_MAX,
  TEAM_DEPTH_MAX,
  TEAMS_MAX,
  type TopologyInvalid,
  type TopologyIssue,
} from "./topology-document.ts";

// Given a parsed topology file, when it is normalised, then the normalised
// document or every fault in it.

function normalised(value: unknown): NormalisedTopology {
  const result = normaliseTopology(value);
  if (!result.ok) throw new Error(`Expected a normalised topology, got ${JSON.stringify(result.error.issues)}`);
  return result.value;
}

function issues(value: unknown): readonly TopologyIssue[] {
  const result = normaliseTopology(value);
  if (result.ok) throw new Error("Expected topology_invalid, got a normalised topology");
  expect(result.error.code).toBe("topology_invalid");
  return result.error.issues;
}

function document(teams: unknown): unknown {
  return { topology: "build", teams };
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

/** A chain of teams `t1` to `tN`, each the only sub-team of the one before. */
function chain(depth: number): unknown {
  let teams: unknown = {};
  for (let level = depth; level >= 1; level -= 1) {
    teams = level === depth ? { [`t${level}`]: {} } : { [`t${level}`]: { teams } };
  }
  return document(teams);
}

function chainPath(depth: number): readonly string[] {
  return Array.from({ length: depth }, (_, index) => ["teams", `t${index + 1}`]).flat();
}

const BUILD = document({ politburo: { lead: { role: "lead" }, builders: { role: "worker", count: 3 } } });

describe("normalising a topology", () => {
  it("lists one team and its positions, numbering the positions of an entry with a count", () => {
    expect(normalised(BUILD)).toEqual({
      topology: "build",
      teams: [{ path: "politburo" }],
      positions: [
        { key: "politburo/builders-1", team: "politburo", name: "builders", role: "worker" },
        { key: "politburo/builders-2", team: "politburo", name: "builders", role: "worker" },
        { key: "politburo/builders-3", team: "politburo", name: "builders", role: "worker" },
        { key: "politburo/lead", team: "politburo", name: "lead", role: "lead" },
      ],
    });
  });

  it("lists sub-teams by path with their parent, a parent before the teams below it", () => {
    const value = document({
      payments: {
        lead: { role: "lead" },
        teams: { web: { dev: { role: "worker" } }, api: { teams: { db: { dba: { role: "worker" } } } } },
      },
      "payments-x": {},
    });

    expect(normalised(value)).toEqual({
      topology: "build",
      teams: [
        { path: "payments" },
        { path: "payments-x" },
        { path: "payments/api", parent: "payments" },
        { path: "payments/api/db", parent: "payments/api" },
        { path: "payments/web", parent: "payments" },
      ],
      positions: [
        { key: "payments/api/db/dba", team: "payments/api/db", name: "dba", role: "worker" },
        { key: "payments/lead", team: "payments", name: "lead", role: "lead" },
        { key: "payments/web/dev", team: "payments/web", name: "dev", role: "worker" },
      ],
    });
  });

  it("numbers an entry with a count of 1, so raising the count renames nothing", () => {
    expect(normalised(document({ a: { w: { role: "worker", count: 1 } } })).positions).toEqual([
      { key: "a/w-1", team: "a", name: "w", role: "worker" },
    ]);
  });

  it("accepts a topology with no teams, and a team with no positions", () => {
    expect(normalised(document({}))).toEqual({ topology: "build", teams: [], positions: [] });
    expect(normalised(document({ a: { teams: {} } }))).toEqual({
      topology: "build",
      teams: [{ path: "a" }],
      positions: [],
    });
  });

  it("gives the same document whatever the order of keys in the file", () => {
    const value = document({ b: { y: { role: "r" }, x: { role: "r", count: 2 } }, a: { teams: { d: {}, c: {} } } });

    expect(normalised(reversed(value))).toEqual(normalised(value));
  });

  it("gives plain JSON, the same each time", () => {
    const first = normalised(BUILD);

    expect(parsePlainJson(first)).toEqual({ ok: true, value: first });
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
    expect(normalised(BUILD)).toEqual(first);
  });

  it("is plain JSON to the compiler, so it can be an event payload", () => {
    expectTypeOf<NormalisedTopology>().toExtend<JsonObject>();
    expectTypeOf(normaliseTopology).returns.toEqualTypeOf<Result<NormalisedTopology, TopologyInvalid>>();
  });
});

describe("a document's faults", () => {
  it.each([
    ["the document is null", null, []],
    ["the document is a list", [], []],
    ["the teams are a list", document([]), ["teams"]],
    ["a team is a string", document({ a: "x" }), ["teams", "a"]],
    ["a team is null", document({ a: null }), ["teams", "a"]],
    ["a team's sub-teams are a string", document({ a: { teams: "x" } }), ["teams", "a", "teams"]],
    ["a position is a string", document({ a: { w: "worker" } }), ["teams", "a", "w"]],
    ["a position is a list", document({ a: { w: ["worker"] } }), ["teams", "a", "w"]],
  ])("not_object when %s", (_name, value, path) => {
    expect(issues(value)).toEqual([{ code: "not_object", path }]);
  });

  it.each([
    ["the topology's name", { topology: 3, teams: {} }, ["topology"]],
    ["a role", document({ a: { w: { role: 3 } } }), ["teams", "a", "w", "role"]],
  ])("not_string for %s given as a number", (_name, value, path) => {
    expect(issues(value)).toEqual([{ code: "not_string", path }]);
  });

  it.each([
    ["a string", "3"],
    ["a fraction", 1.5],
    ["null", null],
  ])("not_integer for a count given as %s", (_name, count) => {
    expect(issues(document({ a: { w: { role: "r", count } } }))).toEqual([
      { code: "not_integer", path: ["teams", "a", "w", "count"] },
    ]);
  });

  it("key_missing for the topology's name, the teams and a position's role", () => {
    expect(issues({})).toEqual([
      { code: "key_missing", path: ["teams"] },
      { code: "key_missing", path: ["topology"] },
    ]);
    expect(issues(document({ a: { w: { count: 2 } } }))).toEqual([
      { code: "key_missing", path: ["teams", "a", "w", "role"] },
    ]);
  });

  it.each([
    ["roles, which arrives with the grant set", { roles: {} }, ["roles"]],
    ["templates", { templates: {} }, ["templates"]],
    ["accept", { accept: [] }, ["accept"]],
    ["a key of no meaning", { extra: 1 }, ["extra"]],
  ])("key_unknown for %s in the document", (_name, extra, path) => {
    expect(issues({ ...{ topology: "build", teams: {} }, ...extra })).toEqual([{ code: "key_unknown", path }]);
  });

  it.each([
    [
      "quota in a team, reserved so it never names a position",
      { a: { quota: { auto_start: 2 } } },
      ["teams", "a", "quota"],
    ],
    ["template in a position", { a: { w: { role: "r", template: "sandbox" } } }, ["teams", "a", "w", "template"]],
    ["teams in a position", { a: { w: { role: "r", teams: {} } } }, ["teams", "a", "w", "teams"]],
  ])("key_unknown for %s", (_name, teams, path) => {
    expect(issues(document(teams))).toEqual([{ code: "key_unknown", path }]);
  });

  it("key_unknown for an own __proto__ key in the document and in a position", () => {
    expect(issues(JSON.parse('{"topology":"build","teams":{},"__proto__":{}}'))).toEqual([
      { code: "key_unknown", path: ["__proto__"] },
    ]);
    expect(issues(JSON.parse('{"topology":"build","teams":{"a":{"w":{"role":"r","__proto__":{}}}}}'))).toEqual([
      { code: "key_unknown", path: ["teams", "a", "w", "__proto__"] },
    ]);
  });

  it.each([
    ["an empty topology name", { topology: "", teams: {} }, ["topology"]],
    ["a topology name with a space", { topology: "a b", teams: {} }, ["topology"]],
    ["a topology name one past the longest id", { topology: "a".repeat(65), teams: {} }, ["topology"]],
    ["a team name with a slash", document({ "a/b": {} }), ["teams", "a/b"]],
    ["a sub-team name with a space", document({ a: { teams: { "b c": {} } } }), ["teams", "a", "teams", "b c"]],
    ["a position name starting with a dash", document({ a: { "-w": { role: "r" } } }), ["teams", "a", "-w"]],
    ["a role with a slash", document({ a: { w: { role: "lead/x" } } }), ["teams", "a", "w", "role"]],
  ])("name_invalid for %s", (_name, value, path) => {
    expect(issues(value)).toEqual([{ code: "name_invalid", path }]);
  });

  it("name_invalid for an own __proto__ key as a team or a position, which a Zod record would drop", () => {
    expect(issues(JSON.parse('{"topology":"build","teams":{"__proto__":{}}}'))).toEqual([
      { code: "name_invalid", path: ["teams", "__proto__"] },
    ]);
    expect(issues(JSON.parse('{"topology":"build","teams":{"a":{"teams":{"__proto__":{}}}}}'))).toEqual([
      { code: "name_invalid", path: ["teams", "a", "teams", "__proto__"] },
    ]);
    expect(issues(JSON.parse('{"topology":"build","teams":{"a":{"__proto__":{"role":"r"}}}}'))).toEqual([
      { code: "name_invalid", path: ["teams", "a", "__proto__"] },
    ]);
  });

  it("reports only the name for an entry named __proto__, since Zod skips its value", () => {
    expect(issues(JSON.parse('{"topology":"build","teams":{"a":{"__proto__":{"role":3,"extra":1}}}}'))).toEqual([
      { code: "name_invalid", path: ["teams", "a", "__proto__"] },
    ]);
  });

  it("accepts names of the longest id", () => {
    const name = "a".repeat(64);

    expect(normalised({ topology: name, teams: { [name]: { [name]: { role: name } } } }).positions).toEqual([
      { key: `${name}/${name}`, team: name, name, role: name },
    ]);
  });

  it("key_duplicate for an entry whose key another entry gives, even with a count of 1", () => {
    expect(issues(document({ a: { w: { role: "r", count: 2 }, "w-2": { role: "r" } } }))).toEqual([
      { code: "key_duplicate", path: ["teams", "a", "w-2"] },
    ]);
    expect(issues(reversed(document({ a: { w: { role: "r", count: 1 }, "w-1": { role: "r" } } })))).toEqual([
      { code: "key_duplicate", path: ["teams", "a", "w-1"] },
    ]);
  });

  it("key_duplicate for a position whose key is a sub-team's path", () => {
    expect(issues(document({ a: { api: { role: "r" }, teams: { api: {} } } }))).toEqual([
      { code: "key_duplicate", path: ["teams", "a", "api"] },
    ]);
    expect(issues(document({ a: { w: { role: "r", count: 3 }, teams: { "w-3": {} } } }))).toEqual([
      { code: "key_duplicate", path: ["teams", "a", "w"] },
    ]);
  });

  it("allows the same name in two teams, and an entry whose numbered keys miss the other entries", () => {
    const value = document({ a: { w: { role: "r", count: 2 }, "w-3": { role: "r" } }, b: { w: { role: "r" } } });

    expect(normalised(value).positions.map((position) => position.key)).toEqual(["a/w-1", "a/w-2", "a/w-3", "b/w"]);
  });

  it("reports every fault in a document with several, sorted by path, whatever the key order", () => {
    const value = {
      topology: "a b",
      templates: {},
      teams: {
        pay: {
          lead: { role: "lead", template: "sandbox" },
          workers: { role: "worker", count: 0 },
          "w x": { role: "worker" },
          tester: {},
          quota: {},
          ops: { role: "ops", count: 2 },
          "ops-1": { role: "ops" },
          teams: { api: { dev: { role: 3 } } },
        },
      },
    };
    const expected = [
      { code: "key_unknown", path: ["teams", "pay", "lead", "template"] },
      { code: "key_duplicate", path: ["teams", "pay", "ops-1"] },
      { code: "key_unknown", path: ["teams", "pay", "quota"] },
      { code: "not_string", path: ["teams", "pay", "teams", "api", "dev", "role"] },
      { code: "key_missing", path: ["teams", "pay", "tester", "role"] },
      { code: "name_invalid", path: ["teams", "pay", "w x"] },
      { code: "count_out_of_range", path: ["teams", "pay", "workers", "count"] },
      { code: "key_unknown", path: ["templates"] },
      { code: "name_invalid", path: ["topology"] },
    ];

    expect(issues(value)).toEqual(expected);
    expect(issues(reversed(value))).toEqual(expected);
  });

  it("reports a count beyond a safe integer once", () => {
    expect(issues(document({ a: { w: { role: "r", count: 2 ** 60 } } }))).toEqual([
      { code: "count_out_of_range", path: ["teams", "a", "w", "count"] },
    ]);
  });
});

describe("a document's bounds", () => {
  it.each([1, POSITION_COUNT_MAX])("accepts a count of %i", (count) => {
    expect(normalised(document({ a: { w: { role: "r", count } } })).positions).toHaveLength(count);
  });

  it.each([0, -1, POSITION_COUNT_MAX + 1])("count_out_of_range for a count of %i", (count) => {
    expect(issues(document({ a: { w: { role: "r", count } } }))).toEqual([
      { code: "count_out_of_range", path: ["teams", "a", "w", "count"] },
    ]);
  });

  it("accepts teams down to the deepest depth", () => {
    expect(normalised(chain(TEAM_DEPTH_MAX)).teams).toHaveLength(TEAM_DEPTH_MAX);
  });

  it("depth_exceeded for a team one past the deepest depth, at that team", () => {
    expect(issues(chain(TEAM_DEPTH_MAX + 1))).toEqual([
      { code: "depth_exceeded", path: chainPath(TEAM_DEPTH_MAX + 1) },
    ]);
  });

  it("depth_exceeded, not a crash, for a tree far deeper than the stack would allow", () => {
    expect(issues(chain(100_000))).toEqual([{ code: "depth_exceeded", path: chainPath(TEAM_DEPTH_MAX + 1) }]);
  });

  it("checks no value and nothing below the team when a team is past the deepest depth", () => {
    const deep = JSON.stringify(chain(TEAM_DEPTH_MAX + 1));
    const value = JSON.parse(
      deep
        .replace('"t9":{}', '"t9":{"w":"x","teams":{"t10":{}}}')
        .replace('"t1":{', '"t1":{"w x":{"role":"r"},"v":{"role":3},'),
    );

    expect(issues(value)).toEqual([
      { code: "depth_exceeded", path: chainPath(TEAM_DEPTH_MAX + 1) },
      { code: "name_invalid", path: ["teams", "t1", "w x"] },
    ]);
  });

  const roots = (count: number): Record<string, unknown> =>
    Object.fromEntries(Array.from({ length: count }, (_, index) => [`t${index}`, {}]));

  it("accepts the most teams", () => {
    expect(normalised(document(roots(TEAMS_MAX))).teams).toHaveLength(TEAMS_MAX);
  });

  it("teams_too_many for one team past the most, counting sub-teams", () => {
    expect(issues(document(roots(TEAMS_MAX + 1)))).toEqual([{ code: "teams_too_many", path: ["teams"] }]);
    expect(issues(document({ root: { teams: roots(TEAMS_MAX) } }))).toEqual([
      { code: "teams_too_many", path: ["teams"] },
    ]);
  });

  it("reports a total before the faults inside the teams", () => {
    expect(issues(document({ ...roots(TEAMS_MAX), "x y": {} }))).toEqual([
      { code: "teams_too_many", path: ["teams"] },
      { code: "name_invalid", path: ["teams", "x y"] },
    ]);
  });

  const hundreds = (count: number): Record<string, unknown> =>
    Object.fromEntries(Array.from({ length: count }, (_, index) => [`w${index}`, { role: "r", count: 100 }]));

  it("accepts the most positions, counting every numbered one in every team", () => {
    const value = document({ a: hundreds(5), b: { ...hundreds(4), teams: { c: { x: { role: "r", count: 100 } } } } });

    expect(normalised(value).positions).toHaveLength(POSITIONS_MAX);
  });

  it("positions_too_many for one position past the most, an entry without a count being one", () => {
    expect(issues(document({ a: hundreds(10), b: { one: { role: "r" } } }))).toEqual([
      { code: "positions_too_many", path: ["teams"] },
    ]);
  });

  it("counts no positions for an entry whose count is refused", () => {
    expect(issues(document({ a: hundreds(9), b: { teams: { c: { w: { role: "r", count: 101 } } } } }))).toEqual([
      { code: "count_out_of_range", path: ["teams", "b", "teams", "c", "w", "count"] },
    ]);
  });
});

// A random tree of teams with valid, distinct names. Position names start
// with "p" and team names with "t", and neither holds a dash, so no two
// entries give the same key.
type TeamTree = {
  readonly positions: Readonly<Record<string, { role: string; count?: number }>>;
  readonly teams?: TeamTrees;
};
type TeamTrees = Readonly<Record<string, TeamTree>>;

const positionEntries = fc.dictionary(
  fc.stringMatching(/^p[a-z0-9]{0,4}$/),
  fc.record(
    { role: fc.constantFrom("lead", "worker", "reviewer"), count: fc.integer({ min: 1, max: 3 }) },
    { requiredKeys: ["role"] },
  ),
  { maxKeys: 3 },
);
const { trees } = fc.letrec<{ tree: TeamTree; trees: TeamTrees }>((tie) => ({
  tree: fc.oneof(
    { maxDepth: 3 },
    fc.record({ positions: positionEntries }),
    fc.record({ positions: positionEntries, teams: tie("trees") }),
  ),
  trees: fc.dictionary(fc.stringMatching(/^t[a-z0-9]{0,4}$/), tie("tree"), { maxKeys: 3 }),
}));

function asFile(teams: TeamTrees): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(teams).map(([name, tree]) => [
      name,
      tree.teams === undefined ? { ...tree.positions } : { ...tree.positions, teams: asFile(tree.teams) },
    ]),
  );
}

function counted(teams: TeamTrees): number {
  return Object.values(teams).reduce(
    (total, tree) =>
      total +
      Object.values(tree.positions).reduce((sum, entry) => sum + (entry.count ?? 1), 0) +
      (tree.teams === undefined ? 0 : counted(tree.teams)),
    0,
  );
}

describe("normalising any valid tree", () => {
  it("gives one position per numbered entry, each key once, whatever the key order", () => {
    fc.assert(
      fc.property(trees, (teams) => {
        const value = document(asFile(teams));
        const topology = normalised(value);
        const keys = topology.positions.map((position) => position.key);

        expect(topology.positions).toHaveLength(counted(teams));
        expect(new Set(keys).size).toBe(keys.length);
        expect(normalised(reversed(value))).toEqual(topology);
      }),
    );
  });
});

describe("normalising any JSON value", () => {
  it("returns a result without throwing, whatever the key order", () => {
    const anything = fc.oneof(
      fc.jsonValue(),
      fc.record({ topology: fc.jsonValue(), teams: fc.dictionary(fc.string(), fc.jsonValue()) }),
      fc.record({
        topology: fc.constant("build"),
        teams: fc.dictionary(fc.string(), fc.dictionary(fc.string(), fc.jsonValue())),
      }),
    );

    fc.assert(
      fc.property(anything, (value) => {
        expect(normaliseTopology(reversed(value))).toEqual(normaliseTopology(value));
      }),
    );
  });
});
