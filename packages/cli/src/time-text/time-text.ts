/** An instant as ISO 8601, or as milliseconds for one past what a date can hold. */
export function when(milliseconds: number): string {
  const at = new Date(milliseconds);
  return Number.isNaN(at.getTime()) ? `${milliseconds} milliseconds after the epoch` : at.toISOString();
}

/**
 * A time since, in whole seconds under two minutes, minutes under two hours,
 * hours under two days, and days after. Never negative: the server's clock
 * may be a little ahead of this one, so a contact can seem to come from the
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
