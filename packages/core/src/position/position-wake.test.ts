import { describe, expect, it } from "vitest";
import { at, command, made } from "../../test-support/topology/topology-world.ts";
import { enrolmentCodeId } from "../enrolment-code-id/enrolment-code-id.ts";
import type { StoredEvent } from "../event/event.ts";
import { CONTACT_GRANULARITY, type LastHeard, PRESENCE_WINDOW } from "../last-heard/last-heard.ts";
import { positionId } from "../position-id/position-id.ts";
import {
  providerCode,
  providerSessionId,
  WAKE_ANSWER_WAIT,
  type WakeAnswer,
  wakeMethod,
  wakeRequestId,
} from "../providers/providers.ts";
import { sessionLink } from "../session-link/session-link.ts";
import { type Instant, instant } from "../time/time.ts";
import { parsePositionKey, parseTeamPath, roleName } from "../topology-document/topology-names.ts";
import { TELL_AFTER, UNREAD_GAP } from "../unattended/unattended.ts";
import { type AnswerWake, type ExpireWake, Position, type PositionEvent, type RequestWake } from "./position.ts";

// Given a position's events, when RequestWake, AnswerWake or ExpireWake, then
// the wake's event or a refusal (#14, step 3). A lapse with no session
// present gives at most one request; its answer, or its expiry once it has
// waited WAKE_ANSWER_WAIT, is recorded once.

const POSITION = made(positionId("position-1"));
const METHOD = made(wakeMethod("routine-builders"));
const REQUEST = made(wakeRequestId("request-1"));
/** When the lapse was recorded, and the request made. */
const LAPSED = 20_000_000;

function instant_(milliseconds: number): Instant {
  return made(instant(milliseconds));
}

function event(type: PositionEvent["type"], payload: unknown, v = 1): PositionEvent {
  // The fold's own schema checks each body, so a test writes them as plain data and lets it.
  const body = Position.events.parse({ type, v, payload });
  return {
    ...body,
    stream: Position.stream(POSITION),
    assertedBy:
      body.type.startsWith("WakeA") || body.type === "WakeRejected"
        ? { kind: "provider", id: METHOD }
        : { kind: "control_plane" },
    occurredAt: instant_(LAPSED),
    commandId: command(`${type}-${JSON.stringify(payload).length}`),
  };
}

const created = (): PositionEvent =>
  event("PositionCreated", {
    topology: "build",
    topologyVersion: 1,
    key: made(parsePositionKey("builders/worker")),
    team: made(parseTeamPath("builders")),
    role: made(roleName("worker")),
  });

const bound = (generation: number): PositionEvent =>
  event(
    "SessionBound",
    {
      generation,
      boundBy: { kind: "enrolment_code", id: made(enrolmentCodeId(`code-${generation}`)) },
      charterVersion: 1,
    },
    3,
  );

const lapsed = (seen: { readonly generation?: number; readonly askedAt?: number; readonly present?: boolean } = {}) =>
  event("PositionAskLapsed", {
    generation: seen.generation ?? 1,
    ...(seen.askedAt === undefined ? {} : { askedAt: seen.askedAt }),
    present: seen.present ?? false,
    unread: 1,
    unreadSince: 1_000,
    unattendedSince: 1_000 + UNREAD_GAP + 1,
    gap: UNREAD_GAP,
    tellAfter: TELL_AFTER,
  });

const requested = (seen: { readonly generation?: number; readonly askedAt?: number; readonly request?: string } = {}) =>
  event("WakeRequested", {
    request: seen.request ?? REQUEST,
    generation: seen.generation ?? 1,
    ...(seen.askedAt === undefined ? {} : { askedAt: seen.askedAt }),
    method: METHOD,
  });

const accepted = (): PositionEvent => event("WakeAccepted", { request: REQUEST });
const expired = (): PositionEvent => event("WakeExpired", { request: REQUEST, waited: WAKE_ANSWER_WAIT });

function position(...events: readonly PositionEvent[]): Position {
  const stored: readonly StoredEvent<PositionEvent>[] = events.map((each, index) => ({
    ...each,
    streamVersion: index + 1,
    sequence: index + 1,
    recordedAt: each.occurredAt,
  }));
  return Position.fromEvents(stored);
}

function request(heard?: LastHeard): RequestWake {
  return {
    commandId: command("wake"),
    position: POSITION,
    request: REQUEST,
    method: METHOD,
    ...(heard === undefined ? {} : { heard }),
  };
}

function answer(given: WakeAnswer, request = REQUEST): AnswerWake {
  return { commandId: command("answer"), position: POSITION, request, answer: given };
}

const expire: ExpireWake = { commandId: command("expire"), position: POSITION, request: REQUEST };

function refusal(decided: { readonly ok: boolean; readonly error?: { readonly code: string } }): string | undefined {
  return decided.ok ? undefined : decided.error?.code;
}

describe("deciding a wake request", () => {
  it("records the request for the binding's lapse, asserted by the control plane, with the lapse's ask kept", () => {
    const model = position(created(), bound(1), lapsed({ askedAt: 5_000 }));

    expect(model.requestWake(request(), at(LAPSED))).toEqual({
      ok: true,
      value: [
        {
          type: "WakeRequested",
          v: 1,
          stream: { kind: "position", id: "position-1" },
          assertedBy: { kind: "control_plane" },
          occurredAt: LAPSED,
          commandId: "wake",
          payload: { request: "request-1", generation: 1, askedAt: 5_000, method: "routine-builders" },
        },
      ],
    });
  });

  it("records no ask kept for a lapse of a binding that never asked", () => {
    const decided = position(created(), bound(1), lapsed()).requestWake(request(), at(LAPSED));

    expect(decided.ok && Object.hasOwn(decided.value[0]?.payload ?? {}, "askedAt")).toBe(false);
  });

  it("refuses a position no apply made, one no session holds, and one retired", () => {
    expect(refusal(position().requestWake(request(), at(LAPSED)))).toBe("position_unknown");
    expect(refusal(position(created()).requestWake(request(), at(LAPSED)))).toBe("position_session_not_bound");
    expect(
      refusal(position(created(), event("PositionRetired", { topologyVersion: 2 })).requestWake(request(), at(LAPSED))),
    ).toBe("position_retired");
  });

  it("refuses a binding whose asks never lapsed, and one whose lapse found its session present", () => {
    expect(refusal(position(created(), bound(1)).requestWake(request(), at(LAPSED)))).toBe("position_not_lapsed");
    expect(refusal(position(created(), bound(1), lapsed({ present: true })).requestWake(request(), at(LAPSED)))).toBe(
      "position_present",
    );
  });

  it("refuses a lapse of an earlier binding, which a new binding leaves behind", () => {
    expect(refusal(position(created(), bound(1), lapsed(), bound(2)).requestWake(request(), at(LAPSED)))).toBe(
      "position_not_lapsed",
    );
  });

  it("refuses a lapse the session's listener has asked past since, though it is not present now", () => {
    const listened: LastHeard = { position: POSITION, generation: 1, at: instant_(LAPSED), askedAt: instant_(LAPSED) };
    const later = LAPSED + PRESENCE_WINDOW + CONTACT_GRANULARITY + 1;

    expect(refusal(position(created(), bound(1), lapsed()).requestWake(request(listened), at(later)))).toBe(
      "position_asked",
    );
  });

  it("refuses a session heard from since the lapse without asking, while it is present, and asks once it is not", () => {
    // A heartbeat keeps the ask the lapse recorded, and only says the session is at work.
    const heartbeat: LastHeard = { position: POSITION, generation: 1, at: instant_(LAPSED) };
    const window = LAPSED + PRESENCE_WINDOW + CONTACT_GRANULARITY;
    const model = position(created(), bound(1), lapsed());

    expect(refusal(model.requestWake(request(heartbeat), at(window)))).toBe("position_present");
    expect(model.requestWake(request(heartbeat), at(window + 1)).ok).toBe(true);
  });

  it("refuses a draining position, since no new session can take it", () => {
    const drained = event("PositionDrainApplied", { topologyVersion: 2, generation: 1 }, 2);

    expect(refusal(position(created(), bound(1), lapsed(), drained).requestWake(request(), at(LAPSED)))).toBe(
      "position_draining",
    );
  });

  it("refuses a second request for the same lapse, answered or not, and asks again for a later lapse", () => {
    const once = [created(), bound(1), lapsed({ askedAt: 5_000 }), requested({ askedAt: 5_000 })];

    expect(refusal(position(...once).requestWake(request(), at(LAPSED)))).toBe("wake_requested");
    expect(refusal(position(...once, accepted()).requestWake(request(), at(LAPSED)))).toBe("wake_requested");
    expect(position(...once, lapsed({ askedAt: 9_000 })).requestWake(request(), at(LAPSED)).ok).toBe(true);
  });

  it("asks again for the lapse of a new binding, though the last request was for the same ask kept", () => {
    const events = [created(), bound(1), lapsed(), requested(), bound(2), lapsed({ generation: 2 })];

    expect(position(...events).requestWake(request(), at(LAPSED)).ok).toBe(true);
  });
});

describe("deciding a wake's answer", () => {
  const asked = (): Position => position(created(), bound(1), lapsed(), requested());

  it("records an acceptance asserted by the provider the method names, with the session and link it gave", () => {
    const link = sessionLink("https://provider.invalid/sessions/9");
    if (!link.ok) throw new Error("The link does not check");
    const given: WakeAnswer = { kind: "accepted", session: made(providerSessionId("session-9")), link: link.value };

    expect(asked().answerWake(answer(given), at(LAPSED + 1))).toEqual({
      ok: true,
      value: [
        {
          type: "WakeAccepted",
          v: 1,
          stream: { kind: "position", id: "position-1" },
          assertedBy: { kind: "provider", id: "routine-builders" },
          occurredAt: LAPSED + 1,
          commandId: "answer",
          payload: { request: "request-1", session: "session-9", link: "https://provider.invalid/sessions/9" },
        },
      ],
    });
  });

  it("records a refusal with the provider's code, and a method that did not apply as not applicable", () => {
    const rejected = asked().answerWake(
      answer({ kind: "rejected", code: made(providerCode("not_applicable")) }),
      at(LAPSED),
    );
    const notApplicable = asked().answerWake(answer({ kind: "not_applicable", judgedBy: "provider" }), at(LAPSED));

    // A provider's own code that reads as the other kind stays its code.
    expect(rejected.ok && rejected.value[0]?.payload).toEqual({
      request: "request-1",
      reason: { kind: "refused", code: "not_applicable" },
    });
    expect(notApplicable.ok && notApplicable.value[0]?.payload).toEqual({
      request: "request-1",
      reason: { kind: "not_applicable" },
    });
  });

  it("asserts a refusal as the provider's where it judged, and as the control plane's where the adapter did", () => {
    const byProvider = asked().answerWake(answer({ kind: "not_applicable", judgedBy: "provider" }), at(LAPSED));
    const byAdapter = asked().answerWake(answer({ kind: "not_applicable", judgedBy: "adapter" }), at(LAPSED));
    const refused = asked().answerWake(
      answer({ kind: "rejected", code: made(providerCode("quota_reached")) }),
      at(LAPSED),
    );

    expect(byProvider.ok && byProvider.value[0]?.assertedBy).toEqual({ kind: "provider", id: "routine-builders" });
    expect(byAdapter.ok && byAdapter.value[0]?.assertedBy).toEqual({ kind: "control_plane" });
    expect(refused.ok && refused.value[0]?.assertedBy).toEqual({ kind: "provider", id: "routine-builders" });
  });

  it("records an answer that arrives after the expiry, or after the binding ended", () => {
    expect(
      position(created(), bound(1), lapsed(), requested(), expired()).answerWake(
        answer({ kind: "accepted" }),
        at(LAPSED),
      ).ok,
    ).toBe(true);
    expect(
      position(created(), bound(1), lapsed(), requested(), bound(2)).answerWake(
        answer({ kind: "accepted" }),
        at(LAPSED),
      ).ok,
    ).toBe(true);
  });

  it("refuses a second answer, an answer to another request, and one for a position never asked", () => {
    expect(
      refusal(
        position(created(), bound(1), lapsed(), requested(), accepted()).answerWake(
          answer({ kind: "accepted" }),
          at(LAPSED),
        ),
      ),
    ).toBe("wake_answered");
    expect(refusal(asked().answerWake(answer({ kind: "accepted" }, made(wakeRequestId("other"))), at(LAPSED)))).toBe(
      "wake_request_unknown",
    );
    expect(refusal(position(created(), bound(1)).answerWake(answer({ kind: "accepted" }), at(LAPSED)))).toBe(
      "wake_request_unknown",
    );
    expect(refusal(position().answerWake(answer({ kind: "accepted" }), at(LAPSED)))).toBe("position_unknown");
  });
});

describe("deciding a wake's expiry", () => {
  const asked = (): Position => position(created(), bound(1), lapsed(), requested());

  it("records the wait at WAKE_ANSWER_WAIT, asserted by the control plane, and refuses a millisecond before", () => {
    expect(refusal(asked().expireWake(expire, at(LAPSED + WAKE_ANSWER_WAIT - 1)))).toBe("wake_answer_waiting");
    expect(asked().expireWake(expire, at(LAPSED + WAKE_ANSWER_WAIT))).toEqual({
      ok: true,
      value: [
        {
          type: "WakeExpired",
          v: 1,
          stream: { kind: "position", id: "position-1" },
          assertedBy: { kind: "control_plane" },
          occurredAt: LAPSED + WAKE_ANSWER_WAIT,
          commandId: "expire",
          payload: { request: "request-1", waited: WAKE_ANSWER_WAIT },
        },
      ],
    });
  });

  it("records the whole wait when the call comes late", () => {
    const decided = asked().expireWake(expire, at(LAPSED + WAKE_ANSWER_WAIT + 1));

    expect(decided.ok && decided.value[0]?.payload).toEqual({ request: "request-1", waited: WAKE_ANSWER_WAIT + 1 });
  });

  it("refuses as waiting a call timed before the request, as a clock set back gives", () => {
    expect(refusal(asked().expireWake(expire, at(LAPSED - 1)))).toBe("wake_answer_waiting");
  });

  it("refuses a request answered already, and one expired already", () => {
    expect(
      refusal(
        position(created(), bound(1), lapsed(), requested(), accepted()).expireWake(
          expire,
          at(LAPSED + WAKE_ANSWER_WAIT),
        ),
      ),
    ).toBe("wake_answered");
    expect(
      refusal(
        position(created(), bound(1), lapsed(), requested(), expired()).expireWake(
          expire,
          at(LAPSED + WAKE_ANSWER_WAIT),
        ),
      ),
    ).toBe("wake_expired");
  });
});

describe("what became of the wake for a lapse", () => {
  it("is nothing where none was asked for the lapse, the request where one was, and its answer once recorded", () => {
    expect(position(created(), bound(1), lapsed()).wakeOfLapse()).toBeUndefined();
    expect(position(created(), bound(1), lapsed(), requested()).wakeOfLapse()).toMatchObject({
      request: REQUEST,
      requestedAt: LAPSED,
    });
    expect(position(created(), bound(1), lapsed(), requested(), accepted()).wakeOfLapse()?.answer).toEqual({
      kind: "accepted",
      at: LAPSED,
    });
  });

  it("is nothing for a later lapse than the one the request was for", () => {
    expect(
      position(created(), bound(1), lapsed(), requested(), lapsed({ askedAt: 9_000 })).wakeOfLapse(),
    ).toBeUndefined();
  });
});

describe("folding the wake events", () => {
  it("throws on a request for a lapse the position does not hold", () => {
    const fold =
      (...events: readonly PositionEvent[]) =>
      () =>
        position(...events);

    expect(fold(created(), bound(1), lapsed({ askedAt: 5_000 }), requested({ askedAt: 6_000 }))).toThrow(
      "WakeRequested names a lapse the position does not hold",
    );
    expect(fold(created(), bound(1), lapsed(), requested({ generation: 2 }))).toThrow(
      "WakeRequested names a lapse the position does not hold",
    );
    expect(fold(created(), bound(1), requested())).toThrow("WakeRequested names a lapse the position does not hold");
  });

  it("throws on a request for a lapse that found its session present, and on one while the position drains", () => {
    const drained = event("PositionDrainApplied", { topologyVersion: 2, generation: 1 }, 2);

    expect(() => position(created(), bound(1), lapsed({ present: true }), requested())).toThrow(
      "WakeRequested follows a lapse that found its session present",
    );
    expect(() => position(created(), bound(1), lapsed(), drained, requested())).toThrow(
      "WakeRequested cannot follow a position that is draining",
    );
  });

  it("throws on an answer to another request, a second answer, and a second expiry", () => {
    const once = [created(), bound(1), lapsed(), requested()];
    const other = event("WakeAccepted", { request: "request-2" });

    expect(() => position(...once, other)).toThrow("WakeAccepted names a request the position did not last make");
    expect(() => position(...once, accepted(), accepted())).toThrow("WakeAccepted follows a request already answered");
    expect(() => position(...once, expired(), expired())).toThrow("WakeExpired follows a request already expired");
  });

  it("keeps the request through a drain's end that retires the position, so a late answer is still recorded", () => {
    const drained = event("PositionDrainApplied", { topologyVersion: 2, generation: 1 }, 2);
    const ended = [
      created(),
      bound(1),
      lapsed(),
      requested(),
      drained,
      event("PositionHandOverDeclared", { generation: 1 }),
      event("PositionRetired", { topologyVersion: 2 }),
    ];

    expect(position(...ended).state).toMatchObject({ status: "retired", wake: { request: REQUEST } });
    expect(position(...ended).answerWake(answer({ kind: "accepted" }), at(LAPSED)).ok).toBe(true);
  });
});

describe("what became of the wake for a later binding's lapse", () => {
  it("is nothing for the lapse of a new binding, though both lapses kept no ask", () => {
    expect(
      position(created(), bound(1), lapsed(), requested(), bound(2), lapsed({ generation: 2 })).wakeOfLapse(),
    ).toBeUndefined();
  });
});
