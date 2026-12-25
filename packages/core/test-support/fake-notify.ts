import type { Notify } from "../src/notify/notify.ts";

/**
 * The fake host's notify: it records each notice, for a test to read, and
 * wakes whatever the fake host holds waiting for that position's mail. The
 * core cannot read either.
 */
export class FakeNotify implements Notify {
  readonly #sent: string[] = [];
  readonly #waiting = new Map<string, (() => void)[]>();
  #failNext = false;

  mailWaiting(position: string): Promise<void> {
    if (this.#failNext) {
      this.#failNext = false;
      return Promise.reject(new Error(`The fake notify was told to fail its notice for ${position}`));
    }
    this.#sent.push(position);
    const waiting = this.#waiting.get(position) ?? [];
    this.#waiting.delete(position);
    for (const wake of waiting) wake();
    return Promise.resolve();
  }

  /** Makes the next notice fail, as a host's notify may, and records nothing for it. */
  failNext(): void {
    this.#failNext = true;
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
