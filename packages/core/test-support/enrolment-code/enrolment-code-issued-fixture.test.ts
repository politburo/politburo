import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { enrolmentCodeId } from "../../src/enrolment-code-id/enrolment-code-id.ts";
import type { StoredEvent } from "../../src/event/event.ts";
import { positionId } from "../../src/position-id/position-id.ts";
import { duration } from "../../src/time/time.ts";
import { topologyName } from "../../src/topology-document/topology-names.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { command, firstOwnerBound, made } from "../topology/topology-world.ts";
import { type EnrolmentCodeWorld, enrolmentCodeWorld, issuingAt, positionCreated } from "./enrolment-code-world.ts";

// The stored EnrolmentCodeIssued v1, written by version 1 and reopened by
// every later one. It is written as the code writes it: by IssueEnrolmentCode,
// by the owner the topology's first apply bound, for a position that apply
// created, with a lifetime given.

let world: EnrolmentCodeWorld;
beforeEach(() => {
  world = enrolmentCodeWorld();
});
afterEach(() => world.dispose());

async function writtenByThisVersion(): Promise<StoredEvent> {
  await world.given(positionCreated("position-1"), firstOwnerBound("ada"));
  const result = await world.issue(
    {
      commandId: command("issue"),
      topology: made(topologyName("build")),
      position: made(positionId("position-1")),
      lifetime: made(duration(30 * 60_000)),
      issuedBy: { kind: "person", id: "ada" },
    },
    issuingAt(1_797_379_200_000),
  );
  if (!result.ok) throw new Error(`Expected a code, got ${result.error.code}`);
  const issued = (await world.log()).filter((event) => event.type === "EnrolmentCodeIssued");
  const [event, ...rest] = issued;
  if (event === undefined || rest.length > 0) throw new Error("Expected the command to issue one code");
  return event;
}

describe("the stored EnrolmentCodeIssued v1", () => {
  // While v1 is the version the code writes. When v2 arrives, this test moves
  // to the v2 fixture, and this one is only reopened.
  it("is what the code writes now, field for field but for its place in the log", async () => {
    const written = await writtenByThisVersion();

    // Issuing now needs an owner of the position's topology, so the scenario
    // that writes the event begins with the owner's binding, one more event
    // than when the fixture was written. Its sequence is the scenario's, not
    // the code's: one more, and every other field exact.
    const fixture = eventFixture(written);
    expect(written.sequence).toBe(fixture.sequence + 1);
    expect({ ...fixture, sequence: written.sequence }).toEqual(written);
  });

  it("reopens: it appends to a fresh log unchanged and loads into the state it records", async () => {
    const fixture = readEventFixture("EnrolmentCodeIssued", 1);
    const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;

    await world.record([event], recordedAt);

    // Alone in a fresh log it is the first event; written after its position's, it was the second.
    expect(await world.log()).toEqual([{ ...fixture, sequence: 1 }]);
    const { state } = (await world.load(made(enrolmentCodeId(fixture.stream.id)))).model;
    expect(state).toEqual({ status: "issued", ...fixture.payload });
    expect(state).toEqual({
      status: "issued",
      position: "position-1",
      expiresAt: 1_797_379_200_000 + 30 * 60_000,
      issuedBy: { kind: "person", id: "ada" },
    });
  });
});
