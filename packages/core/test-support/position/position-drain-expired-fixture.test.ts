import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { enrolmentCodeId } from "../../src/enrolment-code-id/enrolment-code-id.ts";
import type { StoredEvent } from "../../src/event/event.ts";
import { positionId } from "../../src/position-id/position-id.ts";
import { duration, instant } from "../../src/time/time.ts";
import { topologyName } from "../../src/topology-document/topology-names.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { at, command, made, type TopologyWorld, topologyWorld } from "../topology/topology-world.ts";

// The stored PositionDrainExpired v1, written by version 1 and reopened by
// every later one. `expireDrain` writes it, run by the alarm at a drain's
// mark and by the caller rule for a session past its limit (#297, change 3);
// this test writes it as the Position model decides it,
// for the session of a position its topology's first apply created, drained
// by version 2 for at most an hour, past which the drain expires, and stores it
// with the retirement that follows it through the event store.

const APPLIED_AT = 1_797_379_200_000;
const HOUR = 3_600_000;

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
    at(APPLIED_AT + 60_000),
  );
  if (!bound.ok) throw new Error(`Expected a session bound, got ${bound.error.code}`);
  await world.record(bound.value, made(instant(APPLIED_AT + 60_000)));
  const decided = (await world.loadPosition(position)).model.drain(
    { commandId: command("reapply"), position, topologyVersion: 2, limit: made(duration(HOUR)) },
    at(APPLIED_AT + 120_000),
  );
  if (!decided.ok) throw new Error(`Expected the position drained, got ${decided.error.code}`);
  await world.record(decided.value, made(instant(APPLIED_AT + 120_000)));
  const expiredAt = APPLIED_AT + 120_000 + HOUR + 1;
  const expired = (await world.loadPosition(position)).model.expireDrain(
    { commandId: command("expire"), position },
    at(expiredAt),
  );
  if (!expired.ok) throw new Error(`Expected the drain expired, got ${expired.error.code}`);
  await world.record(expired.value, made(instant(expiredAt)));
  const [event, ...rest] = (await world.log()).filter((each) => each.type === "PositionDrainExpired");
  if (event === undefined || rest.length > 0) throw new Error("Expected one expiry");
  return event;
}

describe("the stored PositionDrainExpired v1", () => {
  // While v1 is the version the code writes. When v2 arrives, this test moves
  // to the v2 fixture, and this one is only reopened.
  it("is what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();

    expect(eventFixture(written)).toEqual(written);
  });

  it("reopens after the creation, binding and limited drain it follows: all four append to a fresh log unchanged, and load into the draining position", async () => {
    const created = readEventFixture("PositionCreated", 1);
    const bound = readEventFixture("SessionBound", 3);
    const drain = readEventFixture("PositionDrainApplied", 2);
    const fixture = readEventFixture("PositionDrainExpired", 1);
    // Each fixture was written in a scenario of its own, so the four name one position only once given its id.
    const stream = fixture.stream;
    for (const each of [created, bound, drain, fixture]) {
      const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = each;
      await world.record([{ ...event, stream }], recordedAt);
    }

    expect(await world.log()).toEqual([
      { ...created, stream, sequence: 1 },
      { ...bound, stream, sequence: 2 },
      { ...drain, stream, sequence: 3 },
      { ...fixture, sequence: 4 },
    ]);
    expect(fixture.payload).toEqual({ generation: 1 });
    expect(fixture.assertedBy).toEqual({ kind: "control_plane" });
    const { state } = (await world.loadPosition(made(positionId(stream.id)))).model;
    // The expiry only marks the drain expired: the retirement that follows it in its command ends it.
    expect(state).toMatchObject({ status: "draining", drainAppliedIn: 2, drainExpired: true });
  });
});
