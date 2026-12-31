import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StoredEvent } from "../../src/event/event.ts";
import { positionId } from "../../src/position-id/position-id.ts";
import { topologyName } from "../../src/topology-document/topology-names.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { at, command, made, type TopologyWorld, topologyWorld } from "../topology/topology-world.ts";

// Re-apply drops the key with no session. Both versions reopen after its creation.

const APPLIED_AT = 1_797_379_200_000;
const BUILD = made(topologyName("build"));

let world: TopologyWorld;
beforeEach(() => {
  world = topologyWorld();
});
afterEach(() => world.dispose());

async function writtenByThisVersion(): Promise<StoredEvent> {
  const applied = await world.when(
    {
      commandId: command("apply"),
      topology: BUILD,
      baseVersion: 0,
      document: {
        topology: "build",
        teams: { payments: { worker: { role: "worker" }, zeta: { role: "worker" } } },
      },
      appliedBy: { kind: "person", id: "ada" },
    },
    at(APPLIED_AT),
  );
  if (!applied.ok) throw new Error(`Expected the first apply, got ${applied.error.code}`);
  const reapplied = await world.when(
    {
      commandId: command("reapply"),
      topology: BUILD,
      baseVersion: 1,
      document: { topology: "build", teams: { payments: { zeta: { role: "worker" } } } },
      appliedBy: { kind: "person", id: "ada" },
    },
    at(APPLIED_AT + 60_000),
  );
  if (!reapplied.ok) throw new Error(`Expected the re-apply, got ${reapplied.error.code}`);
  const [event, ...rest] = (await world.log()).filter((each) => each.type === "PositionRetired");
  if (event === undefined || rest.length > 0) throw new Error("Expected one retirement");
  return event;
}

describe("the stored PositionRetired", () => {
  it("records the apply in version 2", async () => {
    const written = await writtenByThisVersion();
    expect(written.v).toBe(2);
    expect(eventFixture(written)).toEqual(written);
  });

  it.each([1, 2])("reopens version %i after the creation it follows", async (version) => {
    const created = readEventFixture("PositionCreated", 1);
    const fixture = readEventFixture("PositionRetired", version);
    for (const each of [created, fixture]) {
      const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = each;
      await world.record([event], recordedAt);
    }

    // Written after its apply's topology event, its position's creation and its first owner's binding, it was the fourth;
    // after the creation alone it is the second.
    expect(await world.log()).toEqual([
      { ...created, sequence: 1 },
      { ...fixture, sequence: 2 },
    ]);
    expect(fixture.payload).toEqual(
      version === 1 ? { topologyVersion: 2 } : { topologyVersion: 2, ended: { by: "apply" } },
    );
    const { state } = (await world.loadPosition(made(positionId(fixture.stream.id)))).model;
    expect(state).toEqual({
      status: "retired",
      ...created.payload,
      origin: { kind: "apply" },
      retiredBy: "apply",
      retiredIn: 2,
    });
  });
});
