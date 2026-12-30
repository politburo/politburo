import fc from "fast-check";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { JsonObject } from "../json/json.ts";
import { parsePlainJson } from "../json/plain-json.ts";
import type { Result } from "../result/result.ts";
import {
  GRANT_TO_MAX,
  type GroupDocument,
  type NormalisedTopology,
  normaliseTopology,
  POSITION_COUNT_MAX,
  POSITIONS_MAX,
  ROLE_GRANTS_MAX,
  ROLES_MAX,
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

function withRoles(roles: unknown, teams: unknown = {}): unknown {
  return { topology: "build", teams, roles };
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

/** The built-in roles as a normalised document records them. */
const LEAD = {
  name: "lead",
  grants: [
    { may: "direct", over: "subtree" },
    { may: "message", over: "parent", to: ["lead"] },
    { may: "message", over: "subtree" },
    { may: "read_threads", over: "subtree" },
  ],
};
const WORKER = {
  name: "worker",
  grants: [
    { may: "message", over: "team", to: ["lead"] },
    { may: "read_threads", over: "team" },
  ],
};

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
      roles: [LEAD, WORKER],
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
      roles: [LEAD, WORKER],
    });
  });

  it("numbers an entry with a count of 1, so raising the count renames nothing", () => {
    expect(normalised(document({ a: { w: { role: "worker", count: 1 } } })).positions).toEqual([
      { key: "a/w-1", team: "a", name: "w", role: "worker" },
    ]);
  });

  it("accepts a topology with no teams, and a team with no positions", () => {
    expect(normalised(document({}))).toEqual({ topology: "build", teams: [], positions: [], roles: [] });
    expect(normalised(document({ a: { teams: {} } }))).toEqual({
      topology: "build",
      teams: [{ path: "a" }],
      positions: [],
      roles: [],
    });
  });

  it("gives the same document whatever the order of keys in the file", () => {
    const value = document({
      b: { y: { role: "worker" }, x: { role: "worker", count: 2 } },
      a: { teams: { d: {}, c: {} } },
    });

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
    expectTypeOf(normaliseTopology).returns.toEqualTypeOf<Result<GroupDocument, TopologyInvalid>>();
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
    expect(issues(document({ a: { w: { role: "worker", count } } }))).toEqual([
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
    ["template in a position", { a: { w: { role: "worker", template: "sandbox" } } }, ["teams", "a", "w", "template"]],
    ["teams in a position", { a: { w: { role: "worker", teams: {} } } }, ["teams", "a", "w", "teams"]],
  ])("key_unknown for %s", (_name, teams, path) => {
    expect(issues(document(teams))).toEqual([{ code: "key_unknown", path }]);
  });

  it("key_unknown for an own __proto__ key in the document and in a position", () => {
    expect(issues(JSON.parse('{"topology":"build","teams":{},"__proto__":{}}'))).toEqual([
      { code: "key_unknown", path: ["__proto__"] },
    ]);
    expect(issues(JSON.parse('{"topology":"build","teams":{"a":{"w":{"role":"worker","__proto__":{}}}}}'))).toEqual([
      { code: "key_unknown", path: ["teams", "a", "w", "__proto__"] },
    ]);
  });

  it.each([
    ["an empty topology name", { topology: "", teams: {} }, ["topology"]],
    ["a topology name with a space", { topology: "a b", teams: {} }, ["topology"]],
    ["a topology name one past the longest id", { topology: "a".repeat(65), teams: {} }, ["topology"]],
    ["a team name with a slash", document({ "a/b": {} }), ["teams", "a/b"]],
    ["a sub-team name with a space", document({ a: { teams: { "b c": {} } } }), ["teams", "a", "teams", "b c"]],
    ["a position name starting with a dash", document({ a: { "-w": { role: "worker" } } }), ["teams", "a", "-w"]],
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
    expect(issues(JSON.parse('{"topology":"build","teams":{"a":{"__proto__":{"role":"worker"}}}}'))).toEqual([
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

    const value = { topology: name, teams: { [name]: { [name]: { role: name } } }, roles: { [name]: { grants: [] } } };

    expect(normalised(value).positions).toEqual([{ key: `${name}/${name}`, team: name, name, role: name }]);
  });

  it("key_duplicate for an entry whose key another entry gives, even with a count of 1", () => {
    expect(issues(document({ a: { w: { role: "worker", count: 2 }, "w-2": { role: "worker" } } }))).toEqual([
      { code: "key_duplicate", path: ["teams", "a", "w-2"] },
    ]);
    expect(issues(reversed(document({ a: { w: { role: "worker", count: 1 }, "w-1": { role: "worker" } } })))).toEqual([
      { code: "key_duplicate", path: ["teams", "a", "w-1"] },
    ]);
  });

  it("key_duplicate for a position whose key is a sub-team's path", () => {
    expect(issues(document({ a: { api: { role: "worker" }, teams: { api: {} } } }))).toEqual([
      { code: "key_duplicate", path: ["teams", "a", "api"] },
    ]);
    expect(issues(document({ a: { w: { role: "worker", count: 3 }, teams: { "w-3": {} } } }))).toEqual([
      { code: "key_duplicate", path: ["teams", "a", "w"] },
    ]);
  });

  it("allows the same name in two teams, and an entry whose numbered keys miss the other entries", () => {
    const value = document({
      a: { w: { role: "worker", count: 2 }, "w-3": { role: "worker" } },
      b: { w: { role: "worker" } },
    });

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
          ops: { role: "worker", count: 2 },
          "ops-1": { role: "worker" },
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
    expect(issues(document({ a: { w: { role: "worker", count: 2 ** 60 } } }))).toEqual([
      { code: "count_out_of_range", path: ["teams", "a", "w", "count"] },
    ]);
  });
});

describe("a document's bounds", () => {
  it.each([1, POSITION_COUNT_MAX])("accepts a count of %i", (count) => {
    expect(normalised(document({ a: { w: { role: "worker", count } } })).positions).toHaveLength(count);
  });

  it.each([0, -1, POSITION_COUNT_MAX + 1])("count_out_of_range for a count of %i", (count) => {
    expect(issues(document({ a: { w: { role: "worker", count } } }))).toEqual([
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
        .replace('"t1":{', '"t1":{"w x":{"role":"worker"},"v":{"role":3},'),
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
    Object.fromEntries(Array.from({ length: count }, (_, index) => [`w${index}`, { role: "worker", count: 100 }]));

  it("accepts the most positions, counting every numbered one in every team", () => {
    const value = document({
      a: hundreds(5),
      b: { ...hundreds(4), teams: { c: { x: { role: "worker", count: 100 } } } },
    });

    expect(normalised(value).positions).toHaveLength(POSITIONS_MAX);
  });

  it("positions_too_many for one position past the most, an entry without a count being one", () => {
    expect(issues(document({ a: hundreds(10), b: { one: { role: "worker" } } }))).toEqual([
      { code: "positions_too_many", path: ["teams"] },
    ]);
  });

  it("counts no positions for an entry whose count is refused", () => {
    expect(issues(document({ a: hundreds(9), b: { teams: { c: { w: { role: "worker", count: 101 } } } } }))).toEqual([
      { code: "count_out_of_range", path: ["teams", "b", "teams", "c", "w", "count"] },
    ]);
  });

  it("counts an entry whose count is undefined as one position, as the schema reads it", () => {
    expect(issues(document({ a: hundreds(10), b: { one: { role: "worker", count: undefined } } }))).toEqual([
      { code: "positions_too_many", path: ["teams"] },
    ]);
  });

  const declared = (count: number): Record<string, unknown> =>
    Object.fromEntries(Array.from({ length: count }, (_, index) => [`r${index}`, { grants: [] }]));

  it("accepts the most roles", () => {
    expect(normalised(withRoles(declared(ROLES_MAX))).roles).toHaveLength(ROLES_MAX);
  });

  it("roles_too_many for one role past the most", () => {
    expect(issues(withRoles(declared(ROLES_MAX + 1)))).toEqual([{ code: "roles_too_many", path: ["roles"] }]);
  });

  it("does not count a built-in role the file uses without declaring", () => {
    const value = withRoles(declared(ROLES_MAX), { a: { lead: { role: "lead" }, w: { role: "worker" } } });

    expect(normalised(value).roles).toHaveLength(ROLES_MAX + 2);
  });

  const grants = (count: number): readonly unknown[] =>
    Array.from({ length: count }, () => ({ may: "message", over: "team" }));

  it("accepts the most grants in a role", () => {
    const many = Array.from({ length: ROLE_GRANTS_MAX }, (_, index) => ({
      may: "message",
      over: "team",
      to: [`r${index}`],
    }));

    const roles = normalised(withRoles({ ...declared(ROLE_GRANTS_MAX), x: { grants: many } })).roles;

    expect(roles.find((role) => role.name === "x")?.grants).toHaveLength(ROLE_GRANTS_MAX);
  });

  it("grants_too_many for one grant past the most, reported with the faults inside the list", () => {
    expect(issues(withRoles({ x: { grants: grants(ROLE_GRANTS_MAX + 1) } }))).toEqual([
      { code: "grants_too_many", path: ["roles", "x", "grants"] },
    ]);
    expect(issues(withRoles({ x: { grants: [...grants(ROLE_GRANTS_MAX), { may: "x", over: "team" }] } }))).toEqual([
      { code: "grants_too_many", path: ["roles", "x", "grants"] },
      { code: "kind_unknown", path: ["roles", "x", "grants", ROLE_GRANTS_MAX, "may"] },
    ]);
  });

  const recipients = (count: number): Record<string, unknown> => ({
    ...declared(count),
    x: { grants: [{ may: "message", over: "team", to: Object.keys(declared(count)) }] },
  });

  it("accepts the most role names in one grant's to", () => {
    const x = normalised(withRoles(recipients(GRANT_TO_MAX))).roles.find((role) => role.name === "x");

    expect(x?.grants[0]?.to).toHaveLength(GRANT_TO_MAX);
  });

  it.each([0, GRANT_TO_MAX + 1])("recipient_roles_out_of_range for a to of %i role names", (count) => {
    expect(issues(withRoles(recipients(count)))).toEqual([
      { code: "recipient_roles_out_of_range", path: ["roles", "x", "grants", 0, "to"] },
    ]);
  });
});

describe("roles in a document", () => {
  it("records a declared role, its grants sorted and each to sorted, without repeats", () => {
    const value = withRoles(
      {
        supervisor: {
          grants: [
            { may: "message", over: "team" },
            { may: "direct", over: "team", to: ["worker", "lead", "worker"] },
            { may: "message", over: "team" },
            { may: "direct", over: "team", to: ["lead", "worker"] },
          ],
        },
      },
      { a: { s: { role: "supervisor" } } },
    );

    expect(normalised(value).roles).toContainEqual({
      name: "supervisor",
      grants: [
        { may: "direct", over: "team", to: ["lead", "worker"] },
        { may: "message", over: "team" },
      ],
    });
  });

  it("sorts a grant for every role before one narrowed by to", () => {
    const value = withRoles({
      x: {
        grants: [
          { may: "message", over: "team", to: ["x"] },
          { may: "message", over: "team" },
        ],
      },
    });

    expect(normalised(value).roles).toEqual([
      {
        name: "x",
        grants: [
          { may: "message", over: "team" },
          { may: "message", over: "team", to: ["x"] },
        ],
      },
    ]);
  });

  it("accepts every kind and every scope, and a role with no grants", () => {
    const every = ["direct", "message", "read_threads"].flatMap((may) =>
      ["parent", "subtree", "team", "topology"].map((over) => ({ may, over })),
    );

    expect(normalised(withRoles({ x: { grants: [...every].reverse() }, y: { grants: [] } })).roles).toEqual([
      { name: "x", grants: every },
      { name: "y", grants: [] },
    ]);
  });

  it.each([
    ["no position and no role", {}, {}, []],
    ["a lead position", { a: { l: { role: "lead" } } }, {}, ["lead"]],
    ["a worker position, whose role's to names the lead", { a: { w: { role: "worker" } } }, {}, ["lead", "worker"]],
    [
      "a declared role whose to names the worker, whose to names the lead",
      {},
      { x: { grants: [{ may: "direct", over: "team", to: ["worker"] }] } },
      ["lead", "worker", "x"],
    ],
    ["a declared role that names none", {}, { x: { grants: [{ may: "direct", over: "team" }] } }, ["x"]],
  ])("includes the built-in roles named, and only those, given %s", (_name, teams, roles, names) => {
    expect(normalised(withRoles(roles, teams)).roles.map((role) => role.name)).toEqual(names);
  });

  it("includes a built-in role with its grants, so the document is self-contained", () => {
    expect(normalised(withRoles({}, { a: { w: { role: "worker" } } })).roles).toEqual([LEAD, WORKER]);
  });

  it("replaces a built-in role with a declared role of the same name", () => {
    const lead = { name: "lead", grants: [{ may: "message", over: "team" }] };

    expect(normalised(withRoles({ lead: { grants: lead.grants } }, { a: { l: { role: "lead" } } })).roles).toEqual([
      lead,
    ]);
    expect(normalised(withRoles({ lead: { grants: lead.grants } }, { a: { w: { role: "worker" } } })).roles).toEqual([
      lead,
      WORKER,
    ]);
  });

  it("gives the same roles whatever the order of keys in the file", () => {
    const value = withRoles(
      { y: { grants: [{ over: "team", may: "message", to: ["x", "worker"] }] }, x: { grants: [] } },
      { b: { w: { role: "y" } }, a: { l: { role: "lead" } } },
    );

    expect(normalised(reversed(value))).toEqual(normalised(value));
  });
});

describe("a document's faults in roles", () => {
  it("role_unknown for a position's role that is neither declared nor built in", () => {
    expect(issues(document({ a: { w: { role: "reviewer" } } }))).toEqual([
      { code: "role_unknown", path: ["teams", "a", "w", "role"] },
    ]);
    expect(issues(withRoles({ x: { grants: [] } }, { a: { teams: { b: { w: { role: "y", count: 2 } } } } }))).toEqual([
      { code: "role_unknown", path: ["teams", "a", "teams", "b", "w", "role"] },
    ]);
  });

  it("role_unknown for a role in a grant's to that is neither declared nor built in", () => {
    const value = withRoles({ x: { grants: [{ may: "direct", over: "team", to: ["worker", "y", "x"] }] } });

    expect(issues(value)).toEqual([{ code: "role_unknown", path: ["roles", "x", "grants", 0, "to", 1] }]);
  });

  it("reads roles given as undefined as absent, so only the built-in roles exist", () => {
    expect(issues({ topology: "build", teams: { a: { w: { role: "y" } } }, roles: undefined })).toEqual([
      { code: "role_unknown", path: ["teams", "a", "w", "role"] },
    ]);
  });

  it("not_object for roles that are not a map, and no role is then reported unknown", () => {
    expect(issues(withRoles([], { a: { w: { role: "y" } } }))).toEqual([{ code: "not_object", path: ["roles"] }]);
  });

  it("name_invalid, not role_unknown, for a role that is not a name, declared or named", () => {
    expect(issues(withRoles({ "a b": { grants: [] } }, { a: { w: { role: "a b" } } }))).toEqual([
      { code: "name_invalid", path: ["roles", "a b"] },
      { code: "name_invalid", path: ["teams", "a", "w", "role"] },
    ]);
    expect(issues(withRoles({ x: { grants: [{ may: "direct", over: "team", to: ["a/b"] }] } }))).toEqual([
      { code: "name_invalid", path: ["roles", "x", "grants", 0, "to", 0] },
    ]);
  });

  it("name_invalid for an own __proto__ key as a role, which a Zod record would drop", () => {
    expect(issues(JSON.parse('{"topology":"build","teams":{},"roles":{"__proto__":{"grants":[]}}}'))).toEqual([
      { code: "name_invalid", path: ["roles", "__proto__"] },
    ]);
  });

  it.each([
    ["kind_unknown for a kind of no meaning", { may: "assign", over: "team" }, "kind_unknown", "may"],
    ["kind_unknown for a kind in another case", { may: "Direct", over: "team" }, "kind_unknown", "may"],
    ["scope_unknown for a scope of no meaning", { may: "direct", over: "workspace" }, "scope_unknown", "over"],
    ["not_string for a kind given as a number", { may: 3, over: "team" }, "not_string", "may"],
    ["not_string for a scope given as a list", { may: "direct", over: ["team"] }, "not_string", "over"],
    ["key_missing for a grant without a kind", { over: "team" }, "key_missing", "may"],
    ["key_missing for a grant without a scope", { may: "direct" }, "key_missing", "over"],
    [
      "key_unknown for a key of no meaning in a grant",
      { may: "direct", over: "team", pin: true },
      "key_unknown",
      "pin",
    ],
    ["not_list for a to given as a string", { may: "direct", over: "team", to: "worker" }, "not_list", "to"],
  ])("%s", (_name, grant, code, key) => {
    expect(issues(withRoles({ x: { grants: [grant] } }))).toEqual([{ code, path: ["roles", "x", "grants", 0, key] }]);
  });

  it.each([
    ["not_object for a role given as a list", { x: [] }, "not_object", ["roles", "x"]],
    [
      "not_object for a grant given as a string",
      { x: { grants: ["direct"] } },
      "not_object",
      ["roles", "x", "grants", 0],
    ],
    ["not_list for grants given as a map", { x: { grants: {} } }, "not_list", ["roles", "x", "grants"]],
    ["key_missing for a role without grants", { x: {} }, "key_missing", ["roles", "x", "grants"]],
    [
      "key_unknown for charter text in a role",
      { x: { grants: [], charter: "" } },
      "key_unknown",
      ["roles", "x", "charter"],
    ],
  ])("%s", (_name, roles, code, path) => {
    expect(issues(withRoles(roles))).toEqual([{ code, path }]);
  });

  it("reports every fault in roles and positions together, sorted by path, whatever the key order", () => {
    const value = withRoles(
      {
        sup: {
          grants: [
            { may: "assign", over: "team", to: ["boss", "worker"] },
            { may: "direct", over: "everyone", to: [] },
          ],
        },
        "x y": { grants: [] },
        z: { grants: {} },
      },
      { pay: { s: { role: "sup" }, b: { role: "boss" }, c: { role: "x y" } } },
    );
    const expected = [
      { code: "kind_unknown", path: ["roles", "sup", "grants", 0, "may"] },
      { code: "role_unknown", path: ["roles", "sup", "grants", 0, "to", 0] },
      { code: "scope_unknown", path: ["roles", "sup", "grants", 1, "over"] },
      { code: "recipient_roles_out_of_range", path: ["roles", "sup", "grants", 1, "to"] },
      { code: "name_invalid", path: ["roles", "x y"] },
      { code: "not_list", path: ["roles", "z", "grants"] },
      { code: "role_unknown", path: ["teams", "pay", "b", "role"] },
      { code: "name_invalid", path: ["teams", "pay", "c", "role"] },
    ];

    expect(issues(value)).toEqual(expected);
    expect(issues(reversed(value))).toEqual(expected);
  });
});

// A random tree of teams with valid, distinct names. Position names start
// with "p" and team names with "t", and neither holds a dash, so no two
// entries give the same key. It stays within the bounds: at most four levels
// of three teams (120) with three entries of a count up to 2 each (720
// positions).
type TeamTree = {
  readonly positions: Readonly<Record<string, { role: string; count?: number }>>;
  readonly teams?: TeamTrees;
};
type TeamTrees = Readonly<Record<string, TeamTree>>;

const positionEntries = fc.dictionary(
  fc.stringMatching(/^p[a-z0-9]{0,4}$/),
  fc.record(
    { role: fc.constantFrom("lead", "worker"), count: fc.integer({ min: 1, max: 2 }) },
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
      fc.record({
        topology: fc.constant("build"),
        teams: fc.dictionary(fc.string(), fc.dictionary(fc.string(), fc.record({ role: fc.jsonValue() }))),
        roles: fc.dictionary(
          fc.string(),
          fc.oneof(
            fc.jsonValue(),
            fc.record({
              grants: fc.array(fc.dictionary(fc.constantFrom("may", "over", "to", "x"), fc.jsonValue())),
            }),
          ),
        ),
      }),
    );

    fc.assert(
      fc.property(anything, (value) => {
        expect(normaliseTopology(reversed(value))).toEqual(normaliseTopology(value));
      }),
    );
  });
});

describe("limits in a document", () => {
  it("records the limits the top level and each team set, as the file names them, in one order whatever the file's", () => {
    const given = {
      topology: "build",
      limits: { mail_not_taken: 10, pair_per_hour: "none" },
      teams: {
        pay: {
          lead: { role: "lead" },
          limits: { sender_per_day: 500 },
          teams: { api: { limits: { pair_per_day: 1 } } },
        },
        ops: { lead: { role: "lead" }, limits: { sender_per_hour: 7 } },
        dev: { lead: { role: "lead" } },
      },
    };

    const expected = {
      limits: { pair_per_hour: "none", mail_not_taken: 10 },
      teamLimits: [
        { team: "ops", limits: { sender_per_hour: 7 } },
        { team: "pay", limits: { sender_per_day: 500 } },
        { team: "pay/api", limits: { pair_per_day: 1 } },
      ],
    };
    const { limits, teamLimits } = normalised(given);
    expect({ limits, teamLimits }).toEqual(expected);
    expect(Object.keys(limits ?? {})).toEqual(["pair_per_hour", "mail_not_taken"]);
    expect(normalised(reversed(given))).toEqual(normalised(given));
  });

  it("keeps a team's limits apart from the teams, so the teams are those of the same file with none", () => {
    const without = { topology: "build", teams: { pay: { lead: { role: "lead" } } } };
    const withLimits = { topology: "build", teams: { pay: { lead: { role: "lead" }, limits: { pair_per_hour: 5 } } } };

    const { teamLimits, ...rest } = normalised(withLimits);
    expect(rest).toEqual(normalised(without));
    expect(teamLimits).toEqual([{ team: "pay", limits: { pair_per_hour: 5 } }]);
  });

  it("records no limits at all for a file that sets none, or only an empty set", () => {
    for (const given of [
      { topology: "build", teams: { pay: {} } },
      { topology: "build", limits: {}, teams: { pay: { limits: {} } } },
    ]) {
      const result = normalised(given);
      expect([Object.hasOwn(result, "limits"), Object.hasOwn(result, "teamLimits")]).toEqual([false, false]);
    }
  });

  it("takes each of the five limits, at the least value of one and at none", () => {
    for (const name of ["pair_per_hour", "pair_per_day", "sender_per_hour", "sender_per_day", "mail_not_taken"]) {
      expect(normalised({ topology: "build", limits: { [name]: 1 }, teams: {} }).limits).toEqual({ [name]: 1 });
      expect(normalised({ topology: "build", limits: { [name]: "none" }, teams: {} }).limits).toEqual({
        [name]: "none",
      });
    }
  });

  it.each([
    ["zero, one below the least", 0],
    ["a negative number", -1],
    ["a fraction", 1.5],
    ["a number past the safe integers", 2 ** 53],
    ["a string other than none", "None"],
    ["null", null],
    ["a list", [1]],
  ])("limit_invalid for %s", (_name, value) => {
    expect(issues({ topology: "build", limits: { pair_per_hour: value }, teams: {} })).toEqual([
      { code: "limit_invalid", path: ["limits", "pair_per_hour"] },
    ]);
    expect(issues(document({ a: { limits: { mail_not_taken: value } } }))).toEqual([
      { code: "limit_invalid", path: ["teams", "a", "limits", "mail_not_taken"] },
    ]);
  });

  it("limit_fixed for the minute's limit, whatever its value, at the top and in a team", () => {
    for (const value of [30, "none", 0]) {
      expect(issues({ topology: "build", limits: { sender_per_minute: value }, teams: {} })).toEqual([
        { code: "limit_fixed", path: ["limits", "sender_per_minute"] },
      ]);
      expect(issues(document({ a: { limits: { sender_per_minute: value } } }))).toEqual([
        { code: "limit_fixed", path: ["teams", "a", "limits", "sender_per_minute"] },
      ]);
    }
  });

  it.each([
    ["the code's own name", { pairPerHour: 5 }, "pairPerHour"],
    ["the kebab-case name", { "pair-per-hour": 5 }, "pair-per-hour"],
    ["a limit of no meaning", { per_week: 5 }, "per_week"],
  ])("key_unknown for %s in limits", (_name, limits, key) => {
    expect(issues({ topology: "build", limits, teams: {} })).toEqual([{ code: "key_unknown", path: ["limits", key] }]);
  });

  it("not_object for limits that are not a map", () => {
    expect(issues({ topology: "build", limits: [], teams: {} })).toEqual([{ code: "not_object", path: ["limits"] }]);
    expect(issues(document({ a: { limits: 5 } }))).toEqual([{ code: "not_object", path: ["teams", "a", "limits"] }]);
  });

  it("key_reserved for a position named limits, refused at the key as a word a team now keeps, never read as a position", () => {
    for (const position of [{ role: "worker" }, { role: "worker", count: 2 }, { role: "nobody" }, { role: 5, x: 1 }]) {
      // Never surveyed as a position either: its role is not looked up, and it counts toward no bound.
      expect(issues(document({ a: { limits: position } }))).toEqual([
        { code: "key_reserved", path: ["teams", "a", "limits"] },
      ]);
    }
    expect(issues(document({ a: { teams: { b: { limits: { role: "lead" } } } } }))).toEqual([
      { code: "key_reserved", path: ["teams", "a", "teams", "b", "limits"] },
    ]);
  });

  it("key_unknown, not key_reserved, for a role among the top level's limits, where no position stands", () => {
    expect(issues({ topology: "build", limits: { role: "worker" }, teams: {} })).toEqual([
      { code: "key_unknown", path: ["limits", "role"] },
    ]);
  });

  it("names limits as a team, since only a team's own keys are reserved", () => {
    expect(normalised(document({ limits: { lead: { role: "lead" } } })).teams).toEqual([{ path: "limits" }]);
  });
});
