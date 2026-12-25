import { z } from "zod";
import type { Brand } from "../brand/brand.ts";
import { err, ok, type Result } from "../result/result.ts";

/**
 * A point in time: whole milliseconds since the Unix epoch. A number, so two
 * instants compare with `<` and index in SQLite without parsing. May be
 * negative (before 1970). Never a `Date`.
 */
export type Instant = Brand<number, "Instant">;

/** A length of time: whole milliseconds, zero or more. */
export type Duration = Brand<number, "Duration">;

export type InstantError = { readonly code: "instant_not_integer" };
export type DurationError = { readonly code: "duration_not_integer" | "duration_negative" };

/**
 * Refuses a fraction, NaN, an infinity, and an integer too large for a number
 * to hold exactly (beyond `Number.MAX_SAFE_INTEGER` either way).
 */
export function instant(milliseconds: number): Result<Instant, InstantError> {
  if (!Number.isSafeInteger(milliseconds)) return err({ code: "instant_not_integer" });
  return ok(positiveZero(milliseconds) as Instant);
}

/**
 * An instant as storage keeps it, in an event's payload or a table's column:
 * a number of milliseconds, read through {@link instant}. Every model reads a
 * stored instant with this one schema, so a change to how one reads is made
 * once (#339). It reads over `z.number()`, not `z.int()`, so that `instant` is
 * the one check of a finite number, and one it refuses is refused with its code.
 * `z.number()` refuses NaN, an infinity and what is not a number first.
 */
export const storedInstant: z.ZodType<Instant, number> = z.number().transform((input, context) => {
  const made = instant(input);
  if (made.ok) return made.value;
  context.issues.push({ code: "custom", input, message: made.error.code });
  return z.NEVER;
});

/** Refuses what {@link instant} refuses, and a negative number. */
export function duration(milliseconds: number): Result<Duration, DurationError> {
  if (!Number.isSafeInteger(milliseconds)) return err({ code: "duration_not_integer" });
  if (milliseconds < 0) return err({ code: "duration_negative" });
  return ok(positiveZero(milliseconds) as Duration);
}

/**
 * A duration as storage keeps it, in an event's payload: a number of
 * milliseconds, read through {@link duration}, as {@link storedInstant} reads
 * an instant, so every model reads a stored duration with this one schema.
 */
export const storedDuration: z.ZodType<Duration, number> = z.number().transform((input, context) => {
  const made = duration(input);
  if (made.ok) return made.value;
  context.issues.push({ code: "custom", input, message: made.error.code });
  return z.NEVER;
});

/**
 * The instant `by` after `at`.
 *
 * Throws if the sum is too large for a number to hold exactly. That is some
 * 285,000 years from the epoch, so reaching it is a bug in the caller, not a
 * failure to report.
 */
export function addDuration(at: Instant, by: Duration): Instant {
  const sum = at + by;
  if (!Number.isSafeInteger(sum)) throw new RangeError(`Instant out of range: ${at} + ${by}`);
  return sum as Instant;
}

// -0 is a safe integer, and equal to 0 under `===`, but not under `Object.is`
// or a test's deep equality. Storing one form keeps equal times equal.
function positiveZero(value: number): number {
  return value === 0 ? 0 : value;
}
