import type { Instant, Wake } from "@politburo/core";

/** The key, in the object's own key-value storage, holding the time wake is waiting for. */
export const WAKE_AT_KEY = "wake_at";

/**
 * Wake for one workspace object: keeps the earliest time asked for, as the
 * core's contract says, in the object's own key-value storage, so it is as
 * durable as the workspace and survives eviction.
 *
 * It keeps the time asked for, not the platform's alarm: the platform holds
 * no alarm at or before the epoch and moves a past time to the present, so
 * the alarm cannot say which time was asked for. Nothing calls back yet.
 * Nothing in the core asks to be woken until wake has work (package 12), and
 * setting the object's alarm from this time, with the handler that spends it,
 * is the host's next step.
 */
export class ObjectWake implements Wake {
  readonly #storage: DurableObjectStorage;

  constructor(storage: DurableObjectStorage) {
    this.#storage = storage;
  }

  async callAt(at: Instant): Promise<void> {
    const waiting = await this.#storage.get<number>(WAKE_AT_KEY);
    if (waiting === undefined || at < waiting) await this.#storage.put(WAKE_AT_KEY, at);
  }
}
