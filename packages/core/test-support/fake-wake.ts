import type { Instant } from "../src/time/time.ts";
import type { Wake } from "../src/wake/wake.ts";

/**
 * The fake host's wake: it records every time asked for and keeps the
 * earliest waiting, as the contract says, and calls back only when a test
 * fires it. A test fires it late, and fires a call again, to show the core
 * copes with both; firing early throws, because no host may.
 *
 * Firing records the call and spends the waiting time. It does not call the
 * core: the test makes that call, at the time it fired.
 */
export class FakeWake implements Wake {
  readonly #asked: Instant[] = [];
  readonly #fired: Instant[] = [];
  #waiting: Instant | undefined;

  callAt(at: Instant): Promise<void> {
    this.#asked.push(at);
    if (this.#waiting === undefined || at < this.#waiting) this.#waiting = at;
    return Promise.resolve();
  }

  /** Every time the core asked for, in the order asked. */
  get asked(): readonly Instant[] {
    return [...this.#asked];
  }

  /** The time the host would call at, if the core has asked since the last call. */
  get waiting(): Instant | undefined {
    return this.#waiting;
  }

  /** Every call fired, by the time it came. */
  get fired(): readonly Instant[] {
    return [...this.#fired];
  }

  /**
   * Calls back at `now`, which may be later than the time waiting but not
   * earlier. Throws when nothing is waiting or `now` is early: a host that did
   * either would break the contract, so a test that does is wrong.
   */
  fire(now: Instant): Instant {
    const waiting = this.#waiting;
    if (waiting === undefined) throw new Error("Nothing is waiting to be called: the core has not asked");
    if (now < waiting) throw new Error(`A call at ${now} is earlier than the ${waiting} asked for`);
    this.#waiting = undefined;
    this.#fired.push(now);
    return now;
  }

  /**
   * Delivers the last call again at `now`, as a host may: the same request
   * called twice. Whatever the core has asked for since stays waiting. Throws
   * when nothing was fired yet, or `now` is before the last call.
   */
  fireAgain(now: Instant): Instant {
    const last = this.#fired.at(-1);
    if (last === undefined) throw new Error("No call has been fired to deliver again");
    if (now < last) throw new Error(`A repeated call at ${now} is earlier than the call at ${last} it repeats`);
    this.#fired.push(now);
    return now;
  }
}
