import { expect, it } from "vitest";
import { topologyName } from "../../src/topology-document/topology-names.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { command, firstOwnerBound, made, noNewIds, topologyWorld } from "../topology/topology-world.ts";

const topology = made(topologyName("build"));
const ada = { kind: "person", id: "ada" } as const;

it("writes both admin fixtures through the commands, then reopens them after a version 1 owner", async () => {
  const writer = topologyWorld();
  const reader = topologyWorld();
  try {
    await writer.given(firstOwnerBound("ada"));
    const target = { topology, person: "bea", role: "admin" } as const;
    const added = await writer.bind({ ...target, commandId: command("bind"), boundBy: ada }, noNewIds(5000));
    const removed = await writer.unbind(
      { ...target, commandId: command("unbind"), unboundBy: ada, counting: [] },
      noNewIds(6000),
    );
    if (!added.ok || !removed.ok) throw new Error("Expected an admin binding and unbinding");
    const bound = added.value[0];
    const unbound = removed.value[0];
    if (bound?.type !== "RoleBound" || unbound?.type !== "RoleUnbound") throw new Error("Expected both events");
    expect(eventFixture(bound, "admin")).toEqual(bound);
    expect(eventFixture(unbound, "admin")).toEqual(unbound);

    await reader.given(firstOwnerBound("ada"));
    for (const type of ["RoleBound", "RoleUnbound"]) {
      const fixture = readEventFixture(type, 2, "admin");
      const { sequence: _sequence, streamVersion: _version, recordedAt, ...event } = fixture;
      await reader.record([event], recordedAt);
      expect((await reader.log()).at(-1)).toEqual(fixture);
      const { model } = await reader.loadRoleBindings(topology);
      expect(model.rolesOf("bea")).toEqual(type === "RoleBound" ? ["admin"] : []);
      expect(model.holdersOf("owner")).toEqual(["ada"]);
    }
  } finally {
    reader.dispose();
    writer.dispose();
  }
});
