import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deliveryId } from "../../src/delivery-id/delivery-id.ts";
import type { NewEvent, StoredEvent } from "../../src/event/event.ts";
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

// The stored ProcessingAcked v1, written by version 1 and reopened by every
// later one. It is written as the code writes it: the worker's current
// session receives the message, acks receipt, then acks processing as
// finished, so it records the outcome and the session's generation and is
// asserted by the position.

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
  const received = await world.receive({ topology: BUILD, caller, after: 0 }, sendingAt(RECEIVED_AT, "receive"));
  const [notice] = received.ok ? received.value.notices : [];
  if (notice === undefined) throw new Error("Expected the receive to return the message");
  const acked = await world.ackReceipt(
    { commandId: command("receipt"), delivery: notice.delivery, topology: BUILD, caller },
    sendingAt(ACKED_AT, "unused"),
  );
  if (!acked.ok) throw new Error(`Expected a receipt, got ${acked.error.code}`);
  const processed = await world.ackProcessing(
    { commandId: command("processing"), delivery: notice.delivery, topology: BUILD, caller, outcome: "finished" },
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

describe("the stored ProcessingAcked v1", () => {
  // While v1 is the version the code writes. When v2 arrives, this test moves
  // to the v2 fixture, and this one is only reopened.
  it("is what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();

    expect(eventFixture(written)).toEqual(written);
  });

  it("reopens: it appends after its delivery's creation, handover and receipt unchanged and loads into the state it records", async () => {
    const fixture = readEventFixture("ProcessingAcked", 1);
    const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;
    const creation = deliveryCreated(fixture.stream.id, { kind: "position", position: WORKER });

    await world.given(creation, ...handedOverAndAcked(fixture.stream.id));
    await world.record([event], recordedAt);

    // In a fresh log it follows only its delivery's creation, handover and receipt; the scenario that wrote it ran longer.
    expect(fixture.sequence).toBeGreaterThan(4);
    expect(fixture.streamVersion).toBe(4);
    expect((await world.log()).at(-1)).toEqual({ ...fixture, sequence: 4 });
    const { state } = (await world.loadDelivery(made(deliveryId(fixture.stream.id)))).model;
    expect(state).toEqual({ status: "processing_acked", ...creation.payload, outcome: "finished" });
    expect(fixture.assertedBy).toEqual({ kind: "position", id: WORKER });
    expect(fixture.payload).toEqual({ outcome: "finished", generation: 2 });
  });
});
