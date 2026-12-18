import { type Notify, RECEIVE_WAIT_MAX, type Served } from "@politburo/core";

/**
 * The most receives one workspace object holds at once: one listener for
 * every position a topology may have (the core's `POSITIONS_MAX`, which its
 * entry point does not export). A hold is
 * small, a pending call, a timer and a closure, so the cap bounds what a
 * flood of waiting receives can make the object keep, not ordinary use. Past
 * it a receive that asked to wait is answered at once, empty, and its
 * listener asks again, as it would at the end of a hold.
 */
export const HOLDS_MAX = 1_000;

/**
 * The most receives one object holds at once for one position: its session
 * and its listener, each with room for one more while a client re-arms
 * before the platform has seen its earlier call go. So one position, whose
 * session or listener a bug sets asking in a loop, cannot take the holds
 * every other position needs. Past it, as past {@link HOLDS_MAX}, a receive
 * that asked to wait is answered at once.
 */
export const HOLDS_PER_POSITION_MAX = 4;

/** The host's limit on a hold, in milliseconds, when the setting is absent: 50 seconds. */
export const HOLD_LIMIT_DEFAULT = 50_000;

/**
 * The least the setting may be: one second. A shorter hold would turn a
 * listener into a client that asks without pause.
 */
export const HOLD_LIMIT_MIN = 1_000;

/**
 * The most the setting may be: the longest wait the core lets a receive ask
 * for, past which a longer limit could never apply.
 */
export const HOLD_LIMIT_MAX: number = RECEIVE_WAIT_MAX;

/**
 * Reads the host's limit on a hold from its setting, `RECEIVE_HOLD_LIMIT_MS`:
 * a whole number of milliseconds, written in decimal digits alone, from
 * {@link HOLD_LIMIT_MIN} to {@link HOLD_LIMIT_MAX}. Absent, it is
 * {@link HOLD_LIMIT_DEFAULT}. Any other value is a fault in the deployment's
 * set-up and throws, so a mistyped setting shows at the first receive that
 * asks to wait rather than quietly holding for some other time.
 */
export function holdLimit(setting: string | undefined): number {
  if (setting === undefined) return HOLD_LIMIT_DEFAULT;
  const limit = /^[0-9]{1,7}$/.test(setting) ? Number(setting) : Number.NaN;
  if (!(limit >= HOLD_LIMIT_MIN && limit <= HOLD_LIMIT_MAX)) {
    throw new Error(
      `RECEIVE_HOLD_LIMIT_MS must be a whole number of milliseconds from ${HOLD_LIMIT_MIN} to ${HOLD_LIMIT_MAX}`,
    );
  }
  return limit;
}

/** One receive held on the notice for a position, from when it is taken until it is released. */
export type Hold = {
  /** Settles at the first notice for the position after the hold was taken. */
  readonly notice: Promise<void>;
  /** Ends the hold. Releasing it again changes nothing. */
  readonly release: () => void;
};

/**
 * The receives a workspace object holds, by position, and the object's
 * notify: a notice for a position ends every hold on it. This is the only
 * thing the object keeps in memory between calls, and losing it costs
 * nothing: the mail is in storage, and the listener's next receive finds it.
 */
export class ReceiveHolds implements Notify {
  readonly #waiting = new Map<string, Set<() => void>>();
  readonly #held = new Set<Hold>();
  readonly #heldFor = new Map<string, number>();

  /** How many holds are taken and not yet released. */
  get size(): number {
    return this.#held.size;
  }

  mailWaiting(position: string): Promise<void> {
    const ends = this.#waiting.get(position) ?? new Set();
    this.#waiting.delete(position);
    for (const end of ends) end();
    return Promise.resolve();
  }

  /**
   * Takes a hold on the next notice for `position`, or none when
   * {@link HOLDS_MAX} holds are taken already, or
   * {@link HOLDS_PER_POSITION_MAX} for the position. The caller releases what
   * it takes, whatever ends the hold; a hold counts until it is released,
   * after its notice too.
   */
  take(position: string): Hold | undefined {
    const heldFor = this.#heldFor.get(position) ?? 0;
    if (this.#held.size >= HOLDS_MAX || heldFor >= HOLDS_PER_POSITION_MAX) return undefined;
    const { promise, resolve } = Promise.withResolvers<void>();
    const ends = this.#waiting.get(position) ?? new Set();
    ends.add(resolve);
    this.#waiting.set(position, ends);
    const hold: Hold = {
      notice: promise,
      release: () => {
        if (!this.#held.delete(hold)) return;
        const count = (this.#heldFor.get(position) ?? 0) - 1;
        if (count === 0) this.#heldFor.delete(position);
        else this.#heldFor.set(position, count);
        const left = this.#waiting.get(position);
        left?.delete(resolve);
        if (left?.size === 0) this.#waiting.delete(position);
      },
    };
    this.#held.add(hold);
    this.#heldFor.set(position, heldFor + 1);
    return hold;
  }
}

/** What ended a hold: the notice, the limit, or the caller going away. */
export type HoldEnd = "notice" | "limit" | "abandoned";

/**
 * Starts waiting for the first of the notice, `limit` milliseconds, or
 * `signal` aborting: `ended` settles with whichever came first, and never
 * rejects. `stop` removes the timer and the listener on the signal; the
 * caller calls it however the hold ends, so nothing is left running, and a
 * promise that lost the race is never settled and holds nothing after it.
 */
export function startWaiting(ends: {
  readonly notice: Promise<void>;
  readonly limit: number;
  readonly signal: AbortSignal;
}): { readonly ended: Promise<HoldEnd>; readonly stop: () => void } {
  const { notice, limit, signal } = ends;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abandon: (() => void) | undefined;
  const ended = Promise.race([
    notice.then(() => "notice" as const),
    new Promise<"limit">((resolve) => {
      timer = setTimeout(() => resolve("limit"), limit);
    }),
    new Promise<"abandoned">((resolve) => {
      abandon = () => resolve("abandoned");
      if (signal.aborted) abandon();
      else signal.addEventListener("abort", abandon);
    }),
  ]);
  const stop = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    if (abandon !== undefined) signal.removeEventListener("abort", abandon);
  };
  return { ended, stop };
}

/**
 * Serves one request, holding it while the core asks for a wait. `ask`
 * serves the request once, as a new call with a new context; it is called
 * at most three times, and never once the caller has gone away.
 *
 * The order is the core's: serve; if the answer carries a wait, take the
 * hold on the notice for its position, then serve again, so a notice that
 * came while the core answered is not missed; if that answer still carries
 * a wait, wait for the notice, the limit or the caller going away; then,
 * unless the caller went away, serve once more and send that answer,
 * whatever it is: mail, nothing, or a refusal such as a session replaced
 * during the hold. The hold lasts no longer than what is left of the wait
 * asked for, once `spent` is taken from it, or the host's limit, whichever
 * is shorter; with nothing left the first answer is sent at once, as for a
 * receive that asked for no wait. Past {@link HOLDS_MAX} holds, or
 * {@link HOLDS_PER_POSITION_MAX} for the position, the
 * first answer is sent at once. The hold is released however this ends,
 * a throw from `ask` included.
 */
export async function holdReceive(held: {
  readonly ask: () => Promise<Served>;
  readonly holds: ReceiveHolds;
  /** The host's limit on a hold, read only when the core asks for a wait. */
  readonly limit: () => number;
  /**
   * How much of the wait asked for has gone already, in milliseconds: 0 for
   * a request asked once, and the time since the Worker first took the call
   * when it asks again after a cut-off (see `WAIT_SPENT_HEADER`).
   */
  readonly spent: number;
  /** Aborts when the caller goes away. */
  readonly signal: AbortSignal;
}): Promise<Response> {
  const { ask, holds, signal } = held;
  const first = await ask();
  if (first.wait === undefined || signal.aborted) return first.response;
  const left = first.wait.longest - held.spent;
  if (left <= 0) return first.response;
  const limit = Math.min(left, held.limit());
  const hold = holds.take(first.wait.position);
  if (hold === undefined) return first.response;
  // The limit runs from when the hold is taken, so the second ask counts against it.
  const waiting = startWaiting({ notice: hold.notice, limit, signal });
  try {
    const again = await ask();
    if (again.wait === undefined) return again.response;
    if ((await waiting.ended) === "abandoned") return again.response;
    return (await ask()).response;
  } finally {
    waiting.stop();
    hold.release();
  }
}
