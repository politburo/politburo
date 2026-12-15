import { describe, expect, it } from "vitest";
import type { Result } from "../src/result/result.ts";
import { type Instant, instant } from "../src/time/time.ts";
import { FakeWake } from "./fake-wake.ts";
import { describeWakeContract } from "./wake-contract.ts";

function made<T>(result: Result<T, { readonly code: string }>): T {
  if (!result.ok) throw new Error(`Expected a value, got ${result.error.code}`);
  return result.value;
}

const ASKED: Instant = made(instant(5_000));
const JUST_BEFORE: Instant = made(instant(4_999));
const LATE: Instant = made(instant(65_000));
const LATER: Instant = made(instant(90_000));
const NEXT: Instant = made(instant(120_000));

describeWakeContract("fake wake", () => {
  const wake = new FakeWake();
  return { wake, waiting: () => Promise.resolve(wake.waiting) };
});

describe("fake wake: asking", () => {
  it("records every time asked for, in order, though only the earliest waits", async () => {
    const wake = new FakeWake();

    await wake.callAt(LATER);
    await wake.callAt(ASKED);
    await wake.callAt(NEXT);

    expect([wake.asked, wake.waiting]).toEqual([[LATER, ASKED, NEXT], ASKED]);
  });
});

describe("fake wake: firing", () => {
  it("fires at the time asked for, and then nothing waits", async () => {
    const wake = new FakeWake();
    await wake.callAt(ASKED);

    expect(wake.fire(ASKED)).toBe(ASKED);

    expect([wake.fired, wake.waiting]).toEqual([[ASKED], undefined]);
  });

  it("fires late", async () => {
    const wake = new FakeWake();
    await wake.callAt(ASKED);

    wake.fire(LATE);

    expect(wake.fired).toEqual([LATE]);
  });

  it("refuses to fire a millisecond early, and keeps the time waiting", async () => {
    const wake = new FakeWake();
    await wake.callAt(ASKED);

    expect(() => wake.fire(JUST_BEFORE)).toThrow(/earlier than the 5000 asked for/);
    expect([wake.fired, wake.waiting]).toEqual([[], ASKED]);
  });

  it("refuses to fire when the core has not asked", () => {
    expect(() => new FakeWake().fire(ASKED)).toThrow(/Nothing is waiting/);
  });

  it("refuses to fire a spent time a second time: a repeated call is fired again", async () => {
    const wake = new FakeWake();
    await wake.callAt(ASKED);
    wake.fire(ASKED);

    expect(() => wake.fire(LATE)).toThrow(/Nothing is waiting/);
  });

  it("waits for a time asked for after a call", async () => {
    const wake = new FakeWake();
    await wake.callAt(ASKED);
    wake.fire(LATE);

    await wake.callAt(NEXT);

    expect(wake.waiting).toBe(NEXT);
  });
});

describe("fake wake: firing again", () => {
  it("delivers the last call a second time, late, keeping what is waiting", async () => {
    const wake = new FakeWake();
    await wake.callAt(ASKED);
    wake.fire(LATE);
    await wake.callAt(NEXT);

    expect(wake.fireAgain(LATER)).toBe(LATER);

    expect([wake.fired, wake.waiting]).toEqual([[LATE, LATER], NEXT]);
  });

  it("delivers the last call a second time at the same moment", async () => {
    const wake = new FakeWake();
    await wake.callAt(ASKED);
    wake.fire(ASKED);

    wake.fireAgain(ASKED);

    expect(wake.fired).toEqual([ASKED, ASKED]);
  });

  it("refuses to deliver again before any call", async () => {
    const wake = new FakeWake();
    await wake.callAt(ASKED);

    expect(() => wake.fireAgain(LATE)).toThrow(/No call has been fired/);
  });

  it("refuses to deliver again before the call it repeats", async () => {
    const wake = new FakeWake();
    await wake.callAt(ASKED);
    wake.fire(LATE);

    expect(() => wake.fireAgain(ASKED)).toThrow(/earlier than the call at 65000/);
    expect(wake.fired).toEqual([LATE]);
  });
});

describe("fake wake: what it shows a test", () => {
  it("gives copies, so a test cannot change what was recorded", async () => {
    const wake = new FakeWake();
    await wake.callAt(ASKED);
    wake.fire(ASKED);

    expect(wake.asked).not.toBe(wake.asked);
    expect(wake.fired).not.toBe(wake.fired);
  });
});
