import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { topologyName } from "../../src/topology-document/topology-names.ts";
import { at, command, made, type TopologyWorld, topologyWorld } from "./topology-world.ts";

// Given no events, when this project's own topology file is applied, then its
// positions and the built-in roles' grants for its one team. The YAML is read
// here, as the CLI will read it: the core takes only the parsed value.

const FILE = new URL("../../../../topology/build.yaml", import.meta.url);

let world: TopologyWorld;
beforeEach(() => {
  world = topologyWorld();
});
afterEach(() => world.dispose());

describe("this project's topology, topology/build.yaml", () => {
  it("applies with four positions and the built-in roles' grants for the team", async () => {
    const document: unknown = parse(readFileSync(FILE, "utf8"));
    const build = made(topologyName("build"));

    const result = await world.when(
      {
        commandId: command("apply"),
        topology: build,
        baseVersion: 0,
        document,
        appliedBy: { kind: "person", id: "owner" },
      },
      at(5_000),
    );

    expect(result.ok).toBe(true);
    const { state } = (await world.load(build)).model;
    if (state.status !== "applied") throw new Error("Expected the topology to be applied");
    expect(state.positions).toEqual([
      { key: "politburo/builders-1", id: "position-1" },
      { key: "politburo/builders-2", id: "position-2" },
      { key: "politburo/builders-3", id: "position-3" },
      { key: "politburo/lead", id: "position-4" },
    ]);
    const team = ["politburo"];
    // No grant over the parent: the lead's team is at the root.
    expect(state.grants).toEqual([
      { kind: "direct", holder: { role: "lead", team: "politburo" }, scope: { teams: team } },
      { kind: "message", holder: { role: "lead", team: "politburo" }, scope: { teams: team } },
      { kind: "read_threads", holder: { role: "lead", team: "politburo" }, scope: { teams: team } },
      { kind: "message", holder: { role: "worker", team: "politburo" }, scope: { teams: team, roles: ["lead"] } },
      { kind: "read_threads", holder: { role: "worker", team: "politburo" }, scope: { teams: team } },
    ]);
  });
});
