import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DoorEvent } from "../../test-support/door/door.ts";
import {
  BACK,
  closed,
  type DoorWorld,
  doorWorld,
  FRONT,
  installed,
  opened,
} from "../../test-support/door/door-world.ts";

let world: DoorWorld;
beforeEach(() => {
  world = doorWorld();
});
afterEach(() => world.dispose());

describe("load", () => {
  it("folds a stream's events through the model and returns the version it read", async () => {
    await world.given(installed(FRONT), opened(FRONT, 600), installed(BACK));

    const loaded = await world.load(FRONT);

    expect(loaded.version).toBe(2);
    expect(loaded.model.state).toEqual({ status: "open", name: "front", keyId: "key-of-front", openedAt: 600 });
  });

  it("gives the model with no events at version 0 for a stream that does not exist", async () => {
    await world.given(installed(BACK));

    const loaded = await world.load(FRONT);

    expect(loaded.version).toBe(0);
    expect(loaded.model.state).toEqual({ status: "not_installed" });
  });

  it("throws on an event of a type the model does not know", async () => {
    await world.appendRaw(installed(FRONT), { ...opened(FRONT), type: "DoorPainted" });

    await expect(world.load(FRONT)).rejects.toThrow(
      /Event DoorPainted v1 in door\/front at stream version 2 does not parse/,
    );
  });

  it("throws on a known event type at a version the model does not know", async () => {
    await world.appendRaw(installed(FRONT), { ...opened(FRONT), v: 2 });

    await expect(world.load(FRONT)).rejects.toThrow(
      /Event DoorOpened v2 in door\/front at stream version 2 does not parse/,
    );
  });

  it("throws on a payload the model's schema refuses", async () => {
    await world.appendRaw({ ...installed(FRONT), payload: { name: "front" } });

    await expect(world.load(FRONT)).rejects.toThrow(/Event DoorInstalled v1 in door\/front .* does not parse.*keyId/s);
  });

  it("throws on a payload with a key the model does not know", async () => {
    await world.appendRaw(installed(FRONT), { ...opened(FRONT), payload: { by: "someone" } });

    await expect(world.load(FRONT)).rejects.toThrow(/Event DoorOpened v1 .* does not parse.*by/s);
  });
});

// A door's history that its decisions could have made: installed, then opened
// and closed in turn, at times that only grow.
const history: fc.Arbitrary<readonly DoorEvent[]> = fc
  .array(fc.integer({ min: 1, max: 1_000 }), { maxLength: 12 })
  .map((gaps) => {
    let time = 0;
    return [
      installed(FRONT, time),
      ...gaps.map((gap, index) => {
        time += gap;
        return index % 2 === 0 ? opened(FRONT, time) : closed(FRONT, time);
      }),
    ];
  });

/** Splits events into consecutive calls: a cut after event `i` when `cuts[i]` is true. */
function calls(events: readonly DoorEvent[], cuts: readonly boolean[]): readonly (readonly DoorEvent[])[] {
  const result: DoorEvent[][] = [[]];
  for (const [index, event] of events.entries()) {
    result.at(-1)?.push(event);
    if (cuts[index] === true && index < events.length - 1) result.push([]);
  }
  return result;
}

describe("load, for any history", () => {
  it("folds to the same model whether the events were appended in one call or across several", async () => {
    await fc.assert(
      fc.asyncProperty(history, fc.array(fc.boolean(), { minLength: 13, maxLength: 13 }), async (events, cuts) => {
        const oneCall = doorWorld();
        const severalCalls = doorWorld();
        try {
          await oneCall.given(...events);
          // Each call is a fresh core, and another stream's events after each
          // call's share move the stream's events apart in the log.
          for (const some of calls(events, cuts)) {
            await severalCalls.given(...some, opened(BACK), closed(BACK));
          }

          const once = await oneCall.load(FRONT);
          const inParts = await severalCalls.load(FRONT);

          expect(inParts).toEqual(once);
          expect(once.version).toBe(events.length);
        } finally {
          oneCall.dispose();
          severalCalls.dispose();
        }
      }),
    );
    // A hundred histories took 16.27 s on CI (PR #626). On a development
    // machine they took 46.47 s alone and 76 s beside a full check. Each cut
    // adds a fresh core and connection. Allow roughly twice the busiest run
    // because the number of cuts and the load on the runner vary.
  }, 150_000);
});
