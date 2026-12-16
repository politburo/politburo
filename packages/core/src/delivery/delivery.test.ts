import { describe, expect, it } from "vitest";
import { command, made } from "../../test-support/topology/topology-world.ts";
import { deliveryId } from "../delivery-id/delivery-id.ts";
import type { StoredEvent } from "../event/event.ts";
import { messageId } from "../message-id/message-id.ts";
import { positionId } from "../position-id/position-id.ts";
import { instant } from "../time/time.ts";
import { parseTeamPath, roleName, topologyName } from "../topology-document/topology-names.ts";
import { type CreateDelivery, Delivery, type DeliveryCreated } from "./delivery.ts";

// Given a delivery's events, when CreateDelivery, then the event or an error.
// The policy that issues it is tested through sends, in the message's tests.

const DELIVERY = made(deliveryId("delivery-1"));
const CONTEXT = { now: made(instant(5_000)), newId: () => "unused" };

const CREATE: CreateDelivery = {
  commandId: command("send"),
  delivery: DELIVERY,
  message: made(messageId("message-1")),
  recipient: { kind: "person", person: "ada", role: "owner" },
  sender: { kind: "position", position: made(positionId("position-1")), generation: 3 },
  kind: "inform",
  stamp: {
    actedAs: "position",
    topology: made(topologyName("build")),
    topologyVersion: 1,
    membership: { role: made(roleName("lead")), team: made(parseTeamPath("payments")) },
    grantKind: "message",
  },
  bodyBytes: 12,
};

function stored(event: DeliveryCreated, streamVersion: number): StoredEvent<DeliveryCreated> {
  return { ...event, streamVersion, sequence: streamVersion, recordedAt: event.occurredAt };
}

describe("creating a delivery", () => {
  it("records DeliveryCreated in the delivery's own stream, asserted by the control plane", () => {
    const decided = Delivery.fromEvents([]).create({ ...CREATE, ...{ extra: true } }, CONTEXT);

    if (!decided.ok) throw new Error(`Expected a delivery, got ${decided.error.code}`);
    const { commandId, delivery, ...payload } = CREATE;
    expect(decided.value).toEqual([
      {
        type: "DeliveryCreated",
        v: 1,
        stream: { kind: "delivery", id: "delivery-1" },
        assertedBy: { kind: "control_plane" },
        occurredAt: 5_000,
        commandId,
        payload,
      },
    ]);
  });

  it("is refused for a delivery already created, as a bug where it is seen", () => {
    const first = Delivery.fromEvents([]).create(CREATE, CONTEXT);
    if (!first.ok || first.value[0] === undefined) throw new Error("Expected a delivery");

    const again = Delivery.fromEvents([stored(first.value[0], 1)]).create(CREATE, CONTEXT);

    expect(again).toEqual({ ok: false, error: { code: "delivery_already_created" } });
  });

  it("throws on a payload its own schema would refuse, rather than make the stream unloadable", () => {
    expect(() => Delivery.fromEvents([]).create({ ...CREATE, bodyBytes: -1 }, CONTEXT)).toThrow(
      /CreateDelivery decided an event its own schema refuses/,
    );
  });
});

describe("the delivery's fold", () => {
  it("throws on a second DeliveryCreated", () => {
    const first = Delivery.fromEvents([]).create(CREATE, CONTEXT);
    if (!first.ok || first.value[0] === undefined) throw new Error("Expected a delivery");
    const event = first.value[0];

    expect(() => Delivery.fromEvents([stored(event, 1), stored(event, 2)])).toThrow(
      /DeliveryCreated cannot follow a delivery that is created, in delivery\/delivery-1 at stream version 2/,
    );
  });
});
