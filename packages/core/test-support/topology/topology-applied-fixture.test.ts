import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StoredEvent } from "../../src/event/event.ts";
import { topologyName } from "../../src/topology-document/topology-names.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { at, command, made, type TopologyWorld, topologyWorld } from "./topology-world.ts";

// The stored TopologyApplied v1, written by version 1 and reopened by every
// later one. The document gives every shape the payload can hold: a team with
// a parent and one without, a numbered position, a declared role beside the
// built-in ones, and grants with and without recipient roles.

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

describe("the stored TopologyApplied v1", () => {
  // While v1 is the version the code writes. When v2 arrives, this test moves
  // to the v2 fixture, and this one is only reopened.
  it("is what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();

    expect(eventFixture(written)).toEqual(written);
  });

  it("reopens: it appends to a fresh log unchanged and loads into the state it records", async () => {
    const fixture = readEventFixture("TopologyApplied", 1);
    const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;

    await world.record([event], recordedAt);

    expect(await world.log()).toEqual([fixture]);
    const { state } = (await world.load(BUILD)).model;
    expect(state).toEqual({ status: "applied", ...fixture.payload, earlier: [] });
    expect(state.status === "applied" && state.positions).toEqual([
      { key: "payments/api/reviewer", id: "position-1" },
      { key: "payments/lead", id: "position-2" },
      { key: "payments/workers-1", id: "position-3" },
      { key: "payments/workers-2", id: "position-4" },
    ]);
  });
});
