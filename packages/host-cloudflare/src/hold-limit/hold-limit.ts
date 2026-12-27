import { RECEIVE_WAIT_MAX } from "@politburo/core";

// Apart from the hold itself, which uses the Workers' socket types, since the
// deploy tool's tests, checked with Node's types, read these bounds.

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
