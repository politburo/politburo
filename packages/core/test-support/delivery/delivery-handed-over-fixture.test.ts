import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Delivery } from "../../src/delivery/delivery.ts";
import { deliveryId } from "../../src/delivery-id/delivery-id.ts";
import type { StoredEvent } from "../../src/event/event.ts";
import { parseEvent } from "../../src/model/model.ts";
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

// The stored DeliveryHandedOver v1, written by version 1 and reopened by
// every later one. It is written as the code writes it: by a receive of the
// worker's current session, so it records the route and the session's
// generation.

const SENT_AT = 1_797_379_200_000;
const RECEIVED_AT = 1_797_379_260_000;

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
  const received = await world.receive(
    {
      topology: BUILD,
      caller: { kind: "position", position: WORKER, generation: 2 },
      after: 0,
      returns: "passed_over",
    },
    sendingAt(RECEIVED_AT, "receive"),
  );
  if (!received.ok) throw new Error(`Expected a receive, got ${received.error.code}`);
  const [event, ...rest] = (await world.log()).filter((each) => each.type === "DeliveryHandedOver");
  if (event === undefined || rest.length > 0) throw new Error("Expected the receive to hand one delivery over");
  return event;
}

describe("the stored DeliveryHandedOver", () => {
  // While v1 is the version the code writes. When #645 writes v2, this test moves
  // to the v2 fixture, and this one is only reopened.
  it("is what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();

    expect(written.v).toBe(1);
    expect(eventFixture(written)).toEqual(written);
  });

  it("keeps the upcast handover as the version 2 fixture until the writer ships", () => {
    const current = parseEvent(Delivery, readEventFixture("DeliveryHandedOver", 1));
    expect(current.v).toBe(2);
    expect(eventFixture(current)).toStrictEqual(current);
  });

  it.each([1, 2])("reopens version %i unchanged after creation and loads the recorded state", async (version) => {
    const fixture = readEventFixture("DeliveryHandedOver", version);
    const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;
    const creation = deliveryCreated(fixture.stream.id, { kind: "position", position: WORKER });

    await world.given(creation);
    await world.record([event], recordedAt);
    await world.inTransaction((core, tx) =>
      core.rebuildProjector(tx, { projector: core.inboxProjector, at: recordedAt }),
    );

    // In a fresh log it follows only its delivery's creation; the receive that wrote it came later in its own.
    expect(fixture.sequence).toBeGreaterThan(2);
    expect(fixture.streamVersion).toBe(2);
    expect((await world.log()).at(-1)).toEqual({ ...fixture, sequence: 2 });
    const { state } = (await world.loadDelivery(made(deliveryId(fixture.stream.id)))).model;
    expect(state).toEqual({ status: "handed_over", ...creation.payload, handedOverTo: { generation: 2 } });
    expect((await world.inbox({ kind: "position", position: WORKER })).entries.map((entry) => entry.state)).toEqual([
      "handed_over",
    ]);
    expect(fixture.payload).toEqual({ route: "receive", generation: 2 });
  });
});

it.each(["reply", "choose", "mark_received"])(
  "projects a person's %s handover without claiming receipt",
  async (route) => {
    const {
      streamVersion: _version,
      sequence: _sequence,
      recordedAt,
      ...event
    } = readEventFixture("DeliveryHandedOver", 2);
    const mailbox = { kind: "person", person: "recipient" } as const;
    await world.given(deliveryCreated(event.stream.id, { ...mailbox, role: "owner" }));
    await world.record([{ ...event, commandId: command(route), payload: { route } }], recordedAt);
    await world.inTransaction((core, tx) =>
      core.rebuildProjector(tx, { projector: core.inboxProjector, at: recordedAt }),
    );

    const stored = (await world.log()).at(-1);
    if (!stored) throw new Error("Expected a stored handover");
    expect(parseEvent(Delivery, stored).payload).toStrictEqual({ route });
    const { state } = (await world.loadDelivery(made(deliveryId(event.stream.id)))).model;
    expect(state).toMatchObject({ status: "handed_over", handedOverTo: {} });
    expect((await world.inbox(mailbox)).entries.map((entry) => entry.state)).toEqual(["handed_over"]);
  },
);
