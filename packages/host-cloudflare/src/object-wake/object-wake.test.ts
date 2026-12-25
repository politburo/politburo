import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { type Instant, instant } from "@politburo/core";
import { describeWakeContract } from "@politburo/core/contract/wake";
import { describe, expect, it } from "vitest";
import type { WorkspaceObject } from "../workspace-object/workspace-object.ts";
import { ALARM_EARLIEST, ObjectWake, WAKE_ASKED_KEY, WAKE_AT_KEY, WAKE_RETRY_KEY } from "./object-wake.ts";

// Each ask and each read enters a new object as a call of its own, as each
// request will.
describeWakeContract("the workspace object's wake", () => {
  const stub = env.WORKSPACE.get(env.WORKSPACE.newUniqueId());
  return {
    wake: {
      callAt: (at: Instant) =>
        runInDurableObject(stub, (_instance: WorkspaceObject, state) => new ObjectWake(state.storage).callAt(at)),
    },
    waiting: () =>
      runInDurableObject(stub, async (_instance: WorkspaceObject, state) => {
        const at = await state.storage.get<number>(WAKE_AT_KEY);
        if (at === undefined) return undefined;
        const read = instant(at);
        if (!read.ok) throw new Error(`The alarm holds no instant: ${read.error.code}`);
        return read.value;
      }),
  };
});

// Throwing here is a test's shortcut to a valid value; domain code checks `ok`.
function at(milliseconds: number): Instant {
  const made = instant(milliseconds);
  if (!made.ok) throw new Error(`Expected an instant, got ${made.error.code}`);
  return made.value;
}

const HOUR = 3_600_000;

type Stub = DurableObjectStub<WorkspaceObject>;

function newObject(): Stub {
  return env.WORKSPACE.get(env.WORKSPACE.newUniqueId());
}

/** Runs `work` in the object as one call, with its wake, its storage and its own instance. */
function inObject<T>(
  stub: Stub,
  work: (inside: { wake: ObjectWake; storage: DurableObjectStorage; instance: WorkspaceObject }) => Promise<T>,
): Promise<T> {
  return runInDurableObject(stub, (instance: WorkspaceObject, state) =>
    work({ wake: new ObjectWake(state.storage), storage: state.storage, instance }),
  );
}

/** The time kept, and the platform's alarm, as one call reads them. */
function stateOf(stub: Stub): Promise<{ readonly waiting: number | undefined; readonly alarm: number | null }> {
  return inObject(stub, async ({ storage }) => ({
    waiting: await storage.get<number>(WAKE_AT_KEY),
    alarm: await storage.getAlarm(),
  }));
}

describe("the workspace object's alarm", () => {
  it("is set for the time asked for", async () => {
    const stub = newObject();
    const asked = at(Date.now() + HOUR);

    await inObject(stub, ({ wake }) => wake.callAt(asked));

    expect(await stateOf(stub)).toEqual({ waiting: asked, alarm: asked });
  });

  it("keeps the earlier time when a later one is asked for, and takes an earlier one", async () => {
    const stub = newObject();
    const [early, late] = [at(Date.now() + HOUR), at(Date.now() + 2 * HOUR)];

    await inObject(stub, ({ wake }) => wake.callAt(late));
    await inObject(stub, ({ wake }) => wake.callAt(early));
    await inObject(stub, ({ wake }) => wake.callAt(late));

    expect(await stateOf(stub)).toEqual({ waiting: early, alarm: early });
  });

  it("is set, at the present, for a time at the epoch, before it, or just after it, which the platform's alarm cannot hold", async () => {
    for (const asked of [at(-1), at(0), at(ALARM_EARLIEST)]) {
      const stub = newObject();
      const before = Date.now();

      await inObject(stub, ({ wake }) => wake.callAt(asked));

      const { waiting, alarm } = await stateOf(stub);
      expect(waiting).toBe(asked);
      expect(alarm).toBeGreaterThanOrEqual(before);
    }
  });

  it("spends a time that is due, and then does nothing when it fires again", async () => {
    const stub = newObject();
    await inObject(stub, ({ wake }) => wake.callAt(at(1_000)));

    const ran = await runDurableObjectAlarm(stub);
    const again = await inObject(stub, async ({ instance }) => {
      await instance.alarm();
      return instance.alarm();
    });

    expect(ran).toBe(true);
    expect(again).toBeUndefined();
    expect(await stateOf(stub)).toEqual({ waiting: undefined, alarm: null });
    expect(await runDurableObjectAlarm(stub)).toBe(false);
  });

  it("does nothing when nothing is waiting", async () => {
    const stub = newObject();

    await inObject(stub, ({ instance }) => instance.alarm());

    expect(await stateOf(stub)).toEqual({ waiting: undefined, alarm: null });
  });

  it("keeps a time still ahead when it fires before it, and sets the alarm for it again", async () => {
    const stub = newObject();
    const asked = at(Date.now() + HOUR);
    await inObject(stub, ({ wake }) => wake.callAt(asked));
    await inObject(stub, ({ storage }) => storage.deleteAlarm());

    await inObject(stub, ({ instance }) => instance.alarm());

    expect(await stateOf(stub)).toEqual({ waiting: asked, alarm: asked });
  });

  it("spends a time due at the instant it fires, and keeps one due a millisecond after", async () => {
    const [due, ahead] = [newObject(), newObject()];
    const now = at(10 * HOUR);
    await inObject(due, ({ wake }) => wake.callAt(now));
    await inObject(ahead, ({ wake }) => wake.callAt(at(now + 1)));

    const retry = at(now + HOUR);
    const spent = await inObject(due, ({ wake }) => wake.spend(now, retry));
    const kept = await inObject(ahead, ({ wake }) => wake.spend(now, retry));

    expect([spent, kept]).toEqual(["spent", "nothing_due"]);
    expect((await stateOf(due)).waiting).toBe(retry);
    expect((await stateOf(ahead)).waiting).toBe(now + 1);
  });

  // A reset runs no `catch`, and the platform's own retry of the alarm finds
  // what spending left: a call cut off after it must still be called again.
  it("leaves the retry's time waiting when it spends, with its alarm, until the call settles", async () => {
    const stub = newObject();
    const retry = at(Date.now() + HOUR);
    await inObject(stub, ({ wake }) => wake.callAt(at(1_000)));

    await inObject(stub, ({ wake }) => wake.spend(at(1_000), retry));

    expect(await stateOf(stub)).toEqual({ waiting: retry, alarm: retry });
  });

  it("settles a call that asked for nothing with nothing waiting", async () => {
    const stub = newObject();
    await inObject(stub, ({ wake }) => wake.callAt(at(1_000)));
    await inObject(stub, ({ wake }) => wake.spend(at(1_000), at(Date.now() + HOUR)));

    await inObject(stub, ({ wake }) => wake.settle());

    expect(await stateOf(stub)).toEqual({ waiting: undefined, alarm: null });
    expect(await inObject(stub, ({ storage }) => storage.get([WAKE_RETRY_KEY, WAKE_ASKED_KEY]))).toEqual(new Map());
  });

  // A later time asked for while the retry waits would be absorbed by it, as
  // `callAt` keeps the earliest, and then lost when the call settles.
  it("settles a call with the earliest time asked for since it spent, later than the retry or earlier", async () => {
    for (const offset of [2 * HOUR, 3 * HOUR, HOUR / 2]) {
      const stub = newObject();
      const retry = at(Date.now() + HOUR);
      const [asked, later] = [at(Date.now() + offset), at(Date.now() + 4 * HOUR)];
      await inObject(stub, ({ wake }) => wake.callAt(at(1_000)));
      await inObject(stub, ({ wake }) => wake.spend(at(1_000), retry));
      await inObject(stub, ({ wake }) => wake.callAt(later));
      await inObject(stub, ({ wake }) => wake.callAt(asked));

      await inObject(stub, ({ wake }) => wake.settle());

      expect(await stateOf(stub)).toEqual({ waiting: asked, alarm: asked });
    }
  });

  it("keeps what an earlier call was asked when a retry spends again before it settles", async () => {
    const stub = newObject();
    const asked = at(Date.now() + 2 * HOUR);
    await inObject(stub, ({ wake }) => wake.callAt(at(1_000)));
    await inObject(stub, ({ wake }) => wake.spend(at(1_000), at(2_000)));
    await inObject(stub, ({ wake }) => wake.callAt(asked));

    await inObject(stub, ({ wake }) => wake.spend(at(2_000), at(Date.now() + HOUR)));
    await inObject(stub, ({ wake }) => wake.settle());

    expect(await stateOf(stub)).toEqual({ waiting: asked, alarm: asked });
  });

  it("keeps an earlier call's ask when a retry spends again and a later ask comes before the settle", async () => {
    // An ask kept beside the first retry is later than it and earlier than the
    // second; an ask after the second spend, earlier than that retry, stands in
    // its place, so the settle finds no retry waiting and must still keep the
    // earliest of the two.
    const stub = newObject();
    const first = at(Date.now() + HOUR);
    const asked = at(Date.now() + 2 * HOUR);
    const later = at(Date.now() + 3 * HOUR);
    const second = at(Date.now() + 4 * HOUR);
    await inObject(stub, ({ wake }) => wake.callAt(at(1_000)));
    await inObject(stub, ({ wake }) => wake.spend(at(1_000), first));
    await inObject(stub, ({ wake }) => wake.callAt(asked));
    await inObject(stub, ({ wake }) => wake.spend(first, second));
    await inObject(stub, ({ wake }) => wake.callAt(later));

    await inObject(stub, ({ wake }) => wake.settle());

    expect(await stateOf(stub)).toEqual({ waiting: asked, alarm: asked });
  });

  it("drops an ask kept beside a retry once a later spend has spent it", async () => {
    // A call asks for a time earlier than its retry and is cut off; the alarm
    // fires at that time and spends it, and asks for a later time before it
    // settles. The ask spent must not come back in that later time's place.
    const stub = newObject();
    const spent = at(Date.now() + HOUR);
    const asked = at(Date.now() + 2 * HOUR);
    const first = at(Date.now() + 3 * HOUR);
    const second = at(Date.now() + 4 * HOUR);
    await inObject(stub, ({ wake }) => wake.callAt(at(1_000)));
    await inObject(stub, ({ wake }) => wake.spend(at(1_000), first));
    await inObject(stub, ({ wake }) => wake.callAt(spent));
    await inObject(stub, ({ wake }) => wake.spend(spent, second));
    await inObject(stub, ({ wake }) => wake.callAt(asked));

    await inObject(stub, ({ wake }) => wake.settle());

    expect(await stateOf(stub)).toEqual({ waiting: asked, alarm: asked });
  });

  it("drops an ask kept beside a retry that a late alarm spent after its time", async () => {
    // An alarm fires late as a rule, so the spend's `now` is past the time kept.
    const stub = newObject();
    const spent = at(Date.now() + HOUR);
    const asked = at(Date.now() + 2 * HOUR);
    const first = at(Date.now() + 3 * HOUR);
    const second = at(Date.now() + 4 * HOUR);
    await inObject(stub, ({ wake }) => wake.callAt(at(1_000)));
    await inObject(stub, ({ wake }) => wake.spend(at(1_000), first));
    await inObject(stub, ({ wake }) => wake.callAt(spent));
    await inObject(stub, ({ wake }) => wake.spend(at(spent + 1), second));
    await inObject(stub, ({ wake }) => wake.callAt(asked));

    await inObject(stub, ({ wake }) => wake.settle());

    expect(await stateOf(stub)).toEqual({ waiting: asked, alarm: asked });
  });

  it("keeps an ask kept beside a retry when the retry is spent just before the ask's time", async () => {
    // The ask is later than the retry, so the retry is spent first, a moment
    // before the ask is due: the ask is not spent, and must come back.
    const stub = newObject();
    const first = at(Date.now() + HOUR);
    const kept = at(first + 1);
    const second = at(Date.now() + 2 * HOUR);
    await inObject(stub, ({ wake }) => wake.callAt(at(1_000)));
    await inObject(stub, ({ wake }) => wake.spend(at(1_000), first));
    await inObject(stub, ({ wake }) => wake.callAt(kept));
    await inObject(stub, ({ wake }) => wake.spend(first, second));

    await inObject(stub, ({ wake }) => wake.settle());

    expect(await stateOf(stub)).toEqual({ waiting: kept, alarm: kept });
  });

  it("sets the alarm again for a time kept with none, when it absorbs a later ask", async () => {
    const stub = newObject();
    const kept = at(Date.now() + HOUR);
    await inObject(stub, ({ wake }) => wake.callAt(kept));
    await inObject(stub, ({ storage }) => storage.deleteAlarm());

    await inObject(stub, ({ wake }) => wake.callAt(at(Date.now() + 2 * HOUR)));

    expect(await stateOf(stub)).toEqual({ waiting: kept, alarm: kept });
  });
  // A settle is several writes, and a reset may cut it off between any two:
  // whatever it had written, the ask kept beside the retry must still be kept,
  // in its own key or as the time waiting, or the call it asked for never comes.
  it("keeps the ask when its settle is cut off at any of its writes, whether a retry or an ask was waiting", async () => {
    const setups: readonly ((stub: Stub) => Promise<Instant>)[] = [
      // The retry waits, and the ask later than it is kept beside it.
      async (stub) => {
        const asked = at(Date.now() + 2 * HOUR);
        await inObject(stub, ({ wake }) => wake.callAt(at(1_000)));
        await inObject(stub, ({ wake }) => wake.spend(at(1_000), at(Date.now() + HOUR)));
        await inObject(stub, ({ wake }) => wake.callAt(asked));
        return asked;
      },
      // A later ask waits in the second retry's place, and an earlier call's ask is kept beside it.
      async (stub) => {
        const first = at(Date.now() + HOUR);
        const asked = at(Date.now() + 2 * HOUR);
        await inObject(stub, ({ wake }) => wake.callAt(at(1_000)));
        await inObject(stub, ({ wake }) => wake.spend(at(1_000), first));
        await inObject(stub, ({ wake }) => wake.callAt(asked));
        await inObject(stub, ({ wake }) => wake.spend(first, at(Date.now() + 4 * HOUR)));
        await inObject(stub, ({ wake }) => wake.callAt(at(Date.now() + 3 * HOUR)));
        return asked;
      },
    ];
    for (const setup of setups) {
      let cuts = 0;
      for (let cutAt = 1; ; cutAt += 1) {
        const stub = newObject();
        const asked = await setup(stub);
        const cut = await inObject(stub, ({ storage }) =>
          new ObjectWake(cutOffAt(storage, cutAt)).settle().then(
            () => false,
            (error: unknown) => {
              if (error instanceof CutOff) return true;
              throw error;
            },
          ),
        );
        if (!cut) break;
        cuts += 1;
        const kept = await inObject(stub, async ({ storage }) => ({
          waiting: await storage.get<number>(WAKE_AT_KEY),
          asked: await storage.get<number>(WAKE_ASKED_KEY),
        }));
        expect(kept.waiting === asked || kept.asked === asked, `cut at write ${cutAt}: ${JSON.stringify(kept)}`).toBe(
          true,
        );
      }
      expect(cuts).toBeGreaterThan(1);
    }
  });
});

class CutOff extends Error {}

/** The object's storage, but the `cutAt`th write throws in its place, as a reset there would leave it. */
function cutOffAt(storage: DurableObjectStorage, cutAt: number): DurableObjectStorage {
  const writes = new Set(["put", "delete", "setAlarm", "deleteAlarm"]);
  let count = 0;
  return new Proxy(storage, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (typeof key === "string" && writes.has(key)) {
          count += 1;
          if (count === cutAt) throw new CutOff(`cut off at write ${cutAt}`);
        }
        return Reflect.apply(value, target, args);
      };
    },
  });
}
