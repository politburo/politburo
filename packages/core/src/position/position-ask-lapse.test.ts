import { describe, expect, it } from "vitest";
import { at, command, made } from "../../test-support/topology/topology-world.ts";
import { enrolmentCodeId } from "../enrolment-code-id/enrolment-code-id.ts";
import type { StoredEvent } from "../event/event.ts";
import type { Unread } from "../inbox/inbox.ts";
import { type LastHeard, LISTENER_WINDOW } from "../last-heard/last-heard.ts";
import { positionId } from "../position-id/position-id.ts";
import { type Instant, instant } from "../time/time.ts";
import { parsePositionKey, parseTeamPath, roleName, topologyName } from "../topology-document/topology-names.ts";
import { TELL_AFTER, UNREAD_GAP } from "../unattended/unattended.ts";
import { type LapseAsk, Position, type PositionAskLapsed, type PositionEvent } from "./position.ts";

// Given a position's events, when LapseAsk with what was read for it, then
// PositionAskLapsed or a refusal (#14, step 2). The decision is given
// `last_heard`'s row as it is and the unread mail, and judges both through
// `attendanceOf`, the function the owner's list marks `unattended` by.

const POSITION = made(positionId("position-1"));
/** When the oldest unread delivery was created. */
const MAIL_AT = 10_000_000;
/** The first instant that mail has waited past the gap: unattended from here for a binding that never asked. */
const PAST_GAP = MAIL_AT + UNREAD_GAP + 1;
/** The first instant a binding that never asked may be recorded: unattended for {@link TELL_AFTER}. */
const LAPSED = PAST_GAP + TELL_AFTER;

/** An ask kept long enough before the mail that the mail's gap, not the listener's window, sets when it is unattended. */
const OLD_ASK = MAIL_AT - LISTENER_WINDOW;

const WAITING: Unread = { kind: "waiting", count: 3, oldestAt: instant_(MAIL_AT) };

function instant_(milliseconds: number): Instant {
  return made(instant(milliseconds));
}

function created(): PositionEvent {
  return {
    type: "PositionCreated",
    v: 1,
    stream: Position.stream(POSITION),
    assertedBy: { kind: "control_plane" },
    occurredAt: instant_(500),
    commandId: command("apply"),
    payload: {
      topology: made(topologyName("build")),
      topologyVersion: 1,
      key: made(parsePositionKey("builders/worker")),
      team: made(parseTeamPath("builders")),
      role: made(roleName("worker")),
    },
  };
}

/** A binding recorded at `boundAt`, long before the mail unless a test says otherwise. */
function bound(generation: number, boundAt = 600): PositionEvent {
  return {
    type: "SessionBound",
    v: 3,
    stream: Position.stream(POSITION),
    assertedBy: { kind: "control_plane" },
    occurredAt: instant_(boundAt),
    commandId: command(`report-${generation}`),
    payload: {
      generation,
      boundBy: { kind: "enrolment_code", id: made(enrolmentCodeId(`code-${generation}`)) },
      charterVersion: 1,
    },
  };
}

function position(...events: readonly PositionEvent[]): Position {
  const stored: readonly StoredEvent<PositionEvent>[] = events.map((event, index) => ({
    ...event,
    streamVersion: index + 1,
    sequence: index + 1,
    recordedAt: instant_(700),
  }));
  return Position.fromEvents(stored);
}

/** `last_heard`'s row: the binding's last contact at `heardAt`, and its ask kept, when it asked. */
function heard(seen: { readonly generation: number; readonly heardAt: number; readonly askedAt?: number }): LastHeard {
  return {
    position: POSITION,
    generation: seen.generation,
    at: instant_(seen.heardAt),
    ...(seen.askedAt === undefined ? {} : { askedAt: instant_(seen.askedAt) }),
  };
}

function lapse(seen: { readonly heard?: LastHeard; readonly unread?: Unread } = {}): LapseAsk {
  return {
    commandId: command("lapse"),
    position: POSITION,
    ...(seen.heard === undefined ? {} : { heard: seen.heard }),
    unread: seen.unread ?? WAITING,
  };
}

/** The one event a decision returned, or a throw naming its refusal. */
function lapsedAt(model: Position, asked: LapseAsk, now: number): PositionAskLapsed {
  const decided = model.lapseAsk(asked, at(now));
  if (!decided.ok) throw new Error(`Expected the asks recorded lapsed, got ${decided.error.code}`);
  const [event, ...rest] = decided.value;
  if (event?.type !== "PositionAskLapsed" || rest.length > 0) throw new Error("Expected one PositionAskLapsed");
  return event;
}

describe("deciding that a position's asks lapsed", () => {
  it("records the binding, its unread mail and the two waits, asserted by the control plane, once its mail has been unattended for the wait before telling", () => {
    expect(position(created(), bound(1)).lapseAsk(lapse(), at(LAPSED))).toEqual({
      ok: true,
      value: [
        {
          type: "PositionAskLapsed",
          v: 1,
          stream: { kind: "position", id: "position-1" },
          assertedBy: { kind: "control_plane" },
          occurredAt: LAPSED,
          commandId: "lapse",
          payload: {
            generation: 1,
            present: false,
            unread: 3,
            unreadSince: MAIL_AT,
            unattendedSince: PAST_GAP,
            gap: UNREAD_GAP,
            tellAfter: TELL_AFTER,
          },
        },
      ],
    });
  });

  it("records no ask kept for a binding that never asked", () => {
    const event = lapsedAt(
      position(created(), bound(1)),
      lapse({ heard: heard({ generation: 1, heardAt: 700 }) }),
      LAPSED,
    );

    expect(Object.hasOwn(event.payload, "askedAt")).toBe(false);
  });

  it("refuses as recent a millisecond before the mail has been unattended for the wait before telling", () => {
    expect(position(created(), bound(1)).lapseAsk(lapse(), at(LAPSED - 1))).toEqual({
      ok: false,
      error: { code: "position_ask_lapse_recent" },
    });
  });

  it("refuses as attended mail that has waited only the gap, and as recent mail a millisecond past it", () => {
    const model = position(created(), bound(1));

    expect(model.lapseAsk(lapse(), at(PAST_GAP - 1))).toEqual({ ok: false, error: { code: "position_attended" } });
    expect(model.lapseAsk(lapse(), at(PAST_GAP))).toEqual({ ok: false, error: { code: "position_ask_lapse_recent" } });
  });

  it("refuses as attended a position with nothing unread", () => {
    expect(position(created(), bound(1)).lapseAsk(lapse({ unread: { kind: "none" } }), at(LAPSED))).toEqual({
      ok: false,
      error: { code: "position_attended" },
    });
  });

  it("counts the wait from the binding's last ask kept when that is later than the mail's gap, and records that ask", () => {
    const askedAt = PAST_GAP + 60_000;
    const lapsed = askedAt + LISTENER_WINDOW + 1 + TELL_AFTER;
    const listening = lapse({ heard: heard({ generation: 1, heardAt: askedAt, askedAt }) });
    const model = position(created(), bound(1));

    expect(model.lapseAsk(listening, at(askedAt + LISTENER_WINDOW))).toEqual({
      ok: false,
      error: { code: "position_attended" },
    });
    expect(model.lapseAsk(listening, at(lapsed - 1))).toEqual({
      ok: false,
      error: { code: "position_ask_lapse_recent" },
    });
    expect(lapsedAt(model, listening, lapsed).payload).toMatchObject({
      generation: 1,
      askedAt,
      present: false,
      unattendedSince: askedAt + LISTENER_WINDOW + 1,
    });
  });

  // The leftover of PR #379 (issuecomment-8068827276): the decision is given `last_heard`'s row as it is, so it must
  // read an earlier generation's ask through `listeningOf`, or a replaced session's listener would hold the new
  // session's mail attended for ever.
  it("holds nothing attended by an earlier generation's ask, however fresh, and records no ask or presence for the new binding", () => {
    const earlier = lapse({ heard: heard({ generation: 1, heardAt: LAPSED, askedAt: LAPSED }) });

    const event = lapsedAt(position(created(), bound(1), bound(2)), earlier, LAPSED);

    expect(event.payload).toMatchObject({ generation: 2, present: false });
    expect(Object.hasOwn(event.payload, "askedAt")).toBe(false);
  });

  it("counts the wait from the binding when it came after the mail was unattended: refused as recent a millisecond before, recorded at it from the binding", () => {
    // A session bound well after its mail was unattended: mail an earlier session took is unread for it too.
    const boundAt = LAPSED + 60_000;
    const model = position(created(), bound(1), bound(2, boundAt));

    expect(model.lapseAsk(lapse(), at(boundAt + TELL_AFTER - 1))).toEqual({
      ok: false,
      error: { code: "position_ask_lapse_recent" },
    });
    const event = lapsedAt(model, lapse(), boundAt + TELL_AFTER);
    expect(event.payload).toMatchObject({ generation: 2, unattendedSince: boundAt, unreadSince: MAIL_AT });
  });

  it("refuses as recent a session bound a second ago whose predecessor's listener asked a minute ago", () => {
    // The reviewer's case on PR #382: generation 1 attended the mail, then generation 2 was bound before its first ask.
    const now = LAPSED + 3_600_000;
    const predecessor = lapse({ heard: heard({ generation: 1, heardAt: now - 60_000, askedAt: now - 60_000 }) });

    expect(position(created(), bound(1)).lapseAsk(predecessor, at(now))).toEqual({
      ok: false,
      error: { code: "position_attended" },
    });
    expect(position(created(), bound(1), bound(2, now - 1_000)).lapseAsk(predecessor, at(now))).toEqual({
      ok: false,
      error: { code: "position_ask_lapse_recent" },
    });
  });

  it("records a session that replaced one whose listener asked until a minute before as unattended from its binding, not from the mail's age", () => {
    // The reviewer's case on PR #382: the mail had waited 90 minutes, but generation 1 attended it until it was replaced.
    const boundAt = MAIL_AT + 90 * 60_000;
    const earlier = lapse({ heard: heard({ generation: 1, heardAt: boundAt - 60_000, askedAt: boundAt - 60_000 }) });

    const event = lapsedAt(position(created(), bound(1), bound(2, boundAt)), earlier, boundAt + TELL_AFTER);

    expect(event.payload).toMatchObject({ generation: 2, unreadSince: MAIL_AT, unattendedSince: boundAt });
  });

  it("records a session present by any contact as present, though its listener asks no more", () => {
    const askedAt = OLD_ASK;
    const working = lapse({ heard: heard({ generation: 1, heardAt: LAPSED, askedAt }) });

    expect(lapsedAt(position(created(), bound(1)), working, LAPSED).payload).toMatchObject({
      present: true,
      askedAt,
    });
  });

  it("decides for a draining position as for a bound one, since its session still holds its mail", () => {
    const drained: PositionEvent = {
      type: "PositionDrainApplied",
      v: 2,
      stream: Position.stream(POSITION),
      assertedBy: { kind: "control_plane" },
      occurredAt: instant_(800),
      commandId: command("drain"),
      payload: { topologyVersion: 2, generation: 1 },
    };

    expect(lapsedAt(position(created(), bound(1), drained), lapse(), LAPSED).payload.generation).toBe(1);
  });

  it.each([
    ["never created", [], "position_unknown"],
    ["created with no session bound", [created()], "position_session_not_bound"],
  ] as const)("refuses a position %s as %s", (_name, events, code) => {
    expect(position(...events).lapseAsk(lapse(), at(LAPSED))).toEqual({ ok: false, error: { code } });
  });

  it("refuses a retired position as position_retired", () => {
    const retired: PositionEvent = {
      type: "PositionRetired",
      v: 1,
      stream: Position.stream(POSITION),
      assertedBy: { kind: "control_plane" },
      occurredAt: instant_(900),
      commandId: command("retire"),
      payload: { topologyVersion: 2 },
    };

    expect(position(created(), retired).lapseAsk(lapse(), at(LAPSED))).toEqual({
      ok: false,
      error: { code: "position_retired" },
    });
  });
});

describe("a position whose asks lapsed", () => {
  /** The position after `event`, folded from its log. */
  function followedBy(event: PositionAskLapsed, ...more: readonly PositionEvent[]): Position {
    return position(created(), bound(1), event, ...more);
  }

  it("holds the ask kept that the event recorded, and none within it for a binding that never asked", () => {
    const askedAt = OLD_ASK;
    const asked = lapsedAt(
      position(created(), bound(1)),
      lapse({ heard: heard({ generation: 1, heardAt: askedAt, askedAt }) }),
      LAPSED,
    );
    const never = lapsedAt(position(created(), bound(1)), lapse(), LAPSED);

    expect(followedBy(asked).state).toMatchObject({
      status: "bound",
      session: { generation: 1, askLapsed: { askedAt } },
    });
    expect(followedBy(never).state).toMatchObject({ status: "bound", session: { generation: 1, askLapsed: {} } });
  });

  it("refuses as told while the binding has not asked since, and records again once its ask kept moved past the event's and lapsed", () => {
    const askedAt = OLD_ASK;
    const told = followedBy(
      lapsedAt(
        position(created(), bound(1)),
        lapse({ heard: heard({ generation: 1, heardAt: askedAt, askedAt }) }),
        LAPSED,
      ),
    );
    const later = LAPSED + 3_600_000;

    expect(told.lapseAsk(lapse({ heard: heard({ generation: 1, heardAt: later, askedAt }) }), at(later))).toEqual({
      ok: false,
      error: { code: "position_ask_lapse_told" },
    });
    const askedAgain = askedAt + 1;
    const back = told.lapseAsk(
      lapse({ heard: heard({ generation: 1, heardAt: later, askedAt: askedAgain }) }),
      at(later),
    );
    expect(back.ok && back.value[0]?.payload).toMatchObject({ askedAt: askedAgain });
  });

  it("refuses a binding that never asked as told until its first ask, and records it again once that ask lapsed", () => {
    const told = followedBy(lapsedAt(position(created(), bound(1)), lapse(), LAPSED));
    const later = LAPSED + 3_600_000;

    expect(told.lapseAsk(lapse({ heard: heard({ generation: 1, heardAt: later }) }), at(later))).toEqual({
      ok: false,
      error: { code: "position_ask_lapse_told" },
    });
    const firstAsk = LAPSED;
    const back = told.lapseAsk(
      lapse({ heard: heard({ generation: 1, heardAt: later, askedAt: firstAsk }) }),
      at(later),
    );
    expect(back.ok && back.value[0]?.payload).toMatchObject({ askedAt: firstAsk });
  });

  it("records a new binding afresh: a session bound after the event has not been told", () => {
    const told = followedBy(lapsedAt(position(created(), bound(1)), lapse(), LAPSED), bound(2));
    const later = LAPSED + 3_600_000;

    expect(told.state).toMatchObject({ status: "bound", session: { generation: 2 } });
    expect(Object.hasOwn(told.state.status === "bound" ? told.state.session : {}, "askLapsed")).toBe(false);
    expect(lapsedAt(told, lapse(), later).payload.generation).toBe(2);
  });

  it("refuses to fold an event of another generation, or one for a position no session holds", () => {
    const event = lapsedAt(position(created(), bound(1)), lapse(), LAPSED);

    expect(() => position(created(), bound(1), bound(2), event)).toThrow(/generation 1 to a session of generation 2/);
    expect(() => position(created(), event)).toThrow(/cannot follow a position that is created/);
  });
});

describe("whether the alarm watches a position's unread mail", () => {
  const drained: PositionEvent = {
    type: "PositionDrainApplied",
    v: 2,
    stream: Position.stream(POSITION),
    assertedBy: { kind: "control_plane" },
    occurredAt: instant_(800),
    commandId: command("drain"),
    payload: { topologyVersion: 2, generation: 1 },
  };
  const retired: PositionEvent = {
    type: "PositionRetired",
    v: 1,
    stream: Position.stream(POSITION),
    assertedBy: { kind: "control_plane" },
    occurredAt: instant_(900),
    commandId: command("retire"),
    payload: { topologyVersion: 2 },
  };
  const now = instant_(LAPSED);

  it("watches a bound session's mail, naming its generation and when it was bound", () => {
    expect(position(created(), bound(1), bound(2, 650)).unaskedWatch({ now, unread: WAITING })).toEqual({
      generation: 2,
      boundAt: 650,
    });
  });

  it("watches a draining session's mail as a bound one's", () => {
    expect(position(created(), bound(1), drained).unaskedWatch({ now, unread: WAITING })).toEqual({
      generation: 1,
      boundAt: 600,
    });
  });

  it.each([
    ["never created", []],
    ["created with no session bound", [created()]],
    ["retired", [created(), retired]],
  ] as const)("watches nothing for a position %s", (_name, events) => {
    expect(position(...events).unaskedWatch({ now, unread: WAITING })).toBeUndefined();
  });

  it("watches nothing for a session told of its lapse until it asks again, and watches it once it has", () => {
    const told = position(created(), bound(1), lapsedAt(position(created(), bound(1)), lapse(), LAPSED));
    const later = instant_(LAPSED + 60_000);

    expect(
      told.unaskedWatch({ heard: heard({ generation: 1, heardAt: LAPSED + 60_000 }), now: later, unread: WAITING }),
    ).toBeUndefined();
    expect(
      told.unaskedWatch({
        heard: heard({ generation: 1, heardAt: LAPSED + 60_000, askedAt: LAPSED + 60_000 }),
        now: later,
        unread: WAITING,
      }),
    ).toEqual({ generation: 1, boundAt: 600 });
  });

  it("watches a told session again once the mail of its lapse is read, though it has not asked", () => {
    const told = position(created(), bound(1), lapsedAt(position(created(), bound(1)), lapse(), LAPSED));
    const later = instant_(LAPSED + 60_000);
    const heardNow = heard({ generation: 1, heardAt: LAPSED + 60_000 });

    expect(told.unaskedWatch({ heard: heardNow, now: later, unread: { kind: "none" } })).toEqual({
      generation: 1,
      boundAt: 600,
    });
    // Mail sent after the lapse's oldest, which the lapse never told of, once what it told of is read.
    const newer: Unread = { kind: "waiting", count: 1, oldestAt: instant_(MAIL_AT + 1) };
    expect(told.unaskedWatch({ heard: heardNow, now: later, unread: newer })).toEqual({
      generation: 1,
      boundAt: 600,
    });
    expect(
      told.unaskedWatch({ heard: heardNow, now: later, unread: { ...newer, oldestAt: instant_(MAIL_AT) } }),
    ).toBeUndefined();
  });
});

describe("the stored PositionAskLapsed's schema", () => {
  const payload = {
    generation: 1,
    present: false,
    unread: 1,
    unreadSince: MAIL_AT,
    unattendedSince: PAST_GAP,
    gap: UNREAD_GAP,
    tellAfter: TELL_AFTER,
  };
  const reads = (changed: Record<string, unknown>) =>
    Position.events.safeParse({ type: "PositionAskLapsed", v: 1, payload: changed }).success;

  it("reads one unread delivery and generation 1, and refuses none unread or generation 0", () => {
    expect(reads(payload)).toBe(true);
    expect(reads({ ...payload, unread: 0 })).toBe(false);
    expect(reads({ ...payload, generation: 0 })).toBe(false);
  });

  it("refuses a key it does not know, and a payload without the time the mail was unattended from", () => {
    const { unattendedSince: _left, ...without } = payload;

    expect(reads({ ...payload, extra: true })).toBe(false);
    expect(reads(without)).toBe(false);
  });
});
