import { describe, expect, it } from "vitest";
import { normaliseTopology, storedNormalisedTopology, storedTopologyInvalid } from "./topology-document.ts";
import { parsePositionKey, parseTeamPath } from "./topology-names.ts";

// Given what the core recorded, when it is read back from storage, then the
// same value, or a refusal for anything the core would not have written.

describe("a stored team path", () => {
  it("is one or more names joined by /", () => {
    for (const path of ["payments", "payments/api", "a/b/c/d"])
      expect(parseTeamPath(path)).toEqual({ ok: true, value: path });
  });

  it("refuses an empty name anywhere, and a name outside the id syntax", () => {
    for (const path of ["", "/payments", "payments/", "payments//api", "pay ments", "-payments", "payments/api.v2"]) {
      expect(parseTeamPath(path)).toEqual({ ok: false, error: { code: "team_path_malformed" } });
    }
  });
});

describe("a stored position key", () => {
  it("is a team path, / and a segment", () => {
    const longest = "w".repeat(64);
    for (const key of ["payments/lead", "payments/workers-2", "payments/api/reviewer", `payments/${longest}-100`]) {
      expect(parsePositionKey(key)).toEqual({ ok: true, value: key });
    }
  });

  it("refuses a key without a team, an empty name anywhere, and a name outside the id syntax", () => {
    const tooLong = "w".repeat(65);
    for (const key of [
      "lead",
      "",
      "/lead",
      "payments/",
      "payments//lead",
      "payments/lead one",
      `payments/${tooLong}`,
      `payments/${tooLong}-1`,
      "payments/-1",
      `${tooLong}/lead`,
    ]) {
      expect(parsePositionKey(key)).toEqual({ ok: false, error: { code: "position_key_malformed" } });
    }
  });
});

describe("a stored normalised document", () => {
  const document = {
    topology: "build",
    teams: [{ path: "payments" }, { path: "payments/api", parent: "payments" }],
    positions: [{ key: "payments/api/lead", team: "payments/api", name: "lead", role: "lead" }],
    roles: [{ name: "lead", grants: [{ may: "message", over: "parent", to: ["lead"] }] }],
  };

  it("parses what normalising gave", () => {
    const normalised = normaliseTopology({
      topology: "build",
      teams: { payments: { teams: { api: { lead: { role: "lead" } } } } },
    });

    expect(normalised.ok && storedNormalisedTopology.parse(JSON.parse(JSON.stringify(normalised.value)))).toEqual(
      normalised.ok && normalised.value,
    );
    expect(storedNormalisedTopology.safeParse(document).success).toBe(true);
  });

  it("refuses an unknown key at every level, a parent given as null, and an empty `to`", () => {
    const [team, child] = document.teams;
    const [position] = document.positions;
    const [role] = document.roles;
    const [grant] = role?.grants ?? [];
    const refused = [
      { ...document, version: 1 },
      { ...document, teams: [{ ...team, depth: 1 }, child] },
      { ...document, teams: [{ ...team, parent: null }, child] },
      { ...document, positions: [{ ...position, count: 1 }] },
      { ...document, roles: [{ ...role, charter: "" }] },
      { ...document, roles: [{ ...role, grants: [{ ...grant, why: "" }] }] },
      { ...document, roles: [{ ...role, grants: [{ ...grant, to: [] }] }] },
      { ...document, positions: [{ ...position, key: "lead" }] },
    ];

    for (const value of refused) expect(storedNormalisedTopology.safeParse(value).success).toBe(false);
  });
});

describe("a stored topology_invalid", () => {
  it("parses what normalising refused with, and refuses no issues, an unknown code or an unknown key", () => {
    const refused = normaliseTopology({ topology: "build", teams: { payments: { lead: { count: 0 } } }, extra: 1 });
    const issue = { code: "key_unknown", path: ["extra"] };

    expect(refused.ok || storedTopologyInvalid.parse(JSON.parse(JSON.stringify(refused.error)))).toEqual(
      refused.ok || refused.error,
    );
    for (const value of [
      { code: "topology_invalid", issues: [] },
      { code: "topology_invalid", issues: [{ ...issue, code: "too_shiny" }] },
      { code: "topology_invalid", issues: [{ ...issue, path: [-1] }] },
      { code: "topology_invalid", issues: [issue], hint: "" },
    ]) {
      expect(storedTopologyInvalid.safeParse(value).success).toBe(false);
    }
  });
});
