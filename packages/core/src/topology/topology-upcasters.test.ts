import { describe, expect, it } from "vitest";
import { grantSet } from "../grant-set/grant-set.ts";
import { positionId } from "../position-id/position-id.ts";
import { normaliseTopology } from "../topology-document/topology-document.ts";
import { upcastTopologyAppliedV1 } from "./topology-upcasters.ts";

// A version 1 apply read as version 2: a first apply, the only kind version 1
// recorded, so every key of its map is added and none is kept.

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
