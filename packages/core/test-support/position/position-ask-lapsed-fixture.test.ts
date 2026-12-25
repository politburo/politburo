import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { enrolmentCodeId } from "../../src/enrolment-code-id/enrolment-code-id.ts";
import type { StoredEvent } from "../../src/event/event.ts";
import { positionId } from "../../src/position-id/position-id.ts";
import { instant } from "../../src/time/time.ts";
import { topologyName } from "../../src/topology-document/topology-names.ts";
import { TELL_AFTER, UNREAD_GAP } from "../../src/unattended/unattended.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { at, command, made, type TopologyWorld, topologyWorld } from "../topology/topology-world.ts";

// The stored PositionAskLapsed v1, written by version 1 and reopened by every
// later one. The alarm's run will record it (#14, step 2, change 3); this test
// writes it as the Position model decides it, for the session of a position
// its topology's first apply created, whose listener last asked two hours
// before mail came and which was last heard from a minute before it, with two
// deliveries unread past the gap and the wait before telling, and stores it
// through the event store.

const APPLIED_AT = 1_797_379_200_000;
const BOUND_AT = APPLIED_AT + 60_000;
const ASKED_AT = BOUND_AT + 60_000;
const MAIL_AT = ASKED_AT + 2 * 3_600_000;
const HEARD_AT = MAIL_AT - 60_000;
const LAPSED_AT = MAIL_AT + UNREAD_GAP + 1 + TELL_AFTER;

let world: TopologyWorld;
beforeEach(() => {
  world = topologyWorld();
});
afterEach(() => world.dispose());

async function writtenByThisVersion(): Promise<StoredEvent> {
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
  const lapsed = (await world.loadPosition(position)).model.lapseAsk(
    {
      commandId: command("lapse"),
      position,
      heard: { position, generation: 1, at: made(instant(HEARD_AT)), askedAt: made(instant(ASKED_AT)) },
      unread: { kind: "waiting", count: 2, oldestAt: made(instant(MAIL_AT)) },
    },
    at(LAPSED_AT),
  );
  if (!lapsed.ok) throw new Error(`Expected the asks recorded lapsed, got ${lapsed.error.code}`);
  await world.record(lapsed.value, made(instant(LAPSED_AT)));
  const [event, ...rest] = (await world.log()).filter((each) => each.type === "PositionAskLapsed");
  if (event === undefined || rest.length > 0) throw new Error("Expected one PositionAskLapsed");
  return event;
}

describe("the stored PositionAskLapsed v1", () => {
  // While v1 is the version the code writes. When v2 arrives, this test moves
  // to the v2 fixture, and this one is only reopened.
  it("is what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();

    expect(eventFixture(written)).toEqual(written);
  });

  it("reopens after the creation and binding it follows: all three append to a fresh log unchanged, and load into the bound position holding the ask kept it recorded", async () => {
    const created = readEventFixture("PositionCreated", 1);
    const bound = readEventFixture("SessionBound", 3);
    const fixture = readEventFixture("PositionAskLapsed", 1);
    // Each fixture was written in a scenario of its own, so the three name one position only once given its id.
    const stream = fixture.stream;
    for (const each of [created, bound, fixture]) {
      const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = each;
      await world.record([{ ...event, stream }], recordedAt);
    }

    expect(await world.log()).toEqual([
      { ...created, stream, sequence: 1 },
      { ...bound, stream, sequence: 2 },
      { ...fixture, sequence: 3 },
    ]);
    expect(fixture.payload).toEqual({
      generation: 1,
      askedAt: ASKED_AT,
      present: false,
      unread: 2,
      unreadSince: MAIL_AT,
      unattendedSince: MAIL_AT + 960_001,
      gap: 960_000,
      tellAfter: 900_000,
    });
    expect(fixture.assertedBy).toEqual({ kind: "control_plane" });
    const { state } = (await world.loadPosition(made(positionId(stream.id)))).model;
    expect(state).toMatchObject({ status: "bound", session: { generation: 1, askLapsed: { askedAt: ASKED_AT } } });
  });
});
