import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Delivery } from "../../src/delivery/delivery.ts";
import { deliveryId } from "../../src/delivery-id/delivery-id.ts";
import type { NewEvent, StoredEvent } from "../../src/event/event.ts";
import { parseEvent } from "../../src/model/model.ts";
import { instant } from "../../src/time/time.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import {
  BUILD,
  bound,
  created,
  deliveryCreated,
  LEAD,
  type MessageWorld,
  messageWorld,
  sendingAt,
  teamApplied,
  WORKER,
} from "../message/message-world.ts";
import { command, made } from "../topology/topology-world.ts";

// The stored ProcessingAcked of each released version. Version 1, which also
// recorded an outcome of the work, was written by that version and is only
// reopened now, read through its upcaster, which drops the outcome (#296).
// Version 2 is what the code writes: the worker's current session receives
// the message, acks receipt, then acks processing, so it records the
// session's generation alone and is asserted by the position.

const SENT_AT = 1_797_379_200_000;
const RECEIVED_AT = 1_797_379_260_000;
const ACKED_AT = 1_797_379_270_000;
const PROCESSED_AT = 1_797_379_900_000;

let world: MessageWorld;
beforeEach(() => {
  world = messageWorld();
});
afterEach(() => world.dispose());

async function writtenByThisVersion(): Promise<StoredEvent> {
  await world.given(
    teamApplied(),
    created(LEAD, "lead"),
    created(WORKER, "worker"),
    bound(LEAD, 1),
    bound(WORKER, 1),
    bound(WORKER, 2),
  );
  const sent = await world.send(
    {
      commandId: command("send"),
      topology: BUILD,
      sender: { kind: "position", position: LEAD, generation: 1 },
      to: { kind: "position", position: WORKER },
      kind: "direct",
      body: "Pick up the flaky test next.",
    },
    sendingAt(SENT_AT),
  );
  if (!sent.ok) throw new Error(`Expected a send, got ${sent.error.code}`);
  const caller = { kind: "position", position: WORKER, generation: 2 } as const;
  const received = await world.receive(
    { topology: BUILD, caller, after: 0, returns: "passed_over" },
    sendingAt(RECEIVED_AT, "receive"),
  );
  const [notice] = received.ok ? received.value.notices : [];
  if (notice === undefined) throw new Error("Expected the receive to return the message");
  const acked = await world.ackReceipt(
    { commandId: command("receipt"), delivery: notice.delivery, topology: BUILD, caller },
    sendingAt(ACKED_AT, "unused"),
  );
  if (!acked.ok) throw new Error(`Expected a receipt, got ${acked.error.code}`);
  const processed = await world.ackProcessing(
    { commandId: command("processing"), delivery: notice.delivery, topology: BUILD, caller },
    sendingAt(PROCESSED_AT, "unused"),
  );
  if (!processed.ok) throw new Error(`Expected a processing ack, got ${processed.error.code}`);
  const [event, ...rest] = (await world.log()).filter((each) => each.type === "ProcessingAcked");
  if (event === undefined || rest.length > 0) throw new Error("Expected one processing ack");
  return event;
}

/** The handover and the receipt the worker's second session's receive and ack recorded before the processing ack. */
function handedOverAndAcked(delivery: string): readonly NewEvent[] {
  return [
    {
      type: "DeliveryHandedOver",
      v: 1,
      stream: { kind: "delivery", id: delivery },
      assertedBy: { kind: "control_plane" },
      occurredAt: made(instant(RECEIVED_AT)),
      commandId: command("receive-1"),
      payload: { route: "receive", generation: 2 },
    },
    {
      type: "ReceiptAcked",
      v: 1,
      stream: { kind: "delivery", id: delivery },
      assertedBy: { kind: "position", id: WORKER },
      occurredAt: made(instant(ACKED_AT)),
      commandId: command("receipt"),
      payload: { generation: 2 },
    },
  ];
}

/** Reopens `fixture` after its delivery's creation, handover and receipt, and gives the delivery's state. */
async function reopened(fixture: StoredEvent) {
  const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;
  const creation = deliveryCreated(fixture.stream.id, { kind: "position", position: WORKER });
  await world.given(creation, ...handedOverAndAcked(fixture.stream.id));
  await world.record([event], recordedAt);
  const { state } = (await world.loadDelivery(made(deliveryId(fixture.stream.id)))).model;
  return { creation, state };
}

describe("the stored ProcessingAcked v1", () => {
  it("reopens: it appends after its delivery's creation, handover and receipt unchanged", async () => {
    const fixture = readEventFixture("ProcessingAcked", 1);

    await reopened(fixture);

    // In a fresh log it follows only its delivery's creation, handover and receipt; the scenario that wrote it ran longer.
    expect(fixture.sequence).toBeGreaterThan(4);
    expect(fixture.streamVersion).toBe(4);
    expect((await world.log()).at(-1)).toEqual({ ...fixture, sequence: 4 });
    expect(fixture.assertedBy).toEqual({ kind: "position", id: WORKER });
    expect(fixture.payload).toEqual({ outcome: "finished", generation: 2 });
  });

  it("loads as processing acked through its upcaster, which keeps the generation and drops the outcome", async () => {
    const fixture = readEventFixture("ProcessingAcked", 1);

    const { creation, state } = await reopened(fixture);

    expect(state).toEqual({ status: "processing_acked", ...creation.payload });
    expect(Object.hasOwn(state, "outcome")).toBe(false);
    const read = parseEvent(Delivery, fixture);
    expect(read).toMatchObject({ type: "ProcessingAcked", v: 2, payload: { generation: 2 } });
    expect(Object.hasOwn(read.payload, "outcome")).toBe(false);
  });
});

describe("a ProcessingAcked v1 from a person", () => {
  // No fixture records one, so the upcaster's branch for an ack with no
  // generation is read here from the v1 fixture made a person's.
  it("reads as version 2 with no generation key at all", () => {
    const fixture = readEventFixture("ProcessingAcked", 1);
    const person = { ...fixture, assertedBy: { kind: "person", id: "ada" }, payload: { outcome: "blocked" } } as const;

    const read = parseEvent(Delivery, person);

    expect(read).toMatchObject({ type: "ProcessingAcked", v: 2, payload: {} });
    expect(Object.hasOwn(read.payload, "generation")).toBe(false);
    expect(Object.hasOwn(read.payload, "outcome")).toBe(false);
  });
});

describe("the stored ProcessingAcked v2", () => {
  // While v2 is the version the code writes. When v3 arrives, this test moves
  // to the v3 fixture, and this one is only reopened.
  it("is what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();

    expect(eventFixture(written)).toEqual(written);
    expect(written.v).toBe(2);
    expect(written.payload).toEqual({ generation: 2 });
  });

  it("reopens: it appends after its delivery's creation, handover and receipt unchanged and loads into the state it records", async () => {
    const fixture = readEventFixture("ProcessingAcked", 2);

    const { creation, state } = await reopened(fixture);

    expect(fixture.sequence).toBeGreaterThan(4);
    expect((await world.log()).at(-1)).toEqual({ ...fixture, sequence: 4 });
    expect(state).toEqual({ status: "processing_acked", ...creation.payload });
    expect(fixture.assertedBy).toEqual({ kind: "position", id: WORKER });
  });
});
