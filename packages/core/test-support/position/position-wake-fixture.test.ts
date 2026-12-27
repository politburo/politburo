import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { enrolmentCodeId } from "../../src/enrolment-code-id/enrolment-code-id.ts";
import type { StoredEvent } from "../../src/event/event.ts";
import { type PositionId, positionId } from "../../src/position-id/position-id.ts";
import {
  providerCode,
  providerSessionId,
  WAKE_ANSWER_WAIT,
  type WakeAnswer,
  wakeMethod,
  wakeRequestId,
} from "../../src/providers/providers.ts";
import { sessionLink } from "../../src/session-link/session-link.ts";
import { instant } from "../../src/time/time.ts";
import { topologyName } from "../../src/topology-document/topology-names.ts";
import { TELL_AFTER, UNREAD_GAP } from "../../src/unattended/unattended.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { at, command, made, type TopologyWorld, topologyWorld } from "../topology/topology-world.ts";

// The stored WakeRequested, WakeAccepted, WakeRejected and WakeExpired v1,
// written by version 1 and reopened by every later one (#14, step 3, the
// owners' approval on #14 at 09:03 UTC, 27 Dec 2026). Each is written as the
// Position model decides it, for the session of a position its topology's
// first apply created, whose asks lapsed with no session present, and stored
// through the event store: the request, then an answer that took it, one that
// refused it, or none, so it expired. WakeRejected v1 was written again by the
// code when its reason took a kind (the lead's ruling on PR #461), since no
// deployment had written the version.

const APPLIED_AT = 1_797_379_200_000;
const BOUND_AT = APPLIED_AT + 60_000;
const ASKED_AT = BOUND_AT + 60_000;
const MAIL_AT = ASKED_AT + 2 * 3_600_000;
const LAPSED_AT = MAIL_AT + UNREAD_GAP + 1 + TELL_AFTER;
const REQUESTED_AT = LAPSED_AT + 1_000;
const ANSWERED_AT = REQUESTED_AT + 5_000;
const EXPIRED_AT = REQUESTED_AT + WAKE_ANSWER_WAIT;

const REQUEST = made(wakeRequestId("request-1"));
const METHOD = made(wakeMethod("routine-builders"));

let world: TopologyWorld;
beforeEach(() => {
  world = topologyWorld();
});
afterEach(() => world.dispose());

// The position, created, bound and lapsed with no session present, and asked to be woken.
async function requested(): Promise<PositionId> {
  const applied = await world.when(
    {
      commandId: command("apply"),
      topology: made(topologyName("build")),
      baseVersion: 0,
      document: { topology: "build", teams: { payments: { worker: { role: "worker" } } } },
      appliedBy: { kind: "person", id: "ada" },
    },
    at(APPLIED_AT),
  );
  const [creation] = (applied.ok ? applied.value : []).filter((event) => event.type === "PositionCreated");
  if (creation === undefined) throw new Error("Expected the apply to create a position");
  const position = made(positionId(creation.stream.id));
  const bound = (await world.loadPosition(position)).model.bind(
    {
      commandId: command("report"),
      position,
      boundBy: { kind: "enrolment_code", id: made(enrolmentCodeId("code-1")) },
    },
    at(BOUND_AT),
  );
  if (!bound.ok) throw new Error(`Expected a session bound, got ${bound.error.code}`);
  await world.record(bound.value, made(instant(BOUND_AT)));
  // Last heard from at its last ask, long before the lapse: no session present.
  const heard = { position, generation: 1, at: made(instant(ASKED_AT)), askedAt: made(instant(ASKED_AT)) };
  const lapsed = (await world.loadPosition(position)).model.lapseAsk(
    {
      commandId: command("lapse"),
      position,
      heard,
      unread: { kind: "waiting", count: 2, oldestAt: made(instant(MAIL_AT)) },
    },
    at(LAPSED_AT),
  );
  if (!lapsed.ok) throw new Error(`Expected the asks recorded lapsed, got ${lapsed.error.code}`);
  await world.record(lapsed.value, made(instant(LAPSED_AT)));
  const request = (await world.loadPosition(position)).model.requestWake(
    { commandId: command("wake"), position, request: REQUEST, method: METHOD, heard },
    at(REQUESTED_AT),
  );
  if (!request.ok) throw new Error(`Expected a wake requested, got ${request.error.code}`);
  await world.record(request.value, made(instant(REQUESTED_AT)));
  return position;
}

async function answered(position: PositionId, answer: WakeAnswer): Promise<void> {
  const decided = (await world.loadPosition(position)).model.answerWake(
    { commandId: command("answer"), position, request: REQUEST, answer },
    at(ANSWERED_AT),
  );
  if (!decided.ok) throw new Error(`Expected the answer recorded, got ${decided.error.code}`);
  await world.record(decided.value, made(instant(ANSWERED_AT)));
}

async function only(type: string): Promise<StoredEvent> {
  const [event, ...rest] = (await world.log()).filter((each) => each.type === type);
  if (event === undefined || rest.length > 0) throw new Error(`Expected one ${type}`);
  return event;
}

// An event without the place in its log, its version in the stream and its sequence.
function unplaced(event: StoredEvent): Omit<StoredEvent, "streamVersion" | "sequence"> {
  const { streamVersion: _version, sequence: _sequence, ...rest } = event;
  return rest;
}

// The fixtures before `last`, each written in a scenario of its own, appended to a fresh log as one position's.
async function reopened(last: StoredEvent): Promise<PositionId> {
  const stream = last.stream;
  const before = [
    readEventFixture("PositionCreated", 1),
    readEventFixture("SessionBound", 3),
    readEventFixture("PositionAskLapsed", 1),
    ...(last.type === "WakeRequested" ? [] : [readEventFixture("WakeRequested", 1)]),
  ];
  for (const each of [...before, last]) {
    const { recordedAt, ...event } = unplaced(each);
    await world.record([{ ...event, stream }], recordedAt);
  }
  // Field for field, but where the log places each: its stream, version and sequence are this log's.
  expect((await world.log()).map(unplaced)).toEqual([...before, last].map((each) => ({ ...unplaced(each), stream })));
  return made(positionId(stream.id));
}

// While v1 is the version the code writes. When v2 arrives, these tests move
// to the v2 fixtures, and these are only reopened.
describe("the stored WakeRequested v1", () => {
  it("is what the code writes now, field for field", async () => {
    await requested();
    const written = await only("WakeRequested");

    expect(eventFixture(written)).toEqual(written);
  });

  it("reopens after the lapse it follows, and loads into a position holding the request", async () => {
    const fixture = readEventFixture("WakeRequested", 1);
    const position = await reopened(fixture);

    expect(fixture.payload).toEqual({ request: "request-1", generation: 1, askedAt: ASKED_AT, method: METHOD });
    expect(fixture.assertedBy).toEqual({ kind: "control_plane" });
    expect((await world.loadPosition(position)).model.state).toMatchObject({
      status: "bound",
      wake: { request: "request-1", requestedAt: REQUESTED_AT },
    });
  });
});

describe("the stored WakeAccepted v1", () => {
  it("is what the code writes now, field for field", async () => {
    const position = await requested();
    await answered(position, {
      kind: "accepted",
      session: made(providerSessionId("provider-session-9")),
      link: made(sessionLink("https://provider.invalid/sessions/9")),
    });
    const written = await only("WakeAccepted");

    expect(eventFixture(written)).toEqual(written);
  });

  it("reopens after the request it answers, asserted by the provider's method", async () => {
    const fixture = readEventFixture("WakeAccepted", 1);
    const position = await reopened(fixture);

    expect(fixture.payload).toEqual({
      request: "request-1",
      session: "provider-session-9",
      link: "https://provider.invalid/sessions/9",
    });
    expect(fixture.assertedBy).toEqual({ kind: "provider", id: METHOD });
    expect((await world.loadPosition(position)).model.state).toMatchObject({
      wake: { answer: { kind: "accepted", at: ANSWERED_AT, session: "provider-session-9" } },
    });
  });
});

describe("the stored WakeRejected v1", () => {
  it("is what the code writes now, field for field", async () => {
    const position = await requested();
    await answered(position, { kind: "rejected", code: made(providerCode("quota_reached")) });
    const written = await only("WakeRejected");

    expect(eventFixture(written)).toEqual(written);
  });

  it("reopens after the request it refuses, with the provider's code", async () => {
    const fixture = readEventFixture("WakeRejected", 1);
    const position = await reopened(fixture);

    expect(fixture.payload).toEqual({ request: "request-1", reason: { kind: "refused", code: "quota_reached" } });
    expect(fixture.assertedBy).toEqual({ kind: "provider", id: METHOD });
    expect((await world.loadPosition(position)).model.state).toMatchObject({
      wake: { answer: { kind: "rejected", at: ANSWERED_AT, reason: { kind: "refused", code: "quota_reached" } } },
    });
  });
});

describe("the stored WakeExpired v1", () => {
  it("is what the code writes now, field for field", async () => {
    const position = await requested();
    const decided = (await world.loadPosition(position)).model.expireWake(
      { commandId: command("expire"), position, request: REQUEST },
      at(EXPIRED_AT),
    );
    if (!decided.ok) throw new Error(`Expected the request expired, got ${decided.error.code}`);
    await world.record(decided.value, made(instant(EXPIRED_AT)));
    const written = await only("WakeExpired");

    expect(eventFixture(written)).toEqual(written);
  });

  it("reopens after the request it ends, with how long the request waited", async () => {
    const fixture = readEventFixture("WakeExpired", 1);
    const position = await reopened(fixture);

    expect(fixture.payload).toEqual({ request: "request-1", waited: WAKE_ANSWER_WAIT });
    expect(fixture.assertedBy).toEqual({ kind: "control_plane" });
    expect((await world.loadPosition(position)).model.state).toMatchObject({
      wake: { request: "request-1", expiredAt: EXPIRED_AT },
    });
  });
});
