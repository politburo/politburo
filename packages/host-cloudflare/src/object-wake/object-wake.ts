import type { Instant, Wake } from "@politburo/core";

/** The key, in the object's own key-value storage, holding the time wake is waiting for. */
export const WAKE_AT_KEY = "wake_at";

/**
 * The key holding the retry's time {@link ObjectWake.spend} put in place of
 * the time it spent, while the alarm's call it began has not settled.
 */
export const WAKE_RETRY_KEY = "wake_retry";

/** The key holding the earliest time asked for while such a call has not settled. */
export const WAKE_ASKED_KEY = "wake_asked";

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
    // While an alarm's call has not settled, the time waiting is its retry,
    // which would absorb a later ask; the ask is kept beside it so the
    // settle puts it in the retry's place.
    if ((await this.#storage.get<number>(WAKE_RETRY_KEY)) !== undefined) {
      const asked = await this.#storage.get<number>(WAKE_ASKED_KEY);
      if (asked === undefined || at < asked) await this.#storage.put(WAKE_ASKED_KEY, at);
    }
    const waiting = await this.#storage.get<number>(WAKE_AT_KEY);
    if (waiting !== undefined && at >= waiting) {
      // A time kept with no alarm, once the platform gave up retrying an
      // alarm that threw, would absorb every later ask for good.
      if ((await this.#storage.getAlarm()) === null) await this.#storage.setAlarm(Math.max(waiting, ALARM_EARLIEST));
      return;
    }
    await this.#storage.put(WAKE_AT_KEY, at);
    await this.#storage.setAlarm(Math.max(at, ALARM_EARLIEST));
  }

  /**
   * Spends the time waiting when the alarm finds it due at `now`, and says
   * whether it did. With no time waiting it does nothing, so an alarm that
   * fires again does nothing. A time still ahead, which an alarm left from
   * before could meet, is kept, and the alarm set for it again, so the call
   * never comes early.
   *
   * Spending puts `retry` in the time's place, with its alarm, rather than
   * leaving nothing waiting: a reset after the spend runs no `catch`, and the
   * platform's own retry of the alarm would then find no time and do nothing,
   * so work the call had not yet done, or not yet asked to be called for,
   * would wait for good. What is asked for until {@link settle} is kept
   * beside it; a retry that spends again keeps what an earlier call was asked,
   * but for an ask at or before `now`, which this spend has just spent.
   */
  async spend(now: Instant, retry: Instant): Promise<"spent" | "nothing_due"> {
    const waiting = await this.#storage.get<number>(WAKE_AT_KEY);
    if (waiting === undefined) return "nothing_due";
    if (waiting > now) {
      await this.#storage.setAlarm(waiting);
      return "nothing_due";
    }
    const asked = await this.#storage.get<number>(WAKE_ASKED_KEY);
    if (asked !== undefined && asked <= now) await this.#storage.delete(WAKE_ASKED_KEY);
    await this.#storage.put(WAKE_RETRY_KEY, retry);
    await this.#storage.put(WAKE_AT_KEY, retry);
    await this.#storage.setAlarm(Math.max(retry, ALARM_EARLIEST));
    return "spent";
  }

  /**
   * Ends the call {@link spend} began once it is done: the earliest time
   * asked for since takes the retry's place, and with none asked nothing is
   * left waiting. A time asked for that was earlier than the retry already
   * stands in its place, with its alarm, and is kept, unless an ask kept from
   * before a retry spent again is earlier still: then that ask takes its place.
   */
  async settle(): Promise<void> {
    const [waiting, retry, asked] = await Promise.all([
      this.#storage.get<number>(WAKE_AT_KEY),
      this.#storage.get<number>(WAKE_RETRY_KEY),
      this.#storage.get<number>(WAKE_ASKED_KEY),
    ]);
    // The time waiting is replaced before the keys beside it are taken away,
    // so a call cut off between the two still keeps the ask: the next spend
    // finds the retry or the ask waiting, and the next settle replaces it
    // again. Taking the keys away first would lose the ask for good.
    if (waiting !== undefined) {
      if (waiting !== retry) {
        if (asked !== undefined && asked < waiting) await this.#wait(asked);
      } else if (asked === undefined) {
        await this.#storage.delete(WAKE_AT_KEY);
        await this.#storage.deleteAlarm();
      } else {
        await this.#wait(asked);
      }
    }
    await this.#storage.delete([WAKE_RETRY_KEY, WAKE_ASKED_KEY]);
  }

  async #wait(at: number): Promise<void> {
    await this.#storage.put(WAKE_AT_KEY, at);
    await this.#storage.setAlarm(Math.max(at, ALARM_EARLIEST));
  }
}
