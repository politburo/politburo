/**
 * The header by which the Worker tells the workspace's object how much of a
 * request's time has gone already, in whole milliseconds from when the
 * Worker first took the call. It is set on the second try only, after the
 * first was cut off, so a receive asked again holds only what is left of the
 * wait its caller asked for. The Worker removes it from every request it
 * takes, so a caller cannot set it. The core reads no header of that name,
 * so it reads a request asked again as it read the first.
 */
export const WAIT_SPENT_HEADER = "politburo-wait-spent";

/**
 * Reads the time already spent from a request the Worker passed: 0 when the
 * header is absent, as on every first try. Any other value than whole
 * milliseconds in decimal digits is a bug in the Worker, which alone sets it,
 * and throws.
 */
export function waitSpent(headers: Headers): number {
  const value = headers.get(WAIT_SPENT_HEADER);
  if (value === null) return 0;
  if (!/^[0-9]{1,15}$/.test(value)) throw new Error(`The Worker set ${WAIT_SPENT_HEADER} to no whole milliseconds`);
  return Number(value);
}
