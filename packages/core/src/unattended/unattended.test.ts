import { describe, expect, it } from "vitest";
import { made } from "../../test-support/topology/topology-world.ts";
import type { Unread } from "../inbox/inbox.ts";
import type { Listening } from "../last-heard/last-heard.ts";
import { type Instant, instant } from "../time/time.ts";
import { attendanceOf } from "./unattended.ts";

/** The gap unread mail waits before it counts: the presence window and a contact's granularity, 16 minutes. */
const GAP = 960_000;

/** How long after its last ask kept a listener still listens: the presence window and an ask's granularity, 20 minutes. */
const LISTENER_GAP = 1_200_000;

const SENT_AT = 1_000_000;

function at(milliseconds: number): Instant {
  return made(instant(milliseconds));
}

function waiting(oldestAt: number): Unread {
  return { kind: "waiting", count: 3, oldestAt: at(oldestAt) };
}

function askedAt(milliseconds: number, now: number): Listening {
  return { lastAskedAt: at(milliseconds), listening: now - milliseconds <= LISTENER_GAP };
}

const NEVER_ASKED: Listening = { listening: false };

describe("attendanceOf", () => {
  it("has nothing to attend when no mail waits unread, whatever the listener does", () => {
    for (const listening of [NEVER_ASKED, askedAt(SENT_AT, SENT_AT + 10 * LISTENER_GAP)]) {
      expect(attendanceOf({ unread: { kind: "none" }, listening, now: at(SENT_AT + 10 * GAP) })).toEqual({
        kind: "nothing_unread",
      });
    }
  });

  it("marks mail no listener asks for once it has waited a millisecond past the gap, and not at the gap", () => {
    const from = at(SENT_AT + GAP + 1);

    expect(attendanceOf({ unread: waiting(SENT_AT), listening: NEVER_ASKED, now: at(SENT_AT + GAP) })).toEqual({
      kind: "attended",
      from,
    });
    expect(attendanceOf({ unread: waiting(SENT_AT), listening: NEVER_ASKED, now: from })).toEqual({
      kind: "unattended",
      since: from,
    });
    // Later still, it has been unattended since the same instant.
    expect(attendanceOf({ unread: waiting(SENT_AT), listening: NEVER_ASKED, now: at(SENT_AT + 5 * GAP) })).toEqual({
      kind: "unattended",
      since: from,
    });
  });

  it("does not mark mail past the gap while a listener asks, and marks it a millisecond after the listener's gap", () => {
    const asked = SENT_AT + 60_000;
    const from = at(asked + LISTENER_GAP + 1);
    const now = asked + LISTENER_GAP;

    expect(attendanceOf({ unread: waiting(SENT_AT), listening: askedAt(asked, now), now: at(now) })).toEqual({
      kind: "attended",
      from,
    });
    expect(attendanceOf({ unread: waiting(SENT_AT), listening: askedAt(asked, now + 1), now: from })).toEqual({
      kind: "unattended",
      since: from,
    });
  });

  it("counts from the gap when the last ask ended before the mail had waited it", () => {
    // The listener went long before the mail came: the gap is the later bound.
    const asked = SENT_AT - 2 * LISTENER_GAP;
    const from = at(SENT_AT + GAP + 1);

    expect(
      attendanceOf({ unread: waiting(SENT_AT), listening: askedAt(asked, SENT_AT + GAP), now: at(SENT_AT + GAP) }),
    ).toEqual({ kind: "attended", from });
    expect(attendanceOf({ unread: waiting(SENT_AT), listening: askedAt(asked, SENT_AT + GAP + 1), now: from })).toEqual(
      { kind: "unattended", since: from },
    );
  });
});
