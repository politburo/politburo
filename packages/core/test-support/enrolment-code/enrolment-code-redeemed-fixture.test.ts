import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { enrolmentCodeId } from "../../src/enrolment-code-id/enrolment-code-id.ts";
import type { StoredEvent } from "../../src/event/event.ts";
import { positionId } from "../../src/position-id/position-id.ts";
import { duration, instant } from "../../src/time/time.ts";
import { topologyName } from "../../src/topology-document/topology-names.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { command, firstOwnerBound, made } from "../topology/topology-world.ts";
import {
  type EnrolmentCodeWorld,
  enrolmentCodeWorld,
  issuingAt,
  positionCreated,
  topologyApplied,
} from "./enrolment-code-world.ts";

// The stored EnrolmentCodeRedeemed v1, written by version 1 and reopened by
// every later one. It is written as the code writes it: by ReportIn, with a
// code issued for a position an earlier apply created, ten minutes into the
// code's half hour.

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
  const redeemed = (await world.log()).filter((event) => event.type === "EnrolmentCodeRedeemed");
  const [event, ...rest] = redeemed;
  if (event === undefined || rest.length > 0) throw new Error("Expected the report-in to redeem one code");
  return event;
}

describe("the stored EnrolmentCodeRedeemed v1", () => {
  // While v1 is the version the code writes. When v2 arrives, this test moves
  // to the v2 fixture, and this one is only reopened.
  it("is what the code writes now, field for field but for its place in the log", async () => {
    const written = await writtenByThisVersion();

    // A report-in now reads its position's applied topology, and issuing the
    // code needs an owner of it, so the scenario that writes the event begins
    // with two more events than when the fixture was written. Its sequence is
    // the scenario's, not the code's: two more, and every other field exact.
    const fixture = eventFixture(written);
    expect(written.sequence).toBe(fixture.sequence + 2);
    expect({ ...fixture, sequence: written.sequence }).toEqual(written);
  });

  it("reopens after the issue it follows: both append to a fresh log unchanged and load as redeemed", async () => {
    const issued = readEventFixture("EnrolmentCodeIssued", 1);
    const fixture = readEventFixture("EnrolmentCodeRedeemed", 1);
    for (const each of [issued, fixture]) {
      const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = each;
      await world.record([event], recordedAt);
    }

    // Written after its position's and its issue's events it was the third;
    // after its issue alone it is the second.
    expect(await world.log()).toEqual([
      { ...issued, sequence: 1 },
      { ...fixture, sequence: 2 },
    ]);
    const { state } = (await world.load(made(enrolmentCodeId(fixture.stream.id)))).model;
    expect(state).toEqual({ status: "redeemed", ...issued.payload });
    expect(fixture.payload).toEqual({ position: "position-1" });
  });
});
