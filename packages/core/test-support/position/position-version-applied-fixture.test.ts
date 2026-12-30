import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StoredEvent } from "../../src/event/event.ts";
import { positionId } from "../../src/position-id/position-id.ts";
import { topologyName } from "../../src/topology-document/topology-names.ts";
import { readEventFixture } from "../fixtures/event-fixtures.ts";
import { at, command, made, type TopologyWorld, topologyWorld } from "../topology/topology-world.ts";

const APPLIED_AT = 1_797_379_200_000;

let world: TopologyWorld;
beforeEach(() => {
  world = topologyWorld();
});
afterEach(() => world.dispose());

async function writtenByThisVersion(): Promise<StoredEvent> {
  const apply = {
    topology: made(topologyName("build")),
    document: { topology: "build", teams: { payments: { worker: { role: "worker" } } } },
    appliedBy: { kind: "person", id: "owner" },
  } as const;
  made(await world.when({ ...apply, commandId: command("apply"), baseVersion: 0 }, at(APPLIED_AT)));
  made(await world.when({ ...apply, commandId: command("reapply"), baseVersion: 1 }, at(APPLIED_AT + 60_000)));
  const [event, ...rest] = (await world.log()).filter((each) => each.type === "PositionVersionApplied");
  if (event === undefined || rest.length > 0) throw new Error("Expected one version applied");
  return event;
}

describe("the stored PositionVersionApplied v1", () => {
  // While v1 is the version the code writes. When v2 arrives, this test moves
  // to the v2 fixture, and this one is only reopened.
  it("is what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();

    // The original fixture had no second TopologyApplied before the policy's event.
    const fixture = readEventFixture("PositionVersionApplied", 1);
    expect(written).toStrictEqual({ ...fixture, sequence: fixture.sequence + 1 });
  });

  it("reopens after the creation it follows: both append to a fresh log unchanged, and load into the version it records", async () => {
    const created = readEventFixture("PositionCreated", 1);
    const fixture = readEventFixture("PositionVersionApplied", 1);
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
    expect(state).toEqual({ status: "created", ...created.payload, origin: { kind: "apply" }, topologyVersion: 2 });
  });
});
