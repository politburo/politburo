import { DRAIN_LIMIT_MAX, DRAIN_LIMIT_MIN } from "@politburo/core";

export const DRAIN_UNITS: Readonly<Record<"d" | "h" | "m", number>> = { d: 86_400_000, h: 3_600_000, m: 60_000 };

/** Both limits in #297 take whole days, hours and minutes in that order. */
export function minuteLimit(given: string): number | undefined {
  const parts = /^(?:(\d{1,5})d)?(?:(\d{1,5})h)?(?:(\d{1,7})m)?$/.exec(given);
  if (parts === null || given === "") return undefined;
  const [, days, hours, minutes] = parts;
  const limit =
    Number(days ?? 0) * DRAIN_UNITS.d + Number(hours ?? 0) * DRAIN_UNITS.h + Number(minutes ?? 0) * DRAIN_UNITS.m;
  return limit < DRAIN_LIMIT_MIN || limit > DRAIN_LIMIT_MAX ? undefined : limit;
}

/** An instant as ISO 8601, or as milliseconds for one past what a date can hold. */
export function when(milliseconds: number): string {
  const at = new Date(milliseconds);
  return Number.isNaN(at.getTime()) ? `${milliseconds} milliseconds after the epoch` : at.toISOString();
}

/**
 * A length of time, past or left, rounded down, in whole seconds under two
 * minutes, minutes under two hours, hours under two days, and days after.
 * Rounded down, a time left never says more than there is, so a session told
 * "in 10m" has at least ten minutes. Never negative: the server's clock may
 * be a little ahead of this one, so a contact can seem to come from the
 * future.
 */
export function age(milliseconds: number): string {
  const seconds = Math.floor(Math.max(0, milliseconds) / 1000);
  if (seconds < 120) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 120) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}
