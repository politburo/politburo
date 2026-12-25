import { describe, expect, it } from "vitest";
import { grantSet } from "../grant-set/grant-set.ts";
import { positionId } from "../position-id/position-id.ts";
import { normaliseTopology } from "../topology-document/topology-document.ts";
import {
  upcastTopologyAppliedV1,
  upcastTopologyAppliedV2,
  upcastTopologyAppliedV3,
  upcastTopologyAppliedV4,
} from "./topology-upcasters.ts";

// A version 1 apply read as version 2: a first apply, the only kind version 1
// recorded, so every key of its map is added and none is kept. A version 2
// apply read as version 3: no apply that wrote it could take a key away, so
// it retired none. A version 3 apply read as version 4: no apply that wrote
// it could terminate a position, so it terminated none. A version 4 apply read
// as version 5: no apply that wrote it could give a limit, so it records no
// drain's end, as an absent key.

function made<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) throw new Error("The given value does not parse");
  return result.value;
}

function v1(teams: Record<string, unknown>) {
  const document = made(normaliseTopology({ topology: "build", teams }));
  return {
    version: 1,
    document,
    grants: grantSet(document),
    positions: document.positions.map(({ key }, index) => ({ key, id: made(positionId(`position-${index + 1}`)) })),
    appliedBy: { kind: "person", id: "ada" } as const,
  };
}

describe("upcasting TopologyApplied version 1", () => {
  it("adds every key of the map, in the map's order, and keeps none, leaving the rest as it was", () => {
    const old = v1({ payments: { lead: { role: "lead" }, workers: { role: "worker", count: 2 } } });

    expect(upcastTopologyAppliedV1(old)).toEqual({
      ...old,
      added: ["payments/lead", "payments/workers-1", "payments/workers-2"],
      kept: [],
    });
  });

  it("adds nothing and keeps nothing for a map with no keys", () => {
    const old = v1({ payments: {} });

    expect(old.positions).toEqual([]);
    expect(upcastTopologyAppliedV1(old)).toEqual({ ...old, added: [], kept: [] });
  });
});

describe("upcasting TopologyApplied version 2", () => {
  it("retires nothing, leaving the rest as it was", () => {
    const first = v1({ payments: { lead: { role: "lead" }, workers: { role: "worker", count: 2 } } });
    const [lead, ...workers] = first.positions;
    if (lead === undefined) throw new Error("The document has no positions");
    const old = { ...first, version: 2, added: workers.map(({ key }) => key), kept: [lead.key] };

    const upcast = upcastTopologyAppliedV2(old);

    expect(upcast).toEqual({ ...old, retired: [] });
    expect(Object.keys(upcast).sort()).toEqual([...Object.keys(old), "retired"].sort());
  });

  it("reads a version 1 apply, upcast to version 2, as a first apply that retired nothing", () => {
    const old = v1({ payments: { lead: { role: "lead" } } });

    expect(upcastTopologyAppliedV2(upcastTopologyAppliedV1(old))).toEqual({
      ...old,
      added: ["payments/lead"],
      kept: [],
      retired: [],
    });
  });
});

describe("upcasting TopologyApplied version 3", () => {
  it("terminates nothing, leaving the rest as it was, the keys it retired included", () => {
    const first = v1({ payments: { lead: { role: "lead" }, workers: { role: "worker", count: 2 } } });
    const [lead, ...workers] = first.positions;
    if (lead === undefined) throw new Error("The document has no positions");
    const old = { ...first, version: 2, positions: [lead], added: [], kept: [lead.key], retired: workers };

    const upcast = upcastTopologyAppliedV3(old);

    expect(upcast).toEqual({ ...old, terminated: [] });
    expect(Object.keys(upcast).sort()).toEqual([...Object.keys(old), "terminated"].sort());
  });

  it("reads a version 1 apply, upcast through each version, as a first apply that retired and terminated nothing", () => {
    const old = v1({ payments: { lead: { role: "lead" } } });

    expect(upcastTopologyAppliedV3(upcastTopologyAppliedV2(upcastTopologyAppliedV1(old)))).toEqual({
      ...old,
      added: ["payments/lead"],
      kept: [],
      retired: [],
      terminated: [],
    });
  });
});

describe("upcasting TopologyApplied version 4", () => {
  it("records no drain's end, the key absent, leaving the rest as it was", () => {
    const first = v1({ payments: { lead: { role: "lead" }, workers: { role: "worker", count: 2 } } });
    const [lead, ...workers] = first.positions;
    if (lead === undefined) throw new Error("The document has no positions");
    const old = {
      ...first,
      version: 2,
      positions: [lead],
      added: [],
      kept: [lead.key],
      retired: workers,
      terminated: workers.map(({ key }) => key),
    };

    const upcast = upcastTopologyAppliedV4(old);

    expect(upcast).toEqual(old);
    expect(Object.keys(upcast).sort()).toEqual(Object.keys(old).sort());
    expect(Object.hasOwn(upcast, "drainEndsBy")).toBe(false);
  });

  it("drops a key version 4 never held, so a drain's end cannot be carried into version 5 unchecked", () => {
    const old = {
      ...upcastTopologyAppliedV3(
        upcastTopologyAppliedV2(upcastTopologyAppliedV1(v1({ payments: { lead: { role: "lead" } } }))),
      ),
      drainEndsBy: 9_000,
    };

    expect(Object.hasOwn(upcastTopologyAppliedV4(old), "drainEndsBy")).toBe(false);
  });
});
