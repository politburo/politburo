import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { enrolmentCodeId } from "../../src/enrolment-code-id/enrolment-code-id.ts";
import type { StoredEvent } from "../../src/event/event.ts";
import { positionId } from "../../src/position-id/position-id.ts";
import { instant } from "../../src/time/time.ts";
import { topologyName } from "../../src/topology-document/topology-names.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { at, command, made, type TopologyWorld, topologyWorld } from "../topology/topology-world.ts";

// The stored PositionHandOverDeclared v1, written by version 1 and reopened
// by every later one. No operation writes it yet: the hand-over route comes in
// the next pull request of #258. This test writes it as the Position model
// decides it, for the session of a position its topology's first apply
// created, drained by version 2, declaring its hand-over, and stores it with
// the retirement that follows it through the event store.

const APPLIED_AT = 1_797_379_200_000;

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
    { commandId: command("reapply"), position, topologyVersion: 2 },
    at(APPLIED_AT + 120_000),
  );
  if (!decided.ok) throw new Error(`Expected the position drained, got ${decided.error.code}`);
  await world.record(decided.value, made(instant(APPLIED_AT + 120_000)));
  const declared = (await world.loadPosition(position)).model.declareHandOver(
    { commandId: command("hand-over"), position, generation: 1 },
    at(APPLIED_AT + 180_000),
  );
  if (!declared.ok) throw new Error(`Expected the hand-over declared, got ${declared.error.code}`);
  await world.record(declared.value, made(instant(APPLIED_AT + 180_000)));
  const [event, ...rest] = (await world.log()).filter((each) => each.type === "PositionHandOverDeclared");
  if (event === undefined || rest.length > 0) throw new Error("Expected one declaration");
  return event;
}

describe("the stored PositionHandOverDeclared v1", () => {
  // While v1 is the version the code writes. When v2 arrives, this test moves
  // to the v2 fixture, and this one is only reopened.
  it("is what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();

    expect(eventFixture(written)).toEqual(written);
  });

  it("reopens after the creation, binding and drain it follows: all four append to a fresh log unchanged, and load into the draining position", async () => {
    const created = readEventFixture("PositionCreated", 1);
    const bound = readEventFixture("SessionBound", 3);
    const drain = readEventFixture("PositionDrainApplied", 1);
    const fixture = readEventFixture("PositionHandOverDeclared", 1);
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
    expect(fixture.assertedBy).toEqual({ kind: "position", id: stream.id });
    const { state } = (await world.loadPosition(made(positionId(stream.id)))).model;
    // The declaration only marks the drain declared: the retirement that follows it in its command ends it.
    expect(state).toEqual({
      status: "draining",
      ...created.payload,
      origin: { kind: "apply" },
      session: { ...bound.payload, bindingPlace: { sequence: 2 }, boundAt: bound.occurredAt },
      drainAppliedIn: 2,
      handOverDeclared: true,
    });
  });
});
