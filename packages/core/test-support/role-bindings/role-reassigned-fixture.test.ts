import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StoredEvent } from "../../src/event/event.ts";
import { topologyName } from "../../src/topology-document/topology-names.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { at, command, made, noNewIds, type TopologyWorld, topologyWorld } from "../topology/topology-world.ts";

// The stored RoleReassigned v1, written by version 1 and reopened by every
// later one. It is written as the code writes it: by ReassignRole, which takes
// the first owner's binding over for the deployment's owner once the person
// was removed from the deployment.

const BUILD = made(topologyName("build"));
const AT = 1_797_379_200_000;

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
      document: { topology: "build", teams: { payments: { lead: { role: "lead" } } } },
      appliedBy: { kind: "person", id: "ada" },
    },
    at(AT),
  );
  if (!applied.ok) throw new Error(`Expected an apply, got ${applied.error.code}`);
  const reassigned = await world.reassign(
    {
      commandId: command("reassign"),
      topology: BUILD,
      role: "owner",
      from: "ada",
      to: "owner",
      reason: "removed",
      judged: ["ada"],
    },
    noNewIds(AT + 60_000),
  );
  if (!reassigned.ok) throw new Error(`Expected a reassignment, got ${reassigned.error.code}`);
  const [event, ...rest] = reassigned.value;
  if (event?.type !== "RoleReassigned" || rest.length > 0)
    throw new Error("Expected the takeover to record one RoleReassigned");
  return event;
}

describe("the stored RoleReassigned v1", () => {
  // While v1 is the version the code writes. When v2 arrives, this test moves
  // to the v2 fixture, and this one is only reopened.
  it("is what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();

    expect(eventFixture(written)).toEqual(written);
  });

  it("reopens after the first owner's binding: both append to a fresh log unchanged and load as the deployment's owner", async () => {
    const first = readEventFixture("RoleBound", 1);
    const fixture = readEventFixture("RoleReassigned", 1);
    const { streamVersion: _firstVersion, sequence: _firstSequence, recordedAt, ...opened } = first;
    await world.record([opened], recordedAt);
    const { streamVersion: _version, sequence: _sequence, recordedAt: reassignedAt, ...event } = fixture;
    await world.record([event], reassignedAt);

    // Written after an apply, its position and the first owner's binding it
    // was the fourth; after the binding alone it is the second.
    expect(await world.log()).toEqual([
      { ...first, sequence: 1 },
      { ...fixture, sequence: 2 },
    ]);
    const { model } = await world.loadRoleBindings(BUILD);
    expect(model.state).toEqual({ status: "bound", bindings: [{ person: "owner", role: "owner" }] });
    expect(fixture.payload).toEqual({ role: "owner", from: "ada", to: "owner", reason: "removed" });
    expect(fixture.assertedBy).toEqual({ kind: "control_plane" });
  });
});
