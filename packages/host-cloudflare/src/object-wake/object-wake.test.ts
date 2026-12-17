import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { type Instant, instant } from "@politburo/core";
import { describeWakeContract } from "@politburo/core/contract/wake";
import { describe, expect, it } from "vitest";
import type { WorkspaceObject } from "../workspace-object/workspace-object.ts";
import { ALARM_EARLIEST, ObjectWake, WAKE_AT_KEY } from "./object-wake.ts";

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

    const spent = await inObject(due, ({ wake }) => wake.spend(now));
    const kept = await inObject(ahead, ({ wake }) => wake.spend(now));

    expect([spent, kept]).toEqual(["spent", "nothing_due"]);
    expect((await stateOf(due)).waiting).toBeUndefined();
    expect((await stateOf(ahead)).waiting).toBe(now + 1);
  });
});
