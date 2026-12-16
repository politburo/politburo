import type { Notify } from "../src/notify/notify.ts";

/**
 * The fake host's notify: it records each notice, for a test to read, and
 * wakes whatever the fake host holds waiting for that position's mail. The
 * core cannot read either.
 */
export class FakeNotify implements Notify {
  readonly #sent: string[] = [];
  readonly #waiting = new Map<string, (() => void)[]>();

  mailWaiting(position: string): Promise<void> {
    this.#sent.push(position);
    const waiting = this.#waiting.get(position) ?? [];
    this.#waiting.delete(position);
    for (const wake of waiting) wake();
    return Promise.resolve();
  }

  /** The position of every notice, in the order sent. */
  get sent(): readonly string[] {
    return [...this.#sent];
  }

  /**
   * Settles at the next notice for `position` after this call, as a host's
   * hold on a waiting receive does. Nothing comes back to the core: only the
   * host waits on it.
   */
  nextNotice(position: string): Promise<void> {
    return new Promise((resolve) => {
      this.#waiting.set(position, [...(this.#waiting.get(position) ?? []), resolve]);
    });
  }
}
