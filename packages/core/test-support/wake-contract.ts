import { describe, expect, it } from "vitest";
import type { Result } from "../src/result/result.ts";
import { type Instant, instant } from "../src/time/time.ts";
import type { Wake } from "../src/wake/wake.ts";

/**
 * A wake under test, with a way to read the time its host would call at. The
 * core cannot read that time; only a test of the host can, such as by reading
 * what a Durable Object keeps of it. A platform alarm may not hold the time
 * asked for: the contract asks for times long past, which an alarm moves to
 * the present.
 */
export type WakeUnderTest = { readonly wake: Wake; readonly waiting: () => Promise<Instant | undefined> };

function made<T>(result: Result<T, { readonly code: string }>): T {
  if (!result.ok) throw new Error(`Expected a value, got ${result.error.code}`);
  return result.value;
}

const EARLY: Instant = made(instant(1_000));
const MIDDLE: Instant = made(instant(5_000));
const LATE: Instant = made(instant(9_000));
const BEFORE_THE_EPOCH: Instant = made(instant(-1));

/**
 * Tests any implementation of `Wake` for the rule every host keeps: the
 * earliest time asked for is the one waiting. When and how often the call
 * then comes depends on the host's clock, so it is tested with each host.
 */
export function describeWakeContract(name: string, open: () => WakeUnderTest): void {
  describe(`${name}: wake contract`, () => {
    it("waits for nothing until asked", async () => {
      const { waiting } = open();

      expect(await waiting()).toBeUndefined();
    });

    it("waits for the time asked for", async () => {
      const { wake, waiting } = open();

      await wake.callAt(MIDDLE);

      expect(await waiting()).toBe(MIDDLE);
    });

    it("keeps the earlier time when asked for a later one", async () => {
      const { wake, waiting } = open();
      await wake.callAt(MIDDLE);

      await wake.callAt(LATE);

      expect(await waiting()).toBe(MIDDLE);
    });

    it("takes the earlier time when asked for one", async () => {
      const { wake, waiting } = open();
      await wake.callAt(MIDDLE);

      await wake.callAt(EARLY);

      expect(await waiting()).toBe(EARLY);
    });

    it("changes nothing when asked for the same time again", async () => {
      const { wake, waiting } = open();
      await wake.callAt(MIDDLE);

      await wake.callAt(MIDDLE);

      expect(await waiting()).toBe(MIDDLE);
    });

    it("accepts a time already past", async () => {
      const { wake, waiting } = open();

      await wake.callAt(BEFORE_THE_EPOCH);

      expect(await waiting()).toBe(BEFORE_THE_EPOCH);
    });

    it("returns nothing to the core", async () => {
      const { wake } = open();

      expect(await wake.callAt(MIDDLE)).toBeUndefined();
    });
  });
}
