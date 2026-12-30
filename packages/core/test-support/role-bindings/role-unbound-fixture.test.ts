import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StoredEvent } from "../../src/event/event.ts";
import { parseEvent } from "../../src/model/model.ts";
import { RoleBindings } from "../../src/role-bindings/role-bindings.ts";
import { topologyName } from "../../src/topology-document/topology-names.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { at, command, made, noNewIds, type TopologyWorld, topologyWorld } from "../topology/topology-world.ts";

// The stored RoleUnbound v1, written by version 1 and reopened by every later
// one. It is written as the code writes it: by UnbindRole, after the first
// owner bound a second, who then unbinds the first.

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
  const bea = { kind: "person", id: "bea" } as const;
  const bound = await world.bind(
    {
      commandId: command("bind"),
      topology: BUILD,
      person: "bea",
      role: "owner",
      boundBy: { kind: "person", id: "ada" },
    },
    noNewIds(AT + 60_000),
  );
  if (!bound.ok) throw new Error(`Expected a binding, got ${bound.error.code}`);
  const unbound = await world.unbind(
    { commandId: command("unbind"), topology: BUILD, person: "ada", role: "owner", unboundBy: bea, counting: ["bea"] },
    noNewIds(AT + 120_000),
  );
  if (!unbound.ok) throw new Error(`Expected an unbinding, got ${unbound.error.code}`);
  const [event, ...rest] = unbound.value;
  if (event?.type !== "RoleUnbound" || rest.length > 0)
    throw new Error("Expected the unbinding to record one RoleUnbound");
  return event;
}

describe("the stored RoleUnbound versions", () => {
  // The reader ships before the writer (#557). Only the upcaster produces v2 here.
  it("is what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();

    expect(written.v).toBe(1);
    expect(eventFixture(written)).toEqual(written);
  });

  it("upcasts the released fixture to version 2 without changing any facts", () => {
    const original = readEventFixture("RoleUnbound", 1);
    const current = parseEvent(RoleBindings, original);
    expect(current).toEqual({ ...original, v: 2 });
    expect(eventFixture(current)).toEqual(current);
  });

  it.each([1, 2])(
    "version %i reopens after the bindings it follows: all append to a fresh log unchanged and load as one owner",
    async (version) => {
      const first = readEventFixture("RoleBound", 1);
      const fixture = readEventFixture("RoleUnbound", version);
      const { streamVersion: _firstVersion, sequence: _firstSequence, recordedAt, ...opened } = first;
      await world.record([opened], recordedAt);
      // The second owner's binding, which the unbinding needs before it, made
      // by the code: RoleBound has one fixture, the first owner's.
      const second = await world.bind(
        {
          commandId: command("bind"),
          topology: BUILD,
          person: "bea",
          role: "owner",
          boundBy: { kind: "person", id: "ada" },
        },
        noNewIds(AT + 60_000),
      );
      if (!second.ok) throw new Error(`Expected a binding, got ${second.error.code}`);
      const { streamVersion: _version, sequence: _sequence, recordedAt: unboundAt, ...event } = fixture;
      await world.record([event], unboundAt);

      // Written after an apply, its position and two bindings it was the fifth;
      // after the two bindings alone it is the third.
      expect(await world.log()).toEqual([{ ...first, sequence: 1 }, ...second.value, { ...fixture, sequence: 3 }]);
      const { model } = await world.loadRoleBindings(BUILD);
      expect(model.state).toEqual({ status: "bound", bindings: [{ person: "bea", role: "owner" }] });
      expect(fixture.payload).toEqual({ person: "ada", role: "owner", unboundBy: { kind: "person", id: "bea" } });
    },
  );
});
