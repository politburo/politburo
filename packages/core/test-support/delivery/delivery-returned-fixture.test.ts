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

// The stored DeliveryReturned of each released version. Version 1, which
// gave one of three reasons, and version 2, which can also give
// `drain_expired` (#297), were written by those versions and are only
// reopened now, read through their upcasters, which move the reason under
// the recipient and keep every other field. Version 3, whose recipient may
// be one session and carries its own reason (#360), upcasts unchanged to
// version 4, which the code writes.
// Each is written as the return decides it: the worker's current
// session receives the message and acks no receipt, so the mail is
// uncollected, the worker's drain ends by its hand-over, and the hand-over
// returns the delivery, naming its sender, recipient, message and kind as its
// creation recorded them. The event store assigns the rest.
//
// The version 1 fixture was written by hand before the return was decided (#259): its
// scenario had no drain and no hand-over in the log, and its command id was
// the hand-over's. Written by the decision, the return follows the drain and
// the hand-over's two events, and its command is one of its own, which the
// version 2 and 3 fixtures, written by the decision, record as it is.

const SENT_AT = 1_797_379_200_000;
const RECEIVED_AT = 1_797_379_260_000;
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
  const received = await world.receive(
    { topology: BUILD, caller, after: 0, returns: "passed_over" },
    sendingAt(RECEIVED_AT, "receive"),
  );
  const [notice] = received.ok ? received.value.notices : [];
  if (notice === undefined) throw new Error("Expected the receive to give the message");
  const drain: NewEvent = {
    type: "PositionDrainApplied",
    v: 2,
    stream: { kind: "position", id: WORKER },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(RECEIVED_AT)),
    commandId: command("reapply"),
    payload: { topologyVersion: 2, generation: 2 },
  };
  await world.record([drain], made(instant(RECEIVED_AT)));
  const handedOff = await world.unopened((core, host) =>
    core.handOver(host, {
      command: { commandId: command("hand-over"), position: WORKER, generation: 2 },
      context: sendingAt(RETURNED_AT, "return"),
    }),
  );
  if (!handedOff.ok) throw new Error(`Expected the hand-over, got ${handedOff.error.code}`);
  const [stored, ...rest] = (await world.log()).filter((each) => each.type === "DeliveryReturned");
  if (stored === undefined || rest.length > 0) throw new Error("Expected one return");
  return stored;
}

/** The handover the worker's second session's receive recorded before the return. */
function handedOver(delivery: string): readonly NewEvent[] {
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
  ];
}

/** Reopens `fixture` after its delivery's creation and handover, and gives the creation and the delivery's state. */
async function reopened(fixture: StoredEvent) {
  const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;
  const { message } = fixture.payload;
  if (typeof message !== "string") throw new Error("Expected the fixture to name its message");
  // A direct from the lead's first session, as the fixture's scenario sent it.
  const creation = deliveryCreated(fixture.stream.id, { kind: "position", position: WORKER }, message);

  await world.given(creation, ...handedOver(fixture.stream.id));
  await world.record([event], recordedAt);

  // In a fresh log it follows only its delivery's creation and handover; the scenario that wrote it ran longer.
  expect(fixture.sequence).toBeGreaterThan(3);
  expect(fixture.streamVersion).toBe(3);
  expect((await world.log()).at(-1)).toEqual({ ...fixture, sequence: 3 });
  const { state } = (await world.loadDelivery(made(deliveryId(fixture.stream.id)))).model;
  return { creation, state };
}

/** What versions 1 and 2 recorded of the scenario: the reason beside the recipient. */
const PAYLOAD_OF_THE_SCENARIO = {
  sender: { kind: "position", position: LEAD, generation: 1 },
  recipient: { kind: "position", position: WORKER },
  kind: "direct",
  reason: "hand_over",
};

/** What version 3 records of it, and what a load reads every version as: the reason under the recipient. */
const PAYLOAD_NOW = {
  sender: { kind: "position", position: LEAD, generation: 1 },
  recipient: { kind: "position", position: WORKER, reason: "hand_over" },
  kind: "direct",
};

describe("the stored DeliveryReturned v1", () => {
  it("reopens: it appends after its delivery's creation and handover unchanged and loads, through its upcaster, into the state it records", async () => {
    const fixture = readEventFixture("DeliveryReturned", 1);

    const { creation, state } = await reopened(fixture);

    expect(state).toEqual({
      status: "returned",
      ...creation.payload,
      returned: { ...creation.payload.recipient, reason: "hand_over" },
    });
    expect(fixture.assertedBy).toEqual({ kind: "control_plane" });
    expect(fixture.payload).toEqual({ ...PAYLOAD_OF_THE_SCENARIO, message: fixture.payload.message });
  });

  it("is read by a load as version 4, through version 2, with every field it recorded", async () => {
    const fixture = readEventFixture("DeliveryReturned", 1);
    const parsed = Delivery.events.parse({ type: fixture.type, v: fixture.v, payload: fixture.payload });

    expect(parsed).toEqual({
      type: "DeliveryReturned",
      v: 4,
      payload: { ...PAYLOAD_NOW, message: fixture.payload.message },
    });
  });
});

describe("the stored DeliveryReturned v2", () => {
  it("reopens: it appends after its delivery's creation and handover unchanged and loads, through its upcaster, into the state it records", async () => {
    const fixture = readEventFixture("DeliveryReturned", 2);

    const { creation, state } = await reopened(fixture);

    expect(state).toEqual({
      status: "returned",
      ...creation.payload,
      returned: { ...creation.payload.recipient, reason: "hand_over" },
    });
    expect(fixture.assertedBy).toEqual({ kind: "control_plane" });
    expect(fixture.payload).toEqual({ ...PAYLOAD_OF_THE_SCENARIO, message: fixture.payload.message });
  });

  it("is read by a load as version 4 with the reason under its recipient", async () => {
    const fixture = readEventFixture("DeliveryReturned", 2);
    const parsed = Delivery.events.parse({ type: fixture.type, v: fixture.v, payload: fixture.payload });

    expect(parsed).toEqual({
      type: "DeliveryReturned",
      v: 4,
      payload: { ...PAYLOAD_NOW, message: fixture.payload.message },
    });
  });
});

describe("the stored DeliveryReturned v3 and v4", () => {
  it("is what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();

    expect(written).toMatchObject({ v: 4, commandId: "return-1" });
    expect(eventFixture(written)).toEqual(written);
    const live = await world.query("SELECT * FROM inbox_returns", []);
    expect(live).toMatchObject([{ delivery_id: written.stream.id, reason: "hand_over" }]);
    await world.exec("DELETE FROM projector_versions WHERE projector = 'inbox'");
    expect(await world.query("SELECT * FROM inbox_returns", [])).toStrictEqual(live);
  });

  it("upcasts the released version 3 fixture to version 4 without changing a fact", () => {
    const original = readEventFixture("DeliveryReturned", 3);
    const current = parseEvent(Delivery, original);
    expect(current).toEqual({ ...original, v: 4 });
    expect(readEventFixture("DeliveryReturned", 4)).toEqual(current);
  });

  it.each([3, 4])("reopens version %i after creation and handover into the state it records", async (version) => {
    const fixture = readEventFixture("DeliveryReturned", version);

    const { creation, state } = await reopened(fixture);

    expect(state).toEqual({
      status: "returned",
      ...creation.payload,
      returned: { ...creation.payload.recipient, reason: "hand_over" },
    });
    expect(fixture.assertedBy).toEqual({ kind: "control_plane" });
    expect(fixture.payload).toEqual({ ...PAYLOAD_NOW, message: fixture.payload.message });
  });
});
