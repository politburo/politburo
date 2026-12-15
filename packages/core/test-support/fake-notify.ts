import type { Notify } from "../src/notify/notify.ts";

/** The fake host's notify: it records each notice, for a test to read. The core cannot read them. */
export class FakeNotify implements Notify {
  readonly #sent: string[] = [];

  mailWaiting(position: string): Promise<void> {
    this.#sent.push(position);
    return Promise.resolve();
  }

  /** The position of every notice, in the order sent. */
  get sent(): readonly string[] {
    return [...this.#sent];
  }
}
