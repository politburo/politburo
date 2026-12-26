import { describe, expect, it } from "vitest";
import { at, command, made } from "../../test-support/topology/topology-world.ts";
import type { StoredEvent } from "../event/event.ts";
import { grantSet } from "../grant-set/grant-set.ts";
import type { ModelLoader } from "../handler/handler.ts";
import { positionId } from "../position-id/position-id.ts";
import { instant } from "../time/time.ts";
import { normaliseTopology } from "../topology-document/topology-document.ts";
import type { TopologyApplied } from "./topology.ts";
import { bindFirstOwner, createPositions, retirePositions } from "./topology-policies.ts";

// The policy on its own, for what an apply through `handle` cannot reach: an
// event whose ids do not follow its document's positions. The topology's fold
// refuses such an event on load; the policy reads the event, not the stream,
// so it checks the same thing before it loads anything.

const NO_LOADS: ModelLoader = {
  load: () => {
    throw new Error("The policy loaded a model before checking the event");
  },
  readIndex: () => {
    throw new Error("The policy read an index");
  },
};

function appliedWith(order: readonly number[], version = 1): StoredEvent<TopologyApplied> {
  const document = made(
    normaliseTopology({
      topology: "build",
      teams: { payments: { lead: { role: "lead" }, workers: { role: "worker" } } },
    }),
  );
  const positions = order.map((index) => {
    const placed = document.positions[index];
    if (placed === undefined) throw new Error(`The document has no position ${index}`);
    return { key: placed.key, id: made(positionId(`position-${index + 1}`)) };
  });
  return {
    type: "TopologyApplied",
    v: 5,
    stream: { kind: "topology", id: "build" },
    streamVersion: 1,
    sequence: 1,
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(500)),
    recordedAt: made(instant(500)),
    commandId: command("apply"),
    payload: {
      version,
      document,
      grants: grantSet(document),
      positions,
      added: positions.map(({ key }) => key),
      kept: [],
      retired: [],
      terminated: [],
      appliedBy: { kind: "person", id: "ada" },
    },
  };
}

describe("the CreatePositions policy", () => {
  it("declares each position's stream, to read and to write", () => {
    const streams = [1, 2].map((n) => ({ kind: "position", id: `position-${n}` }));

    expect(createPositions.streams(appliedWith([0, 1]))).toEqual({ reads: streams, writes: streams });
  });

  it("throws, loading nothing, when the event's ids do not follow its document's positions", async () => {
    await expect(createPositions.decide(NO_LOADS, appliedWith([1, 0]), at(5_000))).rejects.toThrow(
      /TopologyApplied in topology\/build gives id position-2 to payments\/workers out of key order/,
    );
  });
});

describe("the BindFirstOwner policy", () => {
  it("declares the topology's role bindings stream, to read and to write, for a first apply", () => {
    const streams = [{ kind: "role-bindings", id: "build" }];

    expect(bindFirstOwner.streams(appliedWith([0, 1]))).toEqual({ reads: streams, writes: streams });
  });

  it("declares no streams and binds no one, loading nothing, for a later version, whose topology has owners", async () => {
    const later = appliedWith([0, 1], 2);

    expect(bindFirstOwner.streams(later)).toEqual({ reads: [], writes: [] });
    expect(await bindFirstOwner.decide(NO_LOADS, later, at(5_000))).toEqual({ ok: true, value: [] });
  });
});

describe("the RetirePositions policy", () => {
  /** A version 2 that retires the lead, keeping the workers' position, as `appliedWith` records ids. */
  function retiring(): StoredEvent<TopologyApplied> {
    const first = appliedWith([0, 1]);
    const [lead, workers] = first.payload.positions;
    if (lead === undefined || workers === undefined) throw new Error("The document has fewer than two positions");
    return {
      ...first,
      streamVersion: 2,
      sequence: 2,
      payload: { ...first.payload, version: 2, positions: [workers], added: [], kept: [workers.key], retired: [lead] },
    };
  }

  it("declares each retired position's stream, to read and to write, and none for an apply that retires none", () => {
    expect(retirePositions.streams(retiring())).toEqual({
      reads: [{ kind: "position", id: "position-1" }],
      writes: [{ kind: "position", id: "position-1" }],
    });
    expect(retirePositions.streams(appliedWith([0, 1]))).toEqual({ reads: [], writes: [] });
  });

  it("throws, loading nothing, for an apply whose drain's end comes before the call, and loads the position at it", async () => {
    // The apply records its drain's end from its own time and the policy runs
    // in that call, so an end even a millisecond before it is a bug; at the
    // call the drain has no time left, which a limit of zero still is.
    const limited = (drainEndsBy: number): StoredEvent<TopologyApplied> => {
      const event = retiring();
      return { ...event, payload: { ...event.payload, drainEndsBy: made(instant(drainEndsBy)) } };
    };
    await expect(retirePositions.decide(NO_LOADS, limited(4_999), at(5_000))).rejects.toThrow(
      "TopologyApplied records a drain's end, 4999, before its call, 5000",
    );
    await expect(retirePositions.decide(NO_LOADS, limited(5_000), at(5_000))).rejects.toThrow(
      "The policy loaded a model before checking the event",
    );
  });
});
