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
  // A settle is one transaction (#330), but its writes keep an order that would
  // hold were they not held together: cut off between any two, whatever it had
  // written, the ask kept beside the retry is still kept, in its own key or as
  // the time waiting, or the call it asked for would never come.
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

  // The platform's own rule that the calls below rest on: a transaction that
  // throws or rolls back keeps the keys and the alarm it found (#330).
  it("keeps the key and the alarm a storage transaction found when it throws or rolls back", async () => {
    for (const ending of ["throws", "rolls back", "commits"] as const) {
      const stub = newObject();
      const found = Date.now() + HOUR;
      const meant = Date.now() + 2 * HOUR;
      await inObject(stub, async ({ storage }) => {
        await storage.put(WAKE_AT_KEY, found);
        await storage.setAlarm(found);
      });
      await inObject(stub, ({ storage }) =>
        storage
          .transaction(async (txn) => {
            await txn.put(WAKE_AT_KEY, meant);
            await txn.setAlarm(meant);
            if (ending === "throws") throw new CutOff("ended in the transaction");
            if (ending === "rolls back") txn.rollback();
          })
          .catch((error: unknown) => {
            if (!(error instanceof CutOff)) throw error;
          }),
      );
      const kept = ending === "commits" ? meant : found;
      expect(await keptOf(stub), ending).toEqual({ waiting: kept, retry: undefined, asked: undefined, alarm: kept });
    }
  });

  // Each call is one transaction (#330): cut off at any of its writes, it
  // leaves the keys and the alarm as they were, not a part of what it meant to write.
  it("leaves the keys and the alarm as they were when any of its calls is cut off at any of its writes", async () => {
    // Every time is ahead, so no alarm falls due while a case runs; a spend is
    // given its own `now`, past the time waiting.
    const t = (hours: number) => at(Date.now() + hours * HOUR);
    const calls: Readonly<
      Record<string, { setup: (stub: Stub) => Promise<void>; call: (wake: ObjectWake) => Promise<unknown> }>
    > = {
      "an ask with nothing waiting": { setup: async () => {}, call: (wake) => wake.callAt(t(1)) },
      "an ask beside a retry": {
        setup: async (stub) => {
          await inObject(stub, ({ wake }) => wake.callAt(t(1)));
          await inObject(stub, ({ wake }) => wake.spend(t(1), t(3)));
        },
        call: (wake) => wake.callAt(t(2)),
      },
      "a spend": {
        setup: async (stub) => {
          await inObject(stub, ({ wake }) => wake.callAt(t(1)));
        },
        call: (wake) => wake.spend(t(1), t(2)),
      },
      "a spend again, with an ask kept beside the retry": {
        setup: async (stub) => {
          await inObject(stub, ({ wake }) => wake.callAt(t(1)));
          await inObject(stub, ({ wake }) => wake.spend(t(1), t(2)));
          await inObject(stub, ({ wake }) => wake.callAt(t(4)));
        },
        call: (wake) => wake.spend(t(2), t(3)),
      },
      "a settle with an ask kept": {
        setup: async (stub) => {
          await inObject(stub, ({ wake }) => wake.callAt(t(1)));
          await inObject(stub, ({ wake }) => wake.spend(t(1), t(2)));
          await inObject(stub, ({ wake }) => wake.callAt(t(4)));
        },
        call: (wake) => wake.settle(),
      },
      "a settle with nothing asked": {
        setup: async (stub) => {
          await inObject(stub, ({ wake }) => wake.callAt(t(1)));
          await inObject(stub, ({ wake }) => wake.spend(t(1), t(2)));
        },
        call: (wake) => wake.settle(),
      },
    };
    for (const [name, { setup, call }] of Object.entries(calls)) {
      let cuts = 0;
      for (let cutAt = 1; ; cutAt += 1) {
        const stub = newObject();
        await setup(stub);
        const before = await keptOf(stub);
        const cut = await inObject(stub, ({ storage }) =>
          call(new ObjectWake(cutOffAt(storage, cutAt))).then(
            () => false,
            (error: unknown) => {
              if (error instanceof CutOff) return true;
              throw error;
            },
          ),
        );
        if (!cut) break;
        cuts += 1;
        expect(await keptOf(stub), `${name}, cut at write ${cutAt}`).toEqual(before);
      }
      expect(cuts, name).toBeGreaterThan(0);
    }
  });

  // An ask beside an alarm's settle, made at each step of the one or of the
  // other, later than the retry, equal to it or earlier: whichever comes
  // first, the ask is kept, and its alarm is set.
  it("keeps an ask made at any step of a settle, and a settle made at any step of an ask", async () => {
    const offsets = { later: HOUR, equal: 0, earlier: -HOUR / 2 };
    const reachedIn = new Set<string>();
    for (const [offset, by] of Object.entries(offsets)) {
      for (const first of ["settle", "ask"] as const) {
        for (let stepAt = 1; ; stepAt += 1) {
          const stub = newObject();
          const spent = at(Date.now() + HOUR / 4);
          const retry = at(Date.now() + HOUR);
          const asked = at(retry + by);
          await inObject(stub, ({ wake }) => wake.callAt(spent));
          await inObject(stub, ({ wake }) => wake.spend(spent, retry));
          const reached = await inObject(stub, async ({ storage }) => {
            const other = new ObjectWake(storage);
            const second = () => (first === "settle" ? other.callAt(asked) : other.settle());
            const stepped = steppedAt(storage, { stepAt, step: second });
            const wake = new ObjectWake(stepped.storage);
            await (first === "settle" ? wake.settle() : wake.callAt(asked));
            await stepped.done();
            return stepped.reached();
          });
          if (!reached) break;
          reachedIn.add(`${offset}, ${first} first`);
          // A retry still waiting is settled, as the alarm's call would once done.
          await inObject(stub, async ({ storage, wake }) => {
            if ((await storage.get<number>(WAKE_RETRY_KEY)) !== undefined) await wake.settle();
          });
          const { waiting, alarm } = await stateOf(stub);
          const where = `${offset}, ${first} first, the other at step ${stepAt}`;
          expect(waiting !== undefined && waiting <= asked, `${where}: ${waiting}`).toBe(true);
          expect(alarm, where).toBe(waiting);
        }
      }
    }
    // Each offset and order put the other call at one step or more of the first.
    expect(reachedIn.size).toBe(Object.keys(offsets).length * 2);
  });
});

/** The time kept, the keys beside it and the platform's alarm, as one call reads them. */
function keptOf(stub: Stub): Promise<Readonly<Record<string, number | null | undefined>>> {
  return inObject(stub, async ({ storage }) => ({
    waiting: await storage.get<number>(WAKE_AT_KEY),
    retry: await storage.get<number>(WAKE_RETRY_KEY),
    asked: await storage.get<number>(WAKE_ASKED_KEY),
    alarm: await storage.getAlarm(),
  }));
}

/**
 * The object's storage, but at its `stepAt`th call, in a transaction of its own
 * or not, `step` is begun beside it, as a second call to the object would
 * begin then; `done` waits for that call to end.
 */
function steppedAt(
  storage: DurableObjectStorage,
  at: { readonly stepAt: number; readonly step: () => Promise<void> },
): { readonly storage: DurableObjectStorage; readonly done: () => Promise<void>; readonly reached: () => boolean } {
  const { stepAt, step } = at;
  let count = 0;
  let begun: Promise<void> | undefined;
  const stepping = <S extends object>(target: S): S =>
    new Proxy(target, {
      get(inner, key) {
        const value: unknown = Reflect.get(inner, key, inner);
        if (typeof value !== "function") return value;
        if (key === "transaction") {
          return <T>(work: (txn: DurableObjectTransaction) => Promise<T>): Promise<T> =>
            storage.transaction((txn) => work(stepping(txn)));
        }
        return (...args: unknown[]) => {
          count += 1;
          if (count === stepAt) {
            begun = step();
            // Seen as it starts, so a first call that throws before `done`
            // leaves no rejection unhandled; `done` still meets it.
            begun.catch(() => undefined);
          }
          return Reflect.apply(value, inner, args);
        };
      },
    });
  return {
    storage: stepping(storage),
    done: async () => {
      await begun;
    },
    reached: () => begun !== undefined,
  };
}

class CutOff extends Error {}

/**
 * The object's storage, but the `cutAt`th write throws in its place, as a
 * reset there would leave it. Writes made in one of the storage's
 * transactions count too, and a write that throws there ends its transaction.
 */
function cutOffAt(storage: DurableObjectStorage, cutAt: number): DurableObjectStorage {
  const writes = new Set(["put", "delete", "setAlarm", "deleteAlarm"]);
  let count = 0;
  const cutting = <S extends object>(target: S): S =>
    new Proxy(target, {
      get(inner, key) {
        const value: unknown = Reflect.get(inner, key, inner);
        if (typeof value !== "function") return value;
        if (key === "transaction") {
          return <T>(work: (txn: DurableObjectTransaction) => Promise<T>): Promise<T> =>
            storage.transaction((txn) => work(cutting(txn)));
        }
        return (...args: unknown[]) => {
          if (typeof key === "string" && writes.has(key)) {
            count += 1;
            if (count === cutAt) throw new CutOff(`cut off at write ${cutAt}`);
          }
          return Reflect.apply(value, inner, args);
        };
      },
    });
  return cutting(storage);
}
