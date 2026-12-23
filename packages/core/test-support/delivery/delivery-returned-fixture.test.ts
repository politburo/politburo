import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Delivery, type DeliveryReturned } from "../../src/delivery/delivery.ts";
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

// The stored DeliveryReturned v1, written by version 1 and reopened by every
// later one. Nothing decides a return yet: the return itself comes in the
// next part of issue #259, and this test then moves to write the event as
// that decision does. Until then it writes the event from the delivery as the
// code loads it: the worker's current session receives the message and acks
// receipt, the worker's drain ends by its hand-over, and the return names the
// delivery's sender, recipient, message and kind as its creation recorded
// them, with its receipt acked. The event store assigns the rest.

const SENT_AT = 1_797_379_200_000;
const RECEIVED_AT = 1_797_379_260_000;
const ACKED_AT = 1_797_379_270_000;
const RETURNED_AT = 1_797_380_000_000;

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
  const { state } = (await world.loadDelivery(notice.delivery)).model;
  if (state.status !== "receipt_acked" || state.recipient.kind !== "position") {
    throw new Error(`Expected the worker's receipt, got a delivery that is ${state.status}`);
  }
  const payload = {
    sender: state.sender,
    recipient: { kind: "position", position: state.recipient.position },
    message: state.message,
    kind: state.kind,
    reason: "hand_over",
    receiptAcked: true,
  } as const;
  // Read back as a load will read it, as a decision does before it returns its events: this throws if refused.
  Delivery.events.parse({ type: "DeliveryReturned", v: 1, payload });
  const event: DeliveryReturned = {
    type: "DeliveryReturned",
    v: 1,
    stream: Delivery.stream(notice.delivery),
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(RETURNED_AT)),
    commandId: command("hand-over"),
    payload,
  };
  await world.record([event], made(instant(RETURNED_AT)));
  const [stored, ...rest] = (await world.log()).filter((each) => each.type === "DeliveryReturned");
  if (stored === undefined || rest.length > 0) throw new Error("Expected one return");
  return stored;
}

/** The handover and the receipt the worker's second session's receive and ack recorded before the return. */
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

describe("the stored DeliveryReturned v1", () => {
  // While v1 is the version the code writes. When v2 arrives, this test moves
  // to the v2 fixture, and this one is only reopened.
  it("is what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();

    expect(eventFixture(written)).toEqual(written);
  });

  it("reopens: it appends after its delivery's creation, handover and receipt unchanged and loads into the state it records", async () => {
    const fixture = readEventFixture("DeliveryReturned", 1);
    const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;
    const { message } = fixture.payload;
    if (typeof message !== "string") throw new Error("Expected the fixture to name its message");
    // A direct from the lead's first session, as the fixture's scenario sent it.
    const creation = deliveryCreated(fixture.stream.id, { kind: "position", position: WORKER }, message);

    await world.given(creation, ...handedOverAndAcked(fixture.stream.id));
    await world.record([event], recordedAt);

    // In a fresh log it follows only its delivery's creation, handover and receipt; the scenario that wrote it ran longer.
    expect(fixture.sequence).toBeGreaterThan(4);
    expect(fixture.streamVersion).toBe(4);
    expect((await world.log()).at(-1)).toEqual({ ...fixture, sequence: 4 });
    const { state } = (await world.loadDelivery(made(deliveryId(fixture.stream.id)))).model;
    expect(state).toEqual({ status: "returned", ...creation.payload, reason: "hand_over", receiptAcked: true });
    expect(fixture.assertedBy).toEqual({ kind: "control_plane" });
    expect(fixture.payload).toEqual({
      sender: { kind: "position", position: LEAD, generation: 1 },
      recipient: { kind: "position", position: WORKER },
      message: fixture.payload.message,
      kind: "direct",
      reason: "hand_over",
      receiptAcked: true,
    });
  });
});
