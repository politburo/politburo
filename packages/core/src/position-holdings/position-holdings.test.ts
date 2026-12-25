import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { positionCreated } from "../../test-support/enrolment-code/enrolment-code-world.ts";
import { type HttpWorld, httpWorld } from "../../test-support/http/http-world.ts";
import { command, made } from "../../test-support/topology/topology-world.ts";
import { enrolmentCodeId } from "../enrolment-code-id/enrolment-code-id.ts";
import type { NewEvent } from "../event/event.ts";
import { positionId } from "../position-id/position-id.ts";
import { instant } from "../time/time.ts";
import { parsePositionKey } from "../topology-document/topology-names.ts";
import { readDrains } from "./position-holdings.ts";

let world: HttpWorld;

beforeEach(() => {
  world = httpWorld();
});

afterEach(() => world.dispose());

const KEY = made(parsePositionKey("payments/lead"));
const control = { assertedBy: { kind: "control_plane" }, occurredAt: made(instant(600)) } as const;
const bound: NewEvent = {
  ...control,
  type: "SessionBound",
  v: 3,
  stream: { kind: "position", id: "position-1" },
  commandId: command("report"),
  payload: {
    generation: 1,
    boundBy: { kind: "enrolment_code", id: made(enrolmentCodeId("code-1")) },
    charterVersion: 1,
  },
};
const drained: NewEvent = {
  ...control,
  type: "PositionDrainApplied",
  v: 2,
  stream: { kind: "position", id: "position-1" },
  commandId: command("drain"),
  payload: { topologyVersion: 2, generation: 1 },
};
const retired: NewEvent = {
  ...control,
  type: "PositionRetired",
  v: 1,
  stream: { kind: "position", id: "position-1" },
  commandId: command("retire"),
  payload: { topologyVersion: 2 },
};

/** Gives position-1 the events, then reads its drain as the earlier position of a key added back. */
async function drainOf(events: readonly NewEvent[]): Promise<ReadonlyMap<string, boolean>> {
  await world.core((core, host) =>
    host.storage.transaction(async (tx) => {
      for (const [index, event] of events.entries()) {
        const appended = await core.appendEvents(tx, {
          stream: event.stream,
          expectedVersion: index,
          recordedAt: made(instant(1_000)),
          events: [event],
        });
        if (!appended.ok) throw new Error(`Given events did not append: ${appended.error.code}`);
      }
    }),
  );
  return world.core((_core, host) =>
    host.storage.transaction((tx) => readDrains(tx, [{ key: KEY, id: made(positionId("position-1")) }])),
  );
}

describe("the drain of a key's earlier position (#257)", () => {
  it("is true for one draining", async () => {
    expect(await drainOf([positionCreated("position-1"), bound, drained])).toEqual(new Map([[KEY, true]]));
  });

  it("is false for one retired, as a drain that ended leaves it", async () => {
    expect(await drainOf([positionCreated("position-1"), retired])).toEqual(new Map([[KEY, false]]));
  });

  it.each([
    ["absent", []],
    ["created", [positionCreated("position-1")]],
    ["bound", [positionCreated("position-1"), bound]],
  ] as const)("throws for one %s, which no key a version retired can have", async (status, events) => {
    await expect(drainOf(events)).rejects.toThrow(`A version retired payments/lead, whose position is ${status}`);
  });
});
