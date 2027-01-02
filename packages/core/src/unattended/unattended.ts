import type { Unread } from "../inbox/inbox.ts";
import { CONTACT_GRANULARITY, LISTENER_WINDOW, type Listening, PRESENCE_WINDOW } from "../last-heard/last-heard.ts";
import { addDuration, type Duration, duration, type Instant } from "../time/time.ts";

/**
 * Whether a position's mail is read, judged as an owner's list marks it and
 * as wake's alarm will tell a person of it (#14, step 2): one function, so the
 * two never disagree. Mail is unattended once it has waited unread past the
 * gap, {@link PRESENCE_WINDOW} and a {@link CONTACT_GRANULARITY} more, and no
 * listener asks for it: its ask kept is more than {@link LISTENER_WINDOW} old,
 * as `listeningOf` reads it. It takes only the ask kept of what `listeningOf`
 * gives, not its flag, so no flag judged at another time can disagree with its
 * answer; and it takes it from `listeningOf`, which drops an ask kept by an
 * earlier generation, never from `last_heard` as it is, which would let a
 * replaced session's ask hold mail attended. A session that works on
 * with its listener gone is heard from at every call, so presence says
 * nothing here; only its asks do (issue #256).
 *
 * - `nothing_unread`: no delivery waits unread, so nothing is to be attended.
 * - `attended`: mail waits, but has not waited past the gap or a listener
 *   still asks; `from` is the first instant it would be unattended if no mail
 *   is read and no listener asks again.
 * - `unattended`: since `since`, the first instant both held.
 *
 * The owner's list reads only the kind. `from` and `since` are for wake's
 * alarm (step 2, change 3): `unaskedDueAt` marks the mail to be judged
 * {@link TELL_AFTER} after `from`, or after `since`, or after the binding
 * where that is later, so the alarm never works either out again and drifts
 * from the list; the change after it tells a person how long mail has been
 * unattended from `since`.
 */
export type Attendance =
  | { readonly kind: "nothing_unread" }
  | { readonly kind: "attended"; readonly from: Instant }
  | { readonly kind: "unattended"; readonly since: Instant };

/**
 * How a position's unread mail stands at `now`. Mail that has waited exactly
 * the gap is not yet unattended, and a listener whose ask kept is exactly
 * {@link LISTENER_WINDOW} old still listens, as `listeningOf` says, since both
 * read that one constant: a millisecond more is past each. A binding that never
 * asked, or a position no session holds, has no listener, so its mail is
 * unattended from the moment it passes the gap. Throws, as `addDuration` does,
 * for a time kept within the gap of the last safe integer, which no clock gives.
 */
export function attendanceOf(seen: {
  readonly unread: Unread;
  /** The current binding's ask kept, as `listeningOf` gives it: none when it never asked, or the ask was an earlier generation's. */
  readonly listening: Pick<Listening, "lastAskedAt">;
  readonly now: Instant;
}): Attendance {
  const { unread, now } = seen;
  const { lastAskedAt } = seen.listening;
  if (unread.kind === "none") return { kind: "nothing_unread" };
  const pastGap = addDuration(unread.oldestAt, PAST_UNREAD_GAP);
  const from = lastAskedAt === undefined ? pastGap : later(pastGap, addDuration(lastAskedAt, PAST_ASK_GAP));
  return now < from ? { kind: "attended", from } : { kind: "unattended", since: from };
}

export type MailAttentionReason = "lapse" | "unread_without_listener";

/** A standing lapse takes precedence even after a receipt or a later send. */
export function mailAttention(seen: {
  readonly lapse: { readonly askedAt?: Instant } | undefined;
  readonly unread: Unread;
  readonly listening: Listening;
  readonly now: Instant;
}): { readonly unattended: false } | { readonly unattended: true; readonly reason: MailAttentionReason } {
  if (lapseStands({ lapse: seen.lapse, lastAskedAt: seen.listening.lastAskedAt }))
    return { unattended: true, reason: "lapse" };
  if (attendanceOf(seen).kind === "unattended") return { unattended: true, reason: "unread_without_listener" };
  return { unattended: false };
}

/**
 * Whether a binding's recorded lapse still stands: one was recorded for it,
 * and its listener has not asked since, its ask kept now being `lastAskedAt`
 * as `listeningOf` reads it for the binding's generation, against the one the
 * lapse recorded, absent when it had never asked. Nothing else ends a lapse
 * while its binding holds: reading its mail does not, nor does mail sent
 * after it, so a lapse is told once and stands until its listener asks again
 * (the owners' ruling on #14, 25 Dec 2026). A new binding or a retirement ends
 * it by ending the binding. While it stands, the alarm marks the binding no
 * more, a telling names it, and the owner's list calls its mail unattended.
 */
export function lapseStands(seen: {
  readonly lapse: { readonly askedAt?: Instant } | undefined;
  readonly lastAskedAt: Instant | undefined;
}): boolean {
  const { lapse, lastAskedAt } = seen;
  if (lapse === undefined) return false;
  const askedSince = lastAskedAt !== undefined && (lapse.askedAt === undefined || lastAskedAt > lapse.askedAt);
  return !askedSince;
}

function later(a: Instant, b: Instant): Instant {
  return a < b ? b : a;
}

/**
 * The gap unread mail waits before it can be unattended: {@link PRESENCE_WINDOW}
 * and a {@link CONTACT_GRANULARITY} more. The listener's own wait is
 * {@link LISTENER_WINDOW}, which `listeningOf` reads.
 */
export const UNREAD_GAP: Duration = constant(PRESENCE_WINDOW + CONTACT_GRANULARITY);

/**
 * How long a position's mail must stay unattended before the control plane
 * records that its asks lapsed, and so before a person is told (#14, step 2).
 * A listener that ends and is armed again passes through `unattended` for a
 * while: one held under an agent's monitor is armed again at the agent's next
 * turn, which waits behind a tool call of up to ten minutes, so fifteen leaves
 * such a listener untold. A person hears this long after the mail became
 * unattended, the later of the mail passing {@link UNREAD_GAP} and the
 * listener's window ending after its last ask: about 35 minutes after the last
 * ask when mail was already waiting, and about 31 after the mail when it came
 * to a position no listener asked for. The wait runs from the binding instead
 * when that is later, since a session just bound has had no time to ask.
 */
export const TELL_AFTER: Duration = constant(15 * 60_000);

/** The gap unread mail waits and a millisecond: the first instant it has waited past the gap. */
const PAST_UNREAD_GAP: Duration = constant(UNREAD_GAP + 1);

/** A listener's window and a millisecond: the first instant after its last ask kept that it no longer listens. */
const PAST_ASK_GAP: Duration = constant(LISTENER_WINDOW + 1);

function constant(milliseconds: number): Duration {
  const made = duration(milliseconds);
  if (!made.ok) throw new Error(`A constant does not parse: ${made.error.code}`);
  return made.value;
}
