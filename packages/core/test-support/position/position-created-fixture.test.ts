import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StoredEvent } from "../../src/event/event.ts";
import { parseEvent } from "../../src/model/model.ts";
import { Position } from "../../src/position/position.ts";
import { positionId } from "../../src/position-id/position-id.ts";
import { topologyName } from "../../src/topology-document/topology-names.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { at, command, made, type TopologyWorld, topologyWorld } from "../topology/topology-world.ts";

// The stored PositionCreated versions. Version 1 is written as the code
// writes it: by the policy that follows an apply, here of a position in a
// sub-team, so its team path has two names. The reader ships before the
// writer (#578), so version 2 is written by the upcaster from version 1.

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

describe("the stored PositionCreated versions", () => {
  // While v1 is the version the code writes. When the v2 writer arrives, this
  // test moves to the v2 fixture, and this one is only reopened.
  it("is what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();

    expect(written.v).toBe(1);
    expect(eventFixture(written)).toEqual(written);
  });

  it("upcasts the released fixture to version 2, adding the apply's origin and changing no other fact", () => {
    const original = readEventFixture("PositionCreated", 1);
    const current = parseEvent(Position, original);

    expect(current).toEqual({ ...original, v: 2, payload: { ...original.payload, origin: { kind: "apply" } } });
    expect(eventFixture(current)).toEqual(current);
  });

  it.each([1, 2])(
    "version %i reopens: it appends to a fresh log unchanged and loads into the state it records",
    async (version) => {
      const fixture = readEventFixture("PositionCreated", version);
      const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;

      await world.record([event], recordedAt);

      // Alone in a fresh log it is the first event; written after its apply, it was the second.
      expect(await world.log()).toEqual([{ ...fixture, sequence: 1 }]);
      const { state } = (await world.loadPosition(made(positionId(fixture.stream.id)))).model;
      expect(state).toEqual({
        status: "created",
        topology: "build",
        topologyVersion: 1,
        key: "payments/api/reviewer",
        team: "payments/api",
        role: "worker",
        origin: { kind: "apply" },
      });
    },
  );
});
