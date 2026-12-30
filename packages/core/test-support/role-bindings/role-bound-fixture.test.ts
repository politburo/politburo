import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StoredEvent } from "../../src/event/event.ts";
import { parseEvent } from "../../src/model/model.ts";
import { RoleBindings } from "../../src/role-bindings/role-bindings.ts";
import { topologyName } from "../../src/topology-document/topology-names.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { at, command, made, type TopologyWorld, topologyWorld } from "../topology/topology-world.ts";

// The stored RoleBound v1, written by version 1 and reopened by every later
// one. It is written as the code writes a topology's first binding: by the
// policy that follows its first apply, after the apply's one position.

const BUILD = made(topologyName("build"));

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
      document: { topology: "build", teams: { payments: { lead: { role: "lead" } } } },
      appliedBy: { kind: "person", id: "ada" },
    },
    at(1_797_379_200_000),
  );
  const bound = (result.ok ? result.value : []).filter((event) => event.type === "RoleBound");
  const [event, ...rest] = bound;
  if (event === undefined || rest.length > 0) throw new Error("Expected the apply to bind one owner");
  return event;
}

describe("the stored RoleBound versions", () => {
  // The reader ships before the writer (#557). Only the upcaster produces v2 here.
  it("is what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();

    expect(written.v).toBe(1);
    expect(eventFixture(written)).toEqual(written);
  });

  it("upcasts the released fixture to version 2 without changing any facts", () => {
    const original = readEventFixture("RoleBound", 1);
    const current = parseEvent(RoleBindings, original);
    expect(current).toEqual({ ...original, v: 2 });
    expect(eventFixture(current)).toEqual(current);
  });

  it.each([1, 2])(
    "version %i reopens: it appends to a fresh log unchanged and loads into the state it records",
    async (version) => {
      const fixture = readEventFixture("RoleBound", version);
      const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;

      await world.record([event], recordedAt);

      // Alone in a fresh log it is the first event; written after its apply and its position, it was the third.
      expect(await world.log()).toEqual([{ ...fixture, sequence: 1 }]);
      const { model } = await world.loadRoleBindings(BUILD);
      expect(model.state).toEqual({ status: "bound", bindings: [{ person: "ada", role: "owner" }] });
      expect(fixture.payload).toEqual({ person: "ada", role: "owner", boundBy: { kind: "control_plane" } });
    },
  );
});
