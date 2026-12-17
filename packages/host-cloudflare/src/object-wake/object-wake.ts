import type { Instant, Wake } from "@politburo/core";

/** The key, in the object's own key-value storage, holding the time wake is waiting for. */
export const WAKE_AT_KEY = "wake_at";

/** The earliest time the platform's alarm takes: it refuses a time at or before the epoch. */
export const ALARM_EARLIEST = 1;

/**
 * Wake for one workspace object: keeps the earliest time asked for, as the
 * core's contract says, in the object's own key-value storage, so it is as
 * durable as the workspace and survives eviction, and sets the object's
 * alarm for it.
 *
 * It keeps the time asked for, not the platform's alarm: the platform holds
 * no alarm at or before the epoch and moves a past time to the present, so
 * the alarm cannot say which time was asked for. A time at or before the
 * epoch sets the alarm for {@link ALARM_EARLIEST}, which the platform moves to
 * the present, as it does any past time.
 */
export class ObjectWake implements Wake {
  readonly #storage: DurableObjectStorage;

  constructor(storage: DurableObjectStorage) {
    this.#storage = storage;
  }

  async callAt(at: Instant): Promise<void> {
    const waiting = await this.#storage.get<number>(WAKE_AT_KEY);
    if (waiting !== undefined && at >= waiting) return;
    await this.#storage.put(WAKE_AT_KEY, at);
    await this.#storage.setAlarm(Math.max(at, ALARM_EARLIEST));
  }

  /**
   * Spends the time waiting when the alarm finds it due at `now`, and says
   * whether it did. With no time waiting it does nothing, so an alarm that
   * fires again does nothing. A time still ahead, which an alarm left from
   * before could meet, is kept, and the alarm set for it again, so the call
   * never comes early.
   */
  async spend(now: Instant): Promise<"spent" | "nothing_due"> {
    const waiting = await this.#storage.get<number>(WAKE_AT_KEY);
    if (waiting === undefined) return "nothing_due";
    if (waiting > now) {
      await this.#storage.setAlarm(waiting);
      return "nothing_due";
    }
    await this.#storage.delete(WAKE_AT_KEY);
    return "spent";
  }
}
