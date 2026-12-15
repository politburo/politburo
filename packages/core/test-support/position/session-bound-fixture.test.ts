import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StoredEvent } from "../../src/event/event.ts";
import { positionId } from "../../src/position-id/position-id.ts";
import { duration, instant } from "../../src/time/time.ts";
import {
  type EnrolmentCodeWorld,
  enrolmentCodeWorld,
  issuingAt,
  positionCreated,
} from "../enrolment-code/enrolment-code-world.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { command, made } from "../topology/topology-world.ts";

// The stored SessionBound v1, written by version 1 and reopened by every later
// one. It is written as the code writes it: by the policy that follows a
// code's redemption at report-in, binding the position's first session.

const ISSUED_AT = 1_797_379_200_000;

let world: EnrolmentCodeWorld;
beforeEach(() => {
  world = enrolmentCodeWorld();
});
afterEach(() => world.dispose());

async function writtenByThisVersion(): Promise<StoredEvent> {
  await world.given(positionCreated("position-1"));
  const issued = await world.issue(
    {
      commandId: command("issue"),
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

describe("the stored SessionBound v1", () => {
  // While v1 is the version the code writes. When v2 arrives, this test moves
  // to the v2 fixture, and this one is only reopened.
  it("is what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();

    expect(eventFixture(written)).toEqual(written);
  });

  it("reopens after the creation it follows: both append to a fresh log unchanged and load as bound", async () => {
    const created = readEventFixture("PositionCreated", 1);
    const fixture = readEventFixture("SessionBound", 1);
    for (const each of [created, fixture]) {
      const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = each;
      await world.record([event], recordedAt);
    }

    // Written after its position's creation, its code's issue and redemption
    // it was the fourth; after the creation alone it is the second.
    expect(await world.log()).toEqual([
      { ...created, sequence: 1 },
      { ...fixture, sequence: 2 },
    ]);
    const { state } = (await world.loadPosition(made(positionId(fixture.stream.id)))).model;
    expect(state).toEqual({ status: "bound", ...created.payload, session: fixture.payload });
    expect(fixture.payload).toEqual({ generation: 1, enrolmentCode: "code-1" });
  });
});
