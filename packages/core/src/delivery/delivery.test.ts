import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bound, created } from "../../test-support/message/message-world.ts";
import { command, firstOwnerBound, made } from "../../test-support/topology/topology-world.ts";
import { deliveryId } from "../delivery-id/delivery-id.ts";
import type { NewEvent, StoredEvent } from "../event/event.ts";
import type { CallerReading, MailboxCaller } from "../mailbox-caller/mailbox-caller.ts";
import { messageId } from "../message-id/message-id.ts";
import { Position, type PositionEvent } from "../position/position.ts";
import { positionId } from "../position-id/position-id.ts";
import { RoleBindings, type RoleBindingsEvent } from "../role-bindings/role-bindings.ts";
import { instant } from "../time/time.ts";
import { parseTeamPath, roleName, topologyName } from "../topology-document/topology-names.ts";
import {
  type AckReceipt,
  type CreateDelivery,
  Delivery,
  type DeliveryCreated,
  type DeliveryEvent,
  type HandOverDelivery,
  type HandoverRoute,
} from "./delivery.ts";

// Given a delivery's events, when CreateDelivery, HandOverDelivery or an ack,
// then the event or an error. The policy that issues CreateDelivery is
// tested through sends, in the message's tests; the operations that issue
// the others through receives, fetches and acks, in the mailbox's tests.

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

function stored<E extends NewEvent>(event: E, streamVersion: number): StoredEvent<E> {
  return { ...event, streamVersion, sequence: streamVersion, recordedAt: event.occurredAt };
}

function createdEvent(recipient: CreateDelivery["recipient"] = CREATE.recipient): DeliveryCreated {
  const decided = Delivery.fromEvents([]).create({ ...CREATE, recipient }, CONTEXT);
  if (!decided.ok || decided.value[0] === undefined || decided.value[0].type !== "DeliveryCreated") {
    throw new Error("Expected a delivery");
  }
  return decided.value[0];
}

function deliveryOf(...events: readonly DeliveryEvent[]): Delivery {
  return Delivery.fromEvents(events.map((event, index) => stored(event, index + 1)));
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

const BUILD = made(topologyName("build"));
const LEAD = made(positionId("position-1"));
const WORKER = made(positionId("position-2"));
const TO_WORKER = { kind: "position", position: WORKER } as const;
const WORKER_NOW: MailboxCaller = { kind: "position", position: WORKER, generation: 2 };
const ADA: MailboxCaller = { kind: "person", person: "ada" };

function positionOf(...events: readonly PositionEvent[]): Position {
  return Position.fromEvents(events.map((event, index) => stored(event, index + 1)));
}

function bindingsOf(...events: readonly RoleBindingsEvent[]): RoleBindings {
  return RoleBindings.fromEvents(events.map((event, index) => stored(event, index + 1)));
}

/** The worker of build, bound twice: generation 2 is its current session. */
const WORKER_READING: CallerReading = {
  kind: "position",
  position: positionOf(created(WORKER, "worker"), bound(WORKER, 1), bound(WORKER, 2)),
};
const ADA_READING: CallerReading = { kind: "person", bindings: bindingsOf(firstOwnerBound("ada")) };

function handOver(overrides: Partial<HandOverDelivery> = {}): HandOverDelivery {
  return {
    commandId: command("receive-1"),
    delivery: DELIVERY,
    topology: BUILD,
    caller: WORKER_NOW,
    route: "receive",
    ...overrides,
  };
}

describe("handing a delivery over", () => {
  it("records DeliveryHandedOver with the route and the session's generation, asserted by the control plane", () => {
    const decided = deliveryOf(createdEvent(TO_WORKER)).handOver(handOver(), WORKER_READING, CONTEXT);

    expect(decided).toEqual({
      ok: true,
      value: [
        {
          type: "DeliveryHandedOver",
          v: 1,
          stream: { kind: "delivery", id: "delivery-1" },
          assertedBy: { kind: "control_plane" },
          occurredAt: 5_000,
          commandId: "receive-1",
          payload: { route: "receive", generation: 2 },
        },
      ],
    });
  });

  it("records no generation when a person asks, under whichever role the message reached them", () => {
    const decided = deliveryOf(createdEvent()).handOver(
      handOver({ caller: ADA, route: "fetch" }),
      ADA_READING,
      CONTEXT,
    );

    if (!decided.ok || decided.value[0] === undefined) throw new Error("Expected a handover");
    expect(decided.value[0].payload).toEqual({ route: "fetch" });
    expect(Object.hasOwn(decided.value[0].payload, "generation")).toBe(false);
  });

  it("hands over again a delivery already handed over: each return is its own event", () => {
    const first = deliveryOf(createdEvent(TO_WORKER)).handOver(handOver(), WORKER_READING, CONTEXT);
    if (!first.ok || first.value[0] === undefined) throw new Error("Expected a handover");

    const again = deliveryOf(createdEvent(TO_WORKER), first.value[0]).handOver(
      handOver({ commandId: command("fetch-1"), route: "fetch" }),
      WORKER_READING,
      CONTEXT,
    );

    expect(again).toMatchObject({ ok: true, value: [{ type: "DeliveryHandedOver", payload: { route: "fetch" } }] });
  });

  it("refuses a delivery never created as delivery_unknown", () => {
    expect(deliveryOf().handOver(handOver(), WORKER_READING, CONTEXT)).toEqual({
      ok: false,
      error: { code: "delivery_unknown" },
    });
  });

  it.each([
    ["another position", { kind: "position", position: LEAD } as const],
    ["a person", { kind: "person", person: "ada", role: "owner" } as const],
  ])("refuses a position a delivery to %s as delivery_unknown, as if there were none", (_name, recipient) => {
    expect(deliveryOf(createdEvent(recipient)).handOver(handOver(), WORKER_READING, CONTEXT)).toEqual({
      ok: false,
      error: { code: "delivery_unknown" },
    });
  });

  it.each([
    ["another person", { kind: "person", person: "grace", role: "owner" } as const],
    ["a position", TO_WORKER],
  ])("refuses a person a delivery to %s as delivery_unknown", (_name, recipient) => {
    const reading: CallerReading = {
      kind: "person",
      bindings: bindingsOf(firstOwnerBound("ada"), { ...firstOwnerBound("grace"), commandId: command("bind") }),
    };

    expect(deliveryOf(createdEvent(recipient)).handOver(handOver({ caller: ADA }), reading, CONTEXT)).toEqual({
      ok: false,
      error: { code: "delivery_unknown" },
    });
  });

  it("refuses an earlier session of the recipient as mailbox_session_not_current, before the delivery is looked at", () => {
    const earlier = handOver({ caller: { ...WORKER_NOW, generation: 1 } });

    expect(deliveryOf(createdEvent(TO_WORKER)).handOver(earlier, WORKER_READING, CONTEXT)).toEqual({
      ok: false,
      error: { code: "mailbox_session_not_current" },
    });
    expect(deliveryOf().handOver(earlier, WORKER_READING, CONTEXT)).toEqual({
      ok: false,
      error: { code: "mailbox_session_not_current" },
    });
  });

  it("refuses a position no session holds as mailbox_session_not_current", () => {
    const reading: CallerReading = { kind: "position", position: positionOf(created(WORKER, "worker")) };

    expect(deliveryOf(createdEvent(TO_WORKER)).handOver(handOver(), reading, CONTEXT)).toEqual({
      ok: false,
      error: { code: "mailbox_session_not_current" },
    });
  });

  it.each([
    ["never created", positionOf()],
    ["of another topology", positionOf(created(WORKER, "worker", "prod"), bound(WORKER, 1), bound(WORKER, 2))],
  ])("refuses a position %s as mailbox_unknown", (_name, position) => {
    expect(deliveryOf(createdEvent(TO_WORKER)).handOver(handOver(), { kind: "position", position }, CONTEXT)).toEqual({
      ok: false,
      error: { code: "mailbox_unknown" },
    });
  });

  it("refuses a person who holds no role in the topology as mailbox_unknown, though the delivery is theirs", () => {
    const reading: CallerReading = { kind: "person", bindings: bindingsOf(firstOwnerBound("grace")) };

    expect(deliveryOf(createdEvent()).handOver(handOver({ caller: ADA }), reading, CONTEXT)).toEqual({
      ok: false,
      error: { code: "mailbox_unknown" },
    });
  });

  it.each([
    ["a position", handOver(), ADA_READING],
    ["a person", handOver({ caller: ADA }), WORKER_READING],
  ])("throws when %s is judged from the other kind of reading, a bug in the handler", (_name, command, reading) => {
    expect(() => deliveryOf(createdEvent(TO_WORKER)).handOver(command, reading, CONTEXT)).toThrow(/was judged without/);
  });

  it("throws when it would record an event its own schema refuses, such as a route no handover takes", () => {
    // A caller outside the compiler's reach could name any route at all.
    const route = JSON.parse('"post"');

    expect(() => deliveryOf(createdEvent(TO_WORKER)).handOver(handOver({ route }), WORKER_READING, CONTEXT)).toThrow(
      /DeliveryHandedOver was decided with a payload its own schema refuses/,
    );
  });
});

describe("the delivery's fold over handovers", () => {
  const ROUTES: readonly HandoverRoute[] = ["receive", "fetch", "report_in"];

  function handedOver(route: HandoverRoute, generation?: number): DeliveryEvent {
    return {
      type: "DeliveryHandedOver",
      v: 1,
      stream: { kind: "delivery", id: DELIVERY },
      assertedBy: { kind: "control_plane" },
      occurredAt: made(instant(6_000)),
      commandId: command(`${route}-handover`),
      payload: { route, ...(generation === undefined ? {} : { generation }) },
    };
  }

  it("is created until the first handover, and handed over from it on, with the delivery's message unchanged", () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.constantFrom(...ROUTES), fc.option(fc.integer({ min: 1, max: 9 }), { nil: undefined })), {
          maxLength: 6,
        }),
        (handovers) => {
          const creation = createdEvent();
          const { state } = deliveryOf(
            creation,
            ...handovers.map(([route, generation]) => handedOver(route, generation)),
          );

          expect(state).toEqual({ status: handovers.length === 0 ? "created" : "handed_over", ...creation.payload });
        },
      ),
    );
  });

  it("throws on a handover of a delivery never created", () => {
    expect(() => deliveryOf(handedOver("receive"))).toThrow(
      /DeliveryHandedOver cannot follow a delivery that is absent, in delivery\/delivery-1 at stream version 1/,
    );
  });

  it("throws on a second DeliveryCreated after a handover", () => {
    expect(() => deliveryOf(createdEvent(), handedOver("fetch"), createdEvent())).toThrow(
      /DeliveryCreated cannot follow a delivery that is handed_over/,
    );
  });
});

/** A handover of the delivery, as a receive in `generation` would record it, or a person's when none is given. */
function handedOverIn(generation?: number): DeliveryEvent {
  return {
    type: "DeliveryHandedOver",
    v: 1,
    stream: { kind: "delivery", id: DELIVERY },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(6_000)),
    commandId: command(`handover-${generation ?? "person"}`),
    payload: { route: "receive", ...(generation === undefined ? {} : { generation }) },
  };
}

/** The worker's receipt in `generation`, as its ack would record it. */
function workerReceipt(generation: number): DeliveryEvent {
  return {
    type: "ReceiptAcked",
    v: 1,
    stream: { kind: "delivery", id: DELIVERY },
    assertedBy: { kind: "position", id: WORKER },
    occurredAt: made(instant(7_000)),
    commandId: command(`receipt-${generation}`),
    payload: { generation },
  };
}

const ADA_RECEIPT: DeliveryEvent = {
  type: "ReceiptAcked",
  v: 1,
  stream: { kind: "delivery", id: DELIVERY },
  assertedBy: { kind: "person", id: "ada" },
  occurredAt: made(instant(7_000)),
  commandId: command("receipt-ada"),
  payload: {},
};

function ackReceipt(overrides: Partial<AckReceipt> = {}): AckReceipt {
  return { commandId: command("receipt"), delivery: DELIVERY, topology: BUILD, caller: WORKER_NOW, ...overrides };
}

describe("acking receipt", () => {
  it("records ReceiptAcked with the session's generation, asserted by the position", () => {
    const decided = deliveryOf(createdEvent(TO_WORKER), handedOverIn(2)).ackReceipt(
      ackReceipt(),
      WORKER_READING,
      CONTEXT,
    );

    expect(decided).toEqual({
      ok: true,
      value: [
        {
          type: "ReceiptAcked",
          v: 1,
          stream: { kind: "delivery", id: "delivery-1" },
          assertedBy: { kind: "position", id: "position-2" },
          occurredAt: 5_000,
          commandId: "receipt",
          payload: { generation: 2 },
        },
      ],
    });
  });

  it("records a person's receipt asserted by the person, with no generation", () => {
    const decided = deliveryOf(createdEvent(), handedOverIn()).ackReceipt(
      ackReceipt({ caller: ADA }),
      ADA_READING,
      CONTEXT,
    );

    expect(decided).toMatchObject({
      ok: true,
      value: [{ type: "ReceiptAcked", assertedBy: { kind: "person", id: "ada" }, payload: {} }],
    });
    if (!decided.ok || decided.value[0] === undefined) throw new Error("Expected a receipt");
    expect(Object.hasOwn(decided.value[0].payload, "generation")).toBe(false);
  });

  it("needs a handover by any route to any session: one to an earlier session will do", () => {
    const decided = deliveryOf(createdEvent(TO_WORKER), handedOverIn(1)).ackReceipt(
      ackReceipt(),
      WORKER_READING,
      CONTEXT,
    );

    expect(decided).toMatchObject({ ok: true, value: [{ type: "ReceiptAcked", payload: { generation: 2 } }] });
  });

  it("refuses a delivery never handed over as delivery_not_handed_over", () => {
    expect(deliveryOf(createdEvent(TO_WORKER)).ackReceipt(ackReceipt(), WORKER_READING, CONTEXT)).toEqual({
      ok: false,
      error: { code: "delivery_not_handed_over" },
    });
  });

  it("refuses a second receipt from the same session as delivery_receipt_already_acked", () => {
    const acked = deliveryOf(createdEvent(TO_WORKER), handedOverIn(2), workerReceipt(2));

    expect(acked.ackReceipt(ackReceipt({ commandId: command("again") }), WORKER_READING, CONTEXT)).toEqual({
      ok: false,
      error: { code: "delivery_receipt_already_acked" },
    });
  });

  it("refuses a second receipt from the same person as delivery_receipt_already_acked", () => {
    const acked = deliveryOf(createdEvent(), handedOverIn(), ADA_RECEIPT);

    expect(acked.ackReceipt(ackReceipt({ caller: ADA }), ADA_READING, CONTEXT)).toEqual({
      ok: false,
      error: { code: "delivery_receipt_already_acked" },
    });
  });

  it("records a later session's receipt on a delivery an earlier session acked, which replaces it", () => {
    const acked = deliveryOf(createdEvent(TO_WORKER), handedOverIn(1), workerReceipt(1));

    const decided = acked.ackReceipt(ackReceipt(), WORKER_READING, CONTEXT);

    expect(decided).toMatchObject({ ok: true, value: [{ type: "ReceiptAcked", payload: { generation: 2 } }] });
    if (!decided.ok || decided.value[0] === undefined) throw new Error("Expected a receipt");
    expect(deliveryOf(createdEvent(TO_WORKER), handedOverIn(1), workerReceipt(1), decided.value[0]).state).toEqual({
      status: "receipt_acked",
      ...createdEvent(TO_WORKER).payload,
      receipt: { generation: 2 },
    });
  });

  it.each([
    ["never created", deliveryOf()],
    ["to another position", deliveryOf(createdEvent({ kind: "position", position: LEAD }), handedOverIn(2))],
    ["to a person", deliveryOf(createdEvent(), handedOverIn())],
  ])("refuses a delivery %s as delivery_unknown", (_name, delivery) => {
    expect(delivery.ackReceipt(ackReceipt(), WORKER_READING, CONTEXT)).toEqual({
      ok: false,
      error: { code: "delivery_unknown" },
    });
  });

  it("refuses an earlier session as mailbox_session_not_current, before the delivery is looked at", () => {
    const earlier = ackReceipt({ caller: { ...WORKER_NOW, generation: 1 } });

    expect(deliveryOf(createdEvent(TO_WORKER), handedOverIn(1)).ackReceipt(earlier, WORKER_READING, CONTEXT)).toEqual({
      ok: false,
      error: { code: "mailbox_session_not_current" },
    });
    expect(deliveryOf().ackReceipt(earlier, WORKER_READING, CONTEXT)).toEqual({
      ok: false,
      error: { code: "mailbox_session_not_current" },
    });
  });

  it("refuses a person who holds no role in the topology as mailbox_unknown", () => {
    const reading: CallerReading = { kind: "person", bindings: bindingsOf(firstOwnerBound("grace")) };

    expect(
      deliveryOf(createdEvent(), handedOverIn()).ackReceipt(ackReceipt({ caller: ADA }), reading, CONTEXT),
    ).toEqual({ ok: false, error: { code: "mailbox_unknown" } });
  });
});

describe("the delivery's fold over receipts", () => {
  it("leaves a delivery receipt acked when it is handed over again", () => {
    const { state } = deliveryOf(createdEvent(TO_WORKER), handedOverIn(1), workerReceipt(1), handedOverIn(2));

    expect(state).toEqual({ status: "receipt_acked", ...createdEvent(TO_WORKER).payload, receipt: { generation: 1 } });
  });

  it.each([
    ["absent", []],
    ["created", [createdEvent(TO_WORKER)]],
  ])("throws on a receipt of a delivery %s", (status, before: readonly DeliveryEvent[]) => {
    expect(() => deliveryOf(...before, workerReceipt(1))).toThrow(
      `ReceiptAcked cannot follow a delivery that is ${status}, in delivery/delivery-1 at stream version ${before.length + 1}`,
    );
  });

  it.each([
    ["the same session", 2],
    ["an earlier session", 1],
  ])("throws on a receipt from %s after a receipt", (_name, generation) => {
    expect(() =>
      deliveryOf(createdEvent(TO_WORKER), handedOverIn(2), workerReceipt(2), workerReceipt(generation)),
    ).toThrow(
      "ReceiptAcked from a session no later than the receipt before it, in delivery/delivery-1 at stream version 4",
    );
  });

  it("throws on a person's second receipt", () => {
    expect(() => deliveryOf(createdEvent(), handedOverIn(), ADA_RECEIPT, ADA_RECEIPT)).toThrow(
      "ReceiptAcked from a session no later than the receipt before it",
    );
  });

  it.each([
    ["a generation on a person's delivery", createdEvent(), workerReceipt(1)],
    ["no generation on a position's delivery", createdEvent(TO_WORKER), ADA_RECEIPT],
  ])("throws on a receipt with %s", (_name, creation, receipt) => {
    expect(() => deliveryOf(creation, handedOverIn(), receipt)).toThrow(
      "ReceiptAcked by a session of another kind than its delivery's recipient, in delivery/delivery-1 at stream version 3",
    );
  });
});
