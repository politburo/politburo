import type { Instant } from "../time/time.ts";

/**
 * "Call me at time T": how the core asks the host to call it back later, for
 * work that falls due, such as a receipt deadline or a timed delivery.
 *
 * The host keeps one time, the earliest asked for that has not yet been
 * called. Asking for a later time while an earlier one is waiting changes
 * nothing; asking for an earlier one replaces it. A time already past is due
 * at once. When the host calls, the time is spent, and nothing is waiting
 * until the core asks again.
 *
 * The call comes at the time asked for or later, never earlier, and it may
 * come more than once for one request. The call says nothing about why it
 * came: the core works out from its storage what is due at the call's time,
 * does it, and asks again for the next time anything falls due. Running due
 * work late or twice must change nothing, so the core never needs to cancel:
 * a call that finds nothing due does nothing.
 *
 * The time asked for is the host's own state, kept as durably as storage (a
 * Durable Object keeps it in its own storage, which survives hibernation).
 * Nothing comes back to the
 * core from asking, so the core learns nothing between calls but what it
 * committed to storage.
 */
export interface Wake {
  /** Resolves once the host holds the request, by the rule above. */
  callAt(at: Instant): Promise<void>;
}

/**
 * The plain default, for a host that cannot call the core back. It keeps
 * nothing, so nothing falls due by itself: work marked due is done when a call
 * next meets its stream. A run of returns cut off, whichever command began it,
 * a hand-over, an owner's end, an expiry or an apply that retired the
 * position, is finished on such a host when an owner ends the drain again,
 * which returns a retired position's mail while it refuses the end, or when
 * the same apply is sent again; until then the mail waits and the mark stays
 * (#330, the owners' ruling of 25 Dec 2026). A drain with a limit likewise
 * expires only when its session next calls.
 */
export const noWake: Wake = {
  callAt: () => Promise.resolve(),
};
