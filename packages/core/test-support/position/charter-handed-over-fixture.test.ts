import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { enrolmentCodeId } from "../../src/enrolment-code-id/enrolment-code-id.ts";
import type { StoredEvent } from "../../src/event/event.ts";
import { positionId } from "../../src/position-id/position-id.ts";
import { instant } from "../../src/time/time.ts";
import { topologyName } from "../../src/topology-document/topology-names.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { at, command, made, type TopologyWorld, topologyWorld } from "../topology/topology-world.ts";

// The stored CharterHandedOver v1, written by version 1 and reopened by every
// later one. No operation writes it yet: the charter route comes in the next
// part of #204. This test writes it as the Position model decides it, for a
// session bound to a position its topology's first apply created, after a
// re-apply has carried the position to version 2, so the handover's version
// is later than the binding's, and stores it through the event store.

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
  const reapplied = (await world.loadPosition(position)).model.applyVersion(
    { commandId: command("reapply"), position, topologyVersion: 2 },
    at(APPLIED_AT + 90_000),
  );
  if (!reapplied.ok) throw new Error(`Expected the position carried to version 2, got ${reapplied.error.code}`);
  await world.record(reapplied.value, made(instant(APPLIED_AT + 90_000)));
  const decided = (await world.loadPosition(position)).model.handOverCharter(
    { commandId: command("charter"), position, generation: 1 },
    at(APPLIED_AT + 120_000),
  );
  if (!decided.ok) throw new Error(`Expected a charter handed over, got ${decided.error.code}`);
  await world.record(decided.value, made(instant(APPLIED_AT + 120_000)));
  const [event, ...rest] = (await world.log()).filter((each) => each.type === "CharterHandedOver");
  if (event === undefined || rest.length > 0) throw new Error("Expected one charter handed over");
  return event;
}

describe("the stored CharterHandedOver v1", () => {
  // While v1 is the version the code writes. When v2 arrives, this test moves
  // to the v2 fixture, and this one is only reopened.
  it("is what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();

    expect(eventFixture(written)).toEqual(written);
  });

  it("reopens after the creation, binding and re-apply it follows: all four append to a fresh log unchanged, and load into the version it records", async () => {
    const created = readEventFixture("PositionCreated", 1);
    const bound = readEventFixture("SessionBound", 3);
    const reapplied = readEventFixture("PositionVersionApplied", 1);
    const fixture = readEventFixture("CharterHandedOver", 1);
    // Each fixture was written in a scenario of its own, so the four name one position only once given its id.
    const stream = fixture.stream;
    for (const each of [created, bound, reapplied, fixture]) {
      const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = each;
      await world.record([{ ...event, stream }], recordedAt);
    }

    // Written after its apply's topology event, its position's creation, its first owner's binding, the
    // session's binding and the re-apply, it was the sixth; after the three position events alone it is the
    // fourth. The re-apply's own fixture was written with no binding before it, so it moves up a stream version.
    expect(await world.log()).toEqual([
      { ...created, stream, sequence: 1 },
      { ...bound, stream, sequence: 2 },
      { ...reapplied, stream, streamVersion: 3, sequence: 3 },
      { ...fixture, sequence: 4 },
    ]);
    // The version handed over is the position's, later than the binding's, so a load that read the binding's
    // would give 1.
    expect(bound.payload).toMatchObject({ generation: 1, charterVersion: 1 });
    expect(fixture.payload).toEqual({ generation: 1, charterVersion: 2 });
    const { model } = await world.loadPosition(made(positionId(stream.id)));
    expect(model.lastCharterVersion()).toBe(2);
    expect(model.state.status === "bound" && model.state.session.charterHandedOver).toBe(2);
  });
});
