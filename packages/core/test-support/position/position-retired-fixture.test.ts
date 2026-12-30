import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StoredEvent } from "../../src/event/event.ts";
import { positionId } from "../../src/position-id/position-id.ts";
import { topologyName } from "../../src/topology-document/topology-names.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { at, command, made, type TopologyWorld, topologyWorld } from "../topology/topology-world.ts";

// The stored PositionRetired v1, written by version 1 and reopened by every
// later one. It is written as the code writes it: by a re-apply whose
// document drops a key nothing holds, a minute after the first apply created
// its position, through the apply's policy that retires it.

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

describe("the stored PositionRetired v1", () => {
  // While v1 is the version the code writes. When the v2 writer arrives, this test moves
  // to the v2 fixture, and this one is only reopened.
  it("is what the code writes now, field for field but for its place in the log", async () => {
    const written = await writtenByThisVersion();

    // The fixture was written by the Position model's decision, recorded after
    // the first apply's three events. Written now by the re-apply's policy, it
    // follows a kept position too, the second the first apply created, and
    // the re-apply's own TopologyApplied and the kept position's
    // PositionVersionApplied: its sequence is the scenario's, not the code's,
    // three more, and every other field exact.
    expect(written.v).toBe(1);
    const fixture = eventFixture(written);
    expect(written.sequence).toBe(fixture.sequence + 3);
    expect({ ...fixture, sequence: written.sequence }).toEqual(written);
  });

  it("reopens after the creation it follows: both append to a fresh log unchanged, and load into the retired position", async () => {
    const created = readEventFixture("PositionCreated", 1);
    const fixture = readEventFixture("PositionRetired", 1);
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
    expect(fixture.payload).toEqual({ topologyVersion: 2 });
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
