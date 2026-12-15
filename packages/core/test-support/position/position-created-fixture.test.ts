import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StoredEvent } from "../../src/event/event.ts";
import { positionId } from "../../src/position-id/position-id.ts";
import { topologyName } from "../../src/topology-document/topology-names.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { at, command, made, type TopologyWorld, topologyWorld } from "../topology/topology-world.ts";

// The stored PositionCreated v1, written by version 1 and reopened by every
// later one. It is written as the code writes it: by the policy that follows
// an apply, here of a position in a sub-team, so its team path has two names.

const DOCUMENT = {
  topology: "build",
  teams: { payments: { teams: { api: { reviewer: { role: "worker" } } } } },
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
      topology: made(topologyName("build")),
      baseVersion: 0,
      document: DOCUMENT,
      appliedBy: { kind: "person", id: "ada" },
    },
    at(1_797_379_200_000),
  );
  const created = (result.ok ? result.value : []).filter((event) => event.type === "PositionCreated");
  const [event, ...rest] = created;
  if (event === undefined || rest.length > 0) throw new Error("Expected the apply to create one position");
  return event;
}

describe("the stored PositionCreated v1", () => {
  // While v1 is the version the code writes. When v2 arrives, this test moves
  // to the v2 fixture, and this one is only reopened.
  it("is what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();

    expect(eventFixture(written)).toEqual(written);
  });

  it("reopens: it appends to a fresh log unchanged and loads into the state it records", async () => {
    const fixture = readEventFixture("PositionCreated", 1);
    const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;

    await world.record([event], recordedAt);

    // Alone in a fresh log it is the first event; written after its apply, it was the second.
    expect(await world.log()).toEqual([{ ...fixture, sequence: 1 }]);
    const { state } = (await world.loadPosition(made(positionId(fixture.stream.id)))).model;
    expect(state).toEqual({ status: "created", ...fixture.payload });
    expect(state).toEqual({
      status: "created",
      topology: "build",
      topologyVersion: 1,
      key: "payments/api/reviewer",
      team: "payments/api",
      role: "worker",
    });
  });
});
