import type { Telling, TellPeople } from "../src/tell-people/tell-people.ts";

/**
 * The fake host's way of telling people: it records each telling, for a
 * test to read, and tells no one. The core cannot read what it recorded.
 */
export class FakeTellPeople implements TellPeople {
  readonly #told: Telling[] = [];
  #failNext = false;

  tell(telling: Telling): Promise<void> {
    if (this.#failNext) {
      this.#failNext = false;
      return Promise.reject(new Error(`The fake telling was told to fail its telling for ${telling.topology}`));
    }
    this.#told.push(telling);
    return Promise.resolve();
  }

  /** Makes the next telling fail, as a host's webhook may, and records nothing for it. */
  failNext(): void {
    this.#failNext = true;
  }

  /** Every telling taken, in the order given. */
  get told(): readonly Telling[] {
    return [...this.#told];
  }
}
