import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { HandOverDelivery, HandOverError } from "../../src/delivery/delivery.ts";
import { deliveryId } from "../../src/delivery-id/delivery-id.ts";
import type { StoredEvent } from "../../src/event/event.ts";
import type { Handler } from "../../src/handler/handler.ts";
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
  // Until receive is built, the delivery's own decision, through handle, as a receive will issue it.
  const handed = await world.unopened(async (core, host) => {
    await core.openWorkspace(host.storage, { at: made(core.instant(RECEIVED_AT)) });
    const handler: Handler<HandOverDelivery, HandOverError> = {
      name: "HandOverDelivery",
      error: z.strictObject({ code: z.enum(["mailbox_unknown", "mailbox_session_not_current", "delivery_unknown"]) }),
      streams: () => ({
        reads: [
          { kind: "position", id: WORKER },
          { kind: "delivery", id: "id-2" },
        ],
        writes: [{ kind: "delivery", id: "id-2" }],
      }),
      async decide(models, command, context) {
        const { model: position } = await models.load(core.Position, WORKER);
        const { model: delivery } = await models.load(core.Delivery, "id-2");
        return delivery.handOver(command, { kind: "position", position }, context);
      },
    };
    return core.handle(host.storage, {
      handler,
      command: {
        commandId: command("receive-1"),
        delivery: made(deliveryId("id-2")),
        topology: BUILD,
        caller: { kind: "position", position: WORKER, generation: 2 },
        route: "receive",
      },
      context: sendingAt(RECEIVED_AT, "receive"),
    });
  });
  if (!handed.ok) throw new Error(`Expected a handover, got ${handed.error.code}`);
  const [event, ...rest] = (await world.log()).filter((each) => each.type === "DeliveryHandedOver");
  if (event === undefined || rest.length > 0) throw new Error("Expected the receive to hand one delivery over");
  return event;
}

describe("the stored DeliveryHandedOver v1", () => {
  // While v1 is the version the code writes. When v2 arrives, this test moves
  // to the v2 fixture, and this one is only reopened.
  it("is what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();

    expect(eventFixture(written)).toEqual(written);
  });

  it("reopens: it appends after its delivery's creation unchanged and loads into the state it records", async () => {
    const fixture = readEventFixture("DeliveryHandedOver", 1);
    const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;
    const creation = deliveryCreated(fixture.stream.id, { kind: "position", position: WORKER });

    await world.given(creation);
    await world.record([event], recordedAt);

    // In a fresh log it follows only its delivery's creation; the receive that wrote it came later in its own.
    expect(fixture.sequence).toBeGreaterThan(2);
    expect(fixture.streamVersion).toBe(2);
    expect((await world.log()).at(-1)).toEqual({ ...fixture, sequence: 2 });
    const { state } = (await world.loadDelivery(made(deliveryId(fixture.stream.id)))).model;
    expect(state).toEqual({ status: "handed_over", ...creation.payload });
    expect(fixture.payload).toEqual({ route: "receive", generation: 2 });
  });
});
