import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StoredEvent } from "../../src/event/event.ts";
import { positionId } from "../../src/position-id/position-id.ts";
import { duration, instant } from "../../src/time/time.ts";
import { topologyName } from "../../src/topology-document/topology-names.ts";
import {
  type EnrolmentCodeWorld,
  enrolmentCodeWorld,
  issuingAt,
  positionCreated,
  topologyApplied,
} from "../enrolment-code/enrolment-code-world.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { command, firstOwnerBound, made } from "../topology/topology-world.ts";

// The stored SessionBound of each released version. Version 1 was written by
// version 1 and is only reopened now, read through its upcaster. Version 2 is
// what the code writes: by the policy that follows a code's redemption at
// report-in, binding the first session of a position its topology's first
// apply created.

const ISSUED_AT = 1_797_379_200_000;

let world: EnrolmentCodeWorld;
beforeEach(() => {
  world = enrolmentCodeWorld();
});
afterEach(() => world.dispose());

async function writtenByThisVersion(): Promise<StoredEvent> {
  await world.given(topologyApplied(), positionCreated("position-1"), firstOwnerBound("ada"));
  const issued = await world.issue(
    {
      commandId: command("issue"),
      topology: made(topologyName("build")),
      position: made(positionId("position-1")),
      lifetime: made(duration(30 * 60_000)),
      issuedBy: { kind: "person", id: "ada" },
    },
    issuingAt(ISSUED_AT),
  );
  if (!issued.ok) throw new Error(`Expected a code, got ${issued.error.code}`);
  const result = await world.reportIn(
    { commandId: command("report"), code: issued.value.text.reveal() },
    { now: made(instant(ISSUED_AT + 10 * 60_000)), newId: () => "unused" },
  );
  if (!result.ok) throw new Error(`Expected a report-in, got ${result.error.code}`);
  const bound = (await world.log()).filter((event) => event.type === "SessionBound");
  const [event, ...rest] = bound;
  if (event === undefined || rest.length > 0) throw new Error("Expected the report-in to bind one session");
  return event;
}

/** Appends stored fixtures to the world's fresh log, each recorded when the fixture says, and gives the log. */
async function reopen(...fixtures: readonly StoredEvent[]): Promise<readonly StoredEvent[]> {
  for (const each of fixtures) {
    const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = each;
    await world.record([event], recordedAt);
  }
  return world.log();
}

describe("the stored SessionBound v1", () => {
  it("reopens after the creation it follows: both append to a fresh log unchanged", async () => {
    const created = readEventFixture("PositionCreated", 1);
    const fixture = readEventFixture("SessionBound", 1);

    // Written after its position's creation, its code's issue and redemption
    // it was the fourth; after the creation alone it is the second.
    expect(await reopen(created, fixture)).toEqual([
      { ...created, sequence: 1 },
      { ...fixture, sequence: 2 },
    ]);
    expect(fixture.payload).toEqual({ generation: 1, enrolmentCode: "code-1" });
  });

  it("loads as bound through its upcaster, with no charter version, since that binding was given no charter", async () => {
    const created = readEventFixture("PositionCreated", 1);
    const fixture = readEventFixture("SessionBound", 1);
    await reopen(created, fixture);

    const { state } = (await world.loadPosition(made(positionId(fixture.stream.id)))).model;

    expect(state).toEqual({ status: "bound", ...created.payload, session: { generation: 1, enrolmentCode: "code-1" } });
    expect(state.status === "bound" && Object.hasOwn(state.session, "charterVersion")).toBe(false);
  });
});

describe("the stored SessionBound v2", () => {
  // While v2 is the version the code writes. When v3 arrives, this test moves
  // to the v3 fixture, and this one is only reopened.
  it("is what the code writes now, field for field but for its place in the log", async () => {
    const written = await writtenByThisVersion();

    // Issuing the code now needs an owner of the position's topology, so the
    // scenario that writes the event begins with the owner's binding, one
    // more event than when the fixture was written. Its sequence is the
    // scenario's, not the code's: one more, and every other field exact.
    const fixture = eventFixture(written);
    expect(written.sequence).toBe(fixture.sequence + 1);
    expect({ ...fixture, sequence: written.sequence }).toEqual(written);
  });

  it("reopens after the creation it follows: both append to a fresh log unchanged and load as bound", async () => {
    const created = readEventFixture("PositionCreated", 1);
    const fixture = readEventFixture("SessionBound", 2);

    // Written after its topology's apply, its position's creation, its code's
    // issue and redemption it was the fifth; after the creation alone it is
    // the second.
    expect(await reopen(created, fixture)).toEqual([
      { ...created, sequence: 1 },
      { ...fixture, sequence: 2 },
    ]);
    const { state } = (await world.loadPosition(made(positionId(fixture.stream.id)))).model;
    expect(state).toEqual({ status: "bound", ...created.payload, session: fixture.payload });
    expect(fixture.payload).toEqual({ generation: 1, enrolmentCode: "code-1", charterVersion: 1 });
  });
});
