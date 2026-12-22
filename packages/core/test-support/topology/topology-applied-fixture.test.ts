import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StoredEvent } from "../../src/event/event.ts";
import { topologyName } from "../../src/topology-document/topology-names.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { at, command, made, type TopologyWorld, topologyWorld } from "./topology-world.ts";

// The stored TopologyApplied of each released version. Version 1 was written
// by that version and is only reopened now, read through its upcaster as a
// first apply that added every key. Version 2 is what the code writes. The
// document gives every shape the payload can hold: a team with a parent and
// one without, a numbered position, a declared role beside the built-in ones,
// and grants with and without recipient roles.

const BUILD = made(topologyName("build"));

const DOCUMENT = {
  topology: "build",
  teams: {
    payments: {
      lead: { role: "lead" },
      workers: { role: "worker", count: 2 },
      teams: { api: { reviewer: { role: "reviewer" } } },
    },
  },
  roles: {
    reviewer: {
      grants: [
        { may: "message", over: "team", to: ["lead"] },
        { may: "read_threads", over: "parent" },
      ],
    },
  },
};

let world: TopologyWorld;
beforeEach(() => {
  world = topologyWorld();
});
afterEach(() => world.dispose());

async function writtenByThisVersion(): Promise<StoredEvent> {
  const result = await world.when(
    {
      commandId: command("apply"),
      topology: BUILD,
      baseVersion: 0,
      document: DOCUMENT,
      appliedBy: { kind: "person", id: "ada" },
    },
    at(1_765_756_800_000),
  );
  // The apply's own event comes first; the positions it creates follow it.
  const [event] = result.ok ? result.value : [];
  if (event?.type !== "TopologyApplied") throw new Error("Expected the apply to record TopologyApplied first");
  return event;
}

const KEYS = ["payments/api/reviewer", "payments/lead", "payments/workers-1", "payments/workers-2"];
const POSITIONS = KEYS.map((key, index) => ({ key, id: `position-${index + 1}` }));

/** Appends a stored fixture to the world's fresh log, recorded when the fixture says, and gives the log. */
async function reopen(fixture: StoredEvent): Promise<readonly StoredEvent[]> {
  const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;
  await world.record([event], recordedAt);
  return world.log();
}

describe("the stored TopologyApplied v1", () => {
  it("reopens: it appends to a fresh log unchanged", async () => {
    const fixture = readEventFixture("TopologyApplied", 1);

    expect(await reopen(fixture)).toEqual([fixture]);
    expect(Object.keys(fixture.payload)).toEqual(["version", "document", "grants", "positions", "appliedBy"]);
  });

  it("loads through its upcaster as a first apply: every key added, in the map's order, and none kept", async () => {
    const fixture = readEventFixture("TopologyApplied", 1);
    await reopen(fixture);

    const { state } = (await world.load(BUILD)).model;
    expect(state).toEqual({ status: "applied", ...fixture.payload, added: KEYS, kept: [], earlier: [] });
    expect(state.status === "applied" && state.positions).toEqual(POSITIONS);
  });
});

describe("the stored TopologyApplied v2", () => {
  // While v2 is the version the code writes. When v3 arrives, this test moves
  // to the v3 fixture, and this one is only reopened.
  it("is what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();

    expect(eventFixture(written)).toEqual(written);
  });

  it("reopens: it appends to a fresh log unchanged and loads into the state it records", async () => {
    const fixture = readEventFixture("TopologyApplied", 2);

    expect(await reopen(fixture)).toEqual([fixture]);
    const { state } = (await world.load(BUILD)).model;
    expect(state).toEqual({ status: "applied", ...fixture.payload, earlier: [] });
    expect(state.status === "applied" && [state.positions, state.added, state.kept]).toEqual([POSITIONS, KEYS, []]);
  });
});
