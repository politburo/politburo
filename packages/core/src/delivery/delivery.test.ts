import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bound, created } from "../../test-support/message/message-world.ts";
import { command, firstOwnerBound, made } from "../../test-support/topology/topology-world.ts";
import { deliveryId } from "../delivery-id/delivery-id.ts";
import type { NewEvent, StoredEvent } from "../event/event.ts";
import type { CallerReading, MailboxCaller } from "../mailbox-caller/mailbox-caller.ts";
import { messageId } from "../message-id/message-id.ts";
import { parseEvent } from "../model/model.ts";
import { Position, type PositionEvent } from "../position/position.ts";
import { positionId } from "../position-id/position-id.ts";
import { RoleBindings, type RoleBindingsEvent } from "../role-bindings/role-bindings.ts";
import { instant } from "../time/time.ts";
import { parseTeamPath, roleName, topologyName } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import {
  type AckProcessing,
  type AckReceipt,
  type CreateDelivery,
  Delivery,
  type DeliveryCreated,
  type DeliveryEvent,
  type HandOverDelivery,
  type HandoverRoute,
  RETURN_REASONS,
  type ReturnDelivery,
  type ReturnedRecipient,
  type ReturnReason,
  SESSION_RETURN_REASONS,
  type SessionReturnReason,
} from "./delivery.ts";
import { RETURN_REASONS_V1 } from "./delivery-upcasters.ts";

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
        v: 4,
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
  return RoleBindings.fromEvents(events.map((event, index) => parseEvent(RoleBindings, stored(event, index + 1))));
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
  it.each(["receive", "fetch", "report_in"] as const)("writes and reads %s at version 2", (route) => {
    const result = deliveryOf(createdEvent()).handOver(handOver({ caller: ADA, route }), ADA_READING, CONTEXT);
    if (!result.ok || !result.value[0]) throw new Error("Expected a handover");
    const event = stored(result.value[0], 2);
    expect(event).toMatchObject({ type: "DeliveryHandedOver", v: 2, payload: { route } });
    const current = parseEvent(Delivery, { ...event, v: 1 });
    expect(current).toStrictEqual(event);
    expect(Object.hasOwn(current.payload, "generation")).toBe(false);
    expect(parseEvent(Delivery, current)).toStrictEqual(current);
  });

  it.each(["reply", "choose", "mark_received"])("rejects %s in version 1", (route) => {
    expect(Delivery.events.safeParse({ type: "DeliveryHandedOver", v: 1, payload: { route } }).success).toBe(false);
  });

  it.each([{ route: "unknown" }, { route: "receive", generation: 0 }])(
    "rejects an invalid version 2 handover payload %j",
    (payload) => {
      expect(Delivery.events.safeParse({ type: "DeliveryHandedOver", v: 2, payload }).success).toBe(false);
    },
  );

  it("records DeliveryHandedOver with the route and the session's generation, asserted by the control plane", () => {
    const decided = deliveryOf(createdEvent(TO_WORKER)).handOver(handOver(), WORKER_READING, CONTEXT);

    expect(decided).toEqual({
      ok: true,
      value: [
        {
          type: "DeliveryHandedOver",
          v: 2,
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

  it.each([
    ["handed over", [createdEvent(TO_WORKER), handedOverIn(2)]],
    ["receipt acked", [createdEvent(TO_WORKER), handedOverIn(2), workerReceipt(2)]],
    ["processing acked", [createdEvent(TO_WORKER), handedOverIn(2), workerReceipt(2), workerProcessed(2)]],
    [
      "processing acked by an earlier session",
      [createdEvent(TO_WORKER), handedOverIn(1), workerReceipt(1), workerProcessed(1)],
    ],
  ])(
    "records nothing for a handover that adds no fact, to the session given it already or of a delivery %s",
    (_name, events: readonly DeliveryEvent[]) => {
      const delivery = deliveryOf(...events);
      const again = handOver({ commandId: command("fetch-1"), route: "fetch" });

      expect(delivery.handOverAddsFact(again, WORKER_READING, CONTEXT.now)).toEqual({ ok: true, value: false });
      expect(delivery.handOver(again, WORKER_READING, CONTEXT)).toEqual({ ok: true, value: [] });
    },
  );

  it.each([
    ["handed over", [createdEvent(), handedOverIn()]],
    ["receipt acked", [createdEvent(), handedOverIn(), ADA_RECEIPT]],
  ])(
    "records nothing for a person's second handover of a delivery %s, since a person has one session",
    (_name, events: readonly DeliveryEvent[]) => {
      const again = handOver({ caller: ADA, route: "fetch" });

      expect(deliveryOf(...events).handOver(again, ADA_READING, CONTEXT)).toEqual({ ok: true, value: [] });
    },
  );

  it.each([
    ["handed over to it", [createdEvent(TO_WORKER), handedOverIn(1)]],
    ["receipt acked by it", [createdEvent(TO_WORKER), handedOverIn(1), workerReceipt(1)]],
  ])(
    "records the handover to a later session of a delivery an earlier session was %s, since who has it is a new fact",
    (_name, events: readonly DeliveryEvent[]) => {
      const decided = deliveryOf(...events).handOver(handOver(), WORKER_READING, CONTEXT);

      expect(decided).toMatchObject({
        ok: true,
        value: [{ type: "DeliveryHandedOver", payload: { route: "receive", generation: 2 } }],
      });
    },
  );

  it("judges the caller before it says whether a handover adds a fact, as the handover itself would", () => {
    const earlier = handOver({ caller: { ...WORKER_NOW, generation: 1 } });
    const done = deliveryOf(createdEvent(TO_WORKER), handedOverIn(1), workerReceipt(1), workerProcessed(1));

    expect(done.handOverAddsFact(earlier, WORKER_READING, CONTEXT.now)).toEqual({
      ok: false,
      error: { code: "mailbox_session_not_current" },
    });
    expect(
      deliveryOf(createdEvent({ kind: "position", position: LEAD })).handOverAddsFact(
        handOver(),
        WORKER_READING,
        CONTEXT.now,
      ),
    ).toEqual({
      ok: false,
      error: { code: "delivery_unknown" },
    });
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
  const ROUTES: readonly HandoverRoute[] = ["receive", "fetch", "report_in", "reply", "choose", "mark_received"];

  function handedOver(route: HandoverRoute, generation?: number): DeliveryEvent {
    return {
      type: "DeliveryHandedOver",
      v: 2,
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
        fc.boolean(),
        fc.array(fc.tuple(fc.constantFrom(...ROUTES), fc.integer({ min: 1, max: 9 })), { maxLength: 6 }),
        (toPerson, handovers) => {
          const creation = createdEvent(toPerson ? undefined : TO_WORKER);
          const { state } = deliveryOf(
            creation,
            ...handovers.map(([route, generation]) => handedOver(route, toPerson ? undefined : generation)),
          );

          if (handovers.length === 0) {
            expect(state).toEqual({ status: "created", ...creation.payload });
            return;
          }
          // The latest session it was handed over to: a person's one, or the highest generation. A higher
          // generation after a lower is the ordinary case, a new session given the mail. A lower after a
          // higher is in no log, since a replaced session has been refused its handover since the first handover, #76, but the
          // fold never refuses an event, and one would not lower it.
          const latest = Math.max(...handovers.map(([, generation]) => generation));
          expect(state).toEqual({
            status: "handed_over",
            ...creation.payload,
            handedOverTo: toPerson ? {} : { generation: latest },
          });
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
      handedOverTo: { generation: 1 },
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

    expect(state).toEqual({
      status: "receipt_acked",
      ...createdEvent(TO_WORKER).payload,
      receipt: { generation: 1 },
      handedOverTo: { generation: 2 },
    });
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

/** The worker's processing ack in `generation`. */
function workerProcessed(generation: number): DeliveryEvent {
  return {
    type: "ProcessingAcked",
    v: 2,
    stream: { kind: "delivery", id: DELIVERY },
    assertedBy: { kind: "position", id: WORKER },
    occurredAt: made(instant(8_000)),
    commandId: command(`processing-${generation}`),
    payload: { generation },
  };
}

function ackProcessing(overrides: Partial<AckProcessing> = {}): AckProcessing {
  return { ...ackReceipt({ commandId: command("processing") }), ...overrides };
}

/** The worker's delivery, handed over to and receipt acked by its current session, generation 2. */
const ACKED_BY_WORKER: readonly DeliveryEvent[] = [createdEvent(TO_WORKER), handedOverIn(2), workerReceipt(2)];

describe("acking processing", () => {
  it("records ProcessingAcked version 2 with the session's generation alone, asserted by the position", () => {
    const decided = deliveryOf(...ACKED_BY_WORKER).ackProcessing(ackProcessing(), WORKER_READING, CONTEXT);

    expect(decided).toEqual({
      ok: true,
      value: [
        {
          type: "ProcessingAcked",
          v: 2,
          stream: { kind: "delivery", id: "delivery-1" },
          assertedBy: { kind: "position", id: "position-2" },
          occurredAt: 5_000,
          commandId: "processing",
          payload: { generation: 2 },
        },
      ],
    });
  });

  it("records a person's processing ack after their receipt, with no generation", () => {
    const decided = deliveryOf(createdEvent(), handedOverIn(), ADA_RECEIPT).ackProcessing(
      ackProcessing({ caller: ADA }),
      ADA_READING,
      CONTEXT,
    );

    expect(decided).toMatchObject({
      ok: true,
      value: [{ type: "ProcessingAcked", assertedBy: { kind: "person", id: "ada" }, payload: {} }],
    });
    if (!decided.ok || decided.value[0] === undefined) throw new Error("Expected a processing ack");
    expect(Object.hasOwn(decided.value[0].payload, "generation")).toBe(false);
  });

  it.each([
    ["created", [createdEvent(TO_WORKER)]],
    ["handed over", [createdEvent(TO_WORKER), handedOverIn(2)]],
    ["receipt acked by an earlier session", [createdEvent(TO_WORKER), handedOverIn(1), workerReceipt(1)]],
  ])("refuses a delivery %s as delivery_receipt_not_acked", (_name, events: readonly DeliveryEvent[]) => {
    expect(deliveryOf(...events).ackProcessing(ackProcessing(), WORKER_READING, CONTEXT)).toEqual({
      ok: false,
      error: { code: "delivery_receipt_not_acked" },
    });
  });

  it("refuses a person's delivery with no receipt as delivery_receipt_not_acked", () => {
    expect(
      deliveryOf(createdEvent(), handedOverIn()).ackProcessing(ackProcessing({ caller: ADA }), ADA_READING, CONTEXT),
    ).toEqual({ ok: false, error: { code: "delivery_receipt_not_acked" } });
  });

  it("ends the delivery: every ack after it is delivery_processing_already_acked", () => {
    const processed = deliveryOf(...ACKED_BY_WORKER, workerProcessed(2));

    expect(processed.ackProcessing(ackProcessing(), WORKER_READING, CONTEXT)).toEqual({
      ok: false,
      error: { code: "delivery_processing_already_acked" },
    });
    expect(processed.ackReceipt(ackReceipt(), WORKER_READING, CONTEXT)).toEqual({
      ok: false,
      error: { code: "delivery_processing_already_acked" },
    });
  });

  it("refuses a later session's receipt on a delivery an earlier session processed", () => {
    const processed = deliveryOf(createdEvent(TO_WORKER), handedOverIn(1), workerReceipt(1), workerProcessed(1));

    expect(processed.ackReceipt(ackReceipt(), WORKER_READING, CONTEXT)).toEqual({
      ok: false,
      error: { code: "delivery_processing_already_acked" },
    });
  });

  it.each([
    ["never created", deliveryOf()],
    ["to another position", deliveryOf(createdEvent({ kind: "position", position: LEAD }), handedOverIn(2))],
  ])("refuses a delivery %s as delivery_unknown", (_name, delivery) => {
    expect(delivery.ackProcessing(ackProcessing(), WORKER_READING, CONTEXT)).toEqual({
      ok: false,
      error: { code: "delivery_unknown" },
    });
  });

  it("refuses the earlier session whose receipt is current as mailbox_session_not_current, once a later one is bound", () => {
    const earlier = ackProcessing({ caller: { ...WORKER_NOW, generation: 1 } });
    const acked = deliveryOf(createdEvent(TO_WORKER), handedOverIn(1), workerReceipt(1));

    expect(acked.ackProcessing(earlier, WORKER_READING, CONTEXT)).toEqual({
      ok: false,
      error: { code: "mailbox_session_not_current" },
    });
  });
});

describe("the delivery's fold over processing acks", () => {
  it("is processing acked, and a handover after it leaves it so", () => {
    const processed = { status: "processing_acked", ...createdEvent(TO_WORKER).payload };

    expect(deliveryOf(...ACKED_BY_WORKER, workerProcessed(2)).state).toEqual(processed);
    expect(deliveryOf(...ACKED_BY_WORKER, workerProcessed(2), handedOverIn(3)).state).toEqual(processed);
  });

  it.each([
    ["absent", []],
    ["created", [createdEvent(TO_WORKER)]],
    ["handed_over", [createdEvent(TO_WORKER), handedOverIn(2)]],
    ["processing_acked", [...ACKED_BY_WORKER, workerProcessed(2)]],
  ])("throws on a processing ack of a delivery %s", (status, before: readonly DeliveryEvent[]) => {
    expect(() => deliveryOf(...before, workerProcessed(2))).toThrow(
      `ProcessingAcked cannot follow a delivery that is ${status}, in delivery/delivery-1 at stream version ${before.length + 1}`,
    );
  });

  it("throws on a processing ack from another session than the receipt's", () => {
    expect(() => deliveryOf(...ACKED_BY_WORKER, workerProcessed(3))).toThrow(
      "ProcessingAcked from another session than the receipt's, in delivery/delivery-1 at stream version 4",
    );
  });

  it("throws on a receipt after a processing ack", () => {
    expect(() => deliveryOf(...ACKED_BY_WORKER, workerProcessed(2), workerReceipt(3))).toThrow(
      "ReceiptAcked cannot follow a delivery that is processing_acked, in delivery/delivery-1 at stream version 5",
    );
  });

  it("throws on a processing ack with no generation on a position's delivery", () => {
    const personal: DeliveryEvent = {
      type: "ProcessingAcked",
      v: 2,
      stream: { kind: "delivery", id: DELIVERY },
      assertedBy: { kind: "person", id: "ada" },
      occurredAt: made(instant(8_000)),
      commandId: command("processing-ada"),
      payload: {},
    };

    expect(() => deliveryOf(...ACKED_BY_WORKER, personal)).toThrow(
      "ProcessingAcked by a session of another kind than its delivery's recipient",
    );
  });
});

/** A delivery for one session of the worker: generation 2, its current one, unless another is named (#360). */
function toWorkerSession(generation = 2): CreateDelivery["recipient"] {
  return { kind: "session", position: WORKER, generation };
}

describe("a delivery for one session of a position", () => {
  it("is created with the session as its recipient, which a load reads back", () => {
    const creation = createdEvent(toWorkerSession());

    expect(creation.payload.recipient).toEqual({ kind: "session", position: "position-2", generation: 2 });
    expect(deliveryOf(creation).state).toMatchObject({ status: "created", recipient: toWorkerSession() });
  });

  it("is handed over to that session, which is its position's current one", () => {
    const decided = deliveryOf(createdEvent(toWorkerSession())).handOver(handOver(), WORKER_READING, CONTEXT);

    expect(decided).toMatchObject({ ok: true, value: [{ type: "DeliveryHandedOver", payload: { generation: 2 } }] });
  });

  it("is refused to a later session of its position as delivery_unknown, as if there were none", () => {
    expect(deliveryOf(createdEvent(toWorkerSession(1))).handOver(handOver(), WORKER_READING, CONTEXT)).toEqual({
      ok: false,
      error: { code: "delivery_unknown" },
    });
  });

  it.each([
    ["a session of another position", { kind: "session", position: LEAD, generation: 2 } as const],
    ["a later session than the caller", toWorkerSession(3)],
  ])("is refused to the caller when it is for %s, as delivery_unknown", (_name, recipient) => {
    expect(deliveryOf(createdEvent(recipient)).handOver(handOver(), WORKER_READING, CONTEXT)).toEqual({
      ok: false,
      error: { code: "delivery_unknown" },
    });
  });

  it("is refused to a person as delivery_unknown", () => {
    expect(
      deliveryOf(createdEvent(toWorkerSession())).handOver(handOver({ caller: ADA }), ADA_READING, CONTEXT),
    ).toEqual({ ok: false, error: { code: "delivery_unknown" } });
  });

  it("takes that session's receipt and processing acks, each with its generation", () => {
    const receipt = deliveryOf(createdEvent(toWorkerSession()), handedOverIn(2)).ackReceipt(
      ackReceipt(),
      WORKER_READING,
      CONTEXT,
    );
    expect(receipt).toMatchObject({ ok: true, value: [{ type: "ReceiptAcked", payload: { generation: 2 } }] });

    const processed = deliveryOf(createdEvent(toWorkerSession()), handedOverIn(2), workerReceipt(2)).ackProcessing(
      ackProcessing(),
      WORKER_READING,
      CONTEXT,
    );
    expect(processed).toMatchObject({ ok: true, value: [{ type: "ProcessingAcked", payload: { generation: 2 } }] });
  });

  it("refuses an ack from a later session of its position as delivery_unknown", () => {
    const creation = createdEvent(toWorkerSession(1));

    expect(deliveryOf(creation, handedOverIn(1)).ackReceipt(ackReceipt(), WORKER_READING, CONTEXT)).toEqual({
      ok: false,
      error: { code: "delivery_unknown" },
    });
    expect(
      deliveryOf(creation, handedOverIn(1), workerReceipt(1)).ackProcessing(ackProcessing(), WORKER_READING, CONTEXT),
    ).toEqual({ ok: false, error: { code: "delivery_unknown" } });
  });

  it.each([
    ["another session's generation", workerReceipt(1), "by another session than"],
    ["no generation", ADA_RECEIPT, "by a session of another kind than"],
  ])("throws, in the fold, on a receipt with %s", (_name, receipt, says) => {
    expect(() => deliveryOf(createdEvent(toWorkerSession()), handedOverIn(2), receipt)).toThrow(
      `ReceiptAcked ${says} its delivery's recipient, in delivery/delivery-1 at stream version 3`,
    );
  });

  it("throws, in the fold, on a processing ack from another session than its own", () => {
    expect(() =>
      deliveryOf(createdEvent(toWorkerSession(1)), handedOverIn(1), workerReceipt(1), workerProcessed(2)),
    ).toThrow(
      "ProcessingAcked by another session than its delivery's recipient, in delivery/delivery-1 at stream version 4",
    );
  });
});

/** One thing that happens to a delivery: a handover, an ack, or, for a position, a later session bound. */
type Step =
  | { readonly kind: "handover" }
  | { readonly kind: "receipt" }
  | { readonly kind: "processing" }
  | { readonly kind: "rebind" };

const STEPS = fc.array(
  fc.oneof(
    fc.constant({ kind: "handover" } as const),
    fc.constant({ kind: "receipt" } as const),
    fc.constant({ kind: "processing" } as const),
    fc.constant({ kind: "rebind" } as const),
  ),
  { maxLength: 12 },
);

/**
 * A delivery's life as the rules in the design read it, kept apart from the
 * model: which steps would be recorded, the events they record, and the
 * state they leave. A handover is recorded when the delivery is not
 * processed and the session asking was not the last given it (#417); a
 * receipt needs a handover, no processing ack, and no receipt from the same session; a
 * processing ack needs the current session's receipt and none before it.
 */
function lifeOf(to: "position" | "person", steps: readonly Step[]) {
  let generation = 1;
  let given: number | "person" | undefined;
  let receipt: number | "person" | undefined;
  let processed = false;
  const session = (): { readonly generation?: number } => (to === "position" ? { generation } : {});
  const by = to === "position" ? ({ kind: "position", id: WORKER } as const) : ({ kind: "person", id: "ada" } as const);
  const events: DeliveryEvent[] = [];
  const recorded: boolean[] = [];
  for (const [index, step] of steps.entries()) {
    const envelope = {
      stream: { kind: "delivery", id: DELIVERY },
      occurredAt: made(instant(6_000 + index)),
      commandId: command(`step-${index}`),
    };
    const current = to === "position" ? generation : "person";
    switch (step.kind) {
      case "rebind":
        if (to === "position") generation += 1;
        recorded.push(false);
        continue;
      case "handover": {
        const adds = !processed && given !== current;
        if (adds) {
          events.push({
            ...envelope,
            type: "DeliveryHandedOver",
            v: 2,
            assertedBy: { kind: "control_plane" },
            payload: { route: "fetch", ...session() },
          });
          given = current;
        }
        recorded.push(adds);
        continue;
      }
      case "receipt": {
        const allowed = given !== undefined && !processed && receipt !== current;
        if (allowed) {
          events.push({ ...envelope, type: "ReceiptAcked", v: 1, assertedBy: by, payload: session() });
          receipt = current;
        }
        recorded.push(allowed);
        continue;
      }
      case "processing": {
        const allowed = !processed && receipt === current;
        if (allowed) {
          events.push({ ...envelope, type: "ProcessingAcked", v: 2, assertedBy: by, payload: session() });
          processed = true;
        }
        recorded.push(allowed);
        continue;
      }
      default:
        unreachable(step);
    }
  }
  const created = createdEvent(to === "position" ? TO_WORKER : CREATE.recipient);
  const receiptPayload = receipt === undefined || receipt === "person" ? {} : { generation: receipt };
  const handedOverTo = given === undefined || given === "person" ? {} : { generation: given };
  const state = processed
    ? { status: "processing_acked", ...created.payload }
    : receipt !== undefined
      ? { status: "receipt_acked", ...created.payload, receipt: receiptPayload, handedOverTo }
      : given !== undefined
        ? { status: "handed_over", ...created.payload, handedOverTo }
        : { status: "created", ...created.payload };
  return { created, events, recorded, state, generation };
}

describe("the delivery's fold over its whole life", () => {
  it("gives the state the rules give for any order of handovers, acks and later sessions", () => {
    fc.assert(
      fc.property(fc.constantFrom<"position" | "person">("position", "person"), STEPS, (to, steps) => {
        const life = lifeOf(to, steps);

        expect(deliveryOf(life.created, ...life.events).state).toEqual(life.state);
      }),
    );
  });

  it("decides each ack as the rules do, step by step, and records what they record", () => {
    fc.assert(
      fc.property(fc.constantFrom<"position" | "person">("position", "person"), STEPS, (to, steps) => {
        const life = lifeOf(to, steps);
        const events: DeliveryEvent[] = [life.created];
        let generation = 1;
        steps.forEach((step, index) => {
          const caller: MailboxCaller = to === "position" ? { kind: "position", position: WORKER, generation } : ADA;
          const reading: CallerReading =
            to === "position"
              ? {
                  kind: "position",
                  position: positionOf(
                    created(WORKER, "worker"),
                    ...Array.from({ length: generation }, (_, each) => bound(WORKER, each + 1)),
                  ),
                }
              : ADA_READING;
          const context = { now: made(instant(6_000 + index)), newId: () => "unused" };
          const ack = { commandId: command(`step-${index}`), delivery: DELIVERY, topology: BUILD, caller };
          const delivery = deliveryOf(...events);
          const decided =
            step.kind === "handover"
              ? delivery.handOver({ ...ack, route: "fetch" }, reading, context)
              : step.kind === "receipt"
                ? delivery.ackReceipt(ack, reading, context)
                : step.kind === "processing"
                  ? delivery.ackProcessing(ack, reading, context)
                  : undefined;
          if (step.kind === "rebind") {
            if (to === "position") generation += 1;
            return;
          }
          // A handover that adds no fact is decided, with no event, so what counts is whether one was recorded.
          expect(decided?.ok === true && decided.value.length > 0).toBe(life.recorded[index]);
          if (decided?.ok) events.push(...decided.value);
        });

        expect(events.slice(1)).toEqual(life.events);
      }),
    );
  });
});

/** The control plane's return of the worker's delivery, as the drain's end would record it, with what it says changed by `changes`. */
function returned(
  reason: ReturnReason,
  changes: Partial<Extract<DeliveryEvent, { readonly type: "DeliveryReturned" }>["payload"]> = {},
): DeliveryEvent {
  const { sender, message, kind } = createdEvent(TO_WORKER).payload;
  return {
    type: "DeliveryReturned",
    v: 4,
    stream: { kind: "delivery", id: DELIVERY },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(9_000)),
    commandId: command(`return-${reason}`),
    payload: { sender, recipient: { ...TO_WORKER, reason }, message, kind, ...changes },
  };
}

/** The control plane's return of one session's delivery, as that session's end would record it. */
function sessionReturned(
  recipient: Extract<ReturnedRecipient, { readonly kind: "session" }>,
  generation = recipient.generation,
): DeliveryEvent {
  const { sender, message, kind } = createdEvent(toWorkerSession(generation)).payload;
  return {
    type: "DeliveryReturned",
    v: 4,
    stream: { kind: "delivery", id: DELIVERY },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(9_000)),
    commandId: command(`return-${recipient.reason}`),
    payload: { sender, recipient, message, kind },
  };
}

const REASONS: readonly ReturnReason[] = Object.values(RETURN_REASONS);
const SESSION_REASONS: readonly SessionReturnReason[] = Object.values(SESSION_RETURN_REASONS);

describe("a stored DeliveryReturned", () => {
  const stored = (v: number, payload: unknown) => Delivery.events.safeParse({ type: "DeliveryReturned", v, payload });
  const event = returned("hand_over");
  if (event.type !== "DeliveryReturned") throw new Error("Expected a return");
  const { payload } = event;
  const { sender, message, kind } = payload;
  /** A return as version 1 or 2 recorded it: a position's, with the reason beside the recipient. */
  const older = (reason: string) => ({ sender, recipient: TO_WORKER, message, kind, reason });
  const toSession = (changes: Record<string, unknown> = {}) => ({
    ...payload,
    recipient: {
      kind: "session",
      position: WORKER,
      generation: 2,
      reason: "session_replaced",
      taken: false,
      ...changes,
    },
  });

  it.each(["hand_over", "owner_ended", "drain_expired", "replaced"])(
    "reads a group's position at version 4 only, taken or not, with reason %s",
    (reason) => {
      for (const taken of [true, false]) {
        const written = toSession({ kind: "group_position", reason, taken });
        expect(stored(4, written)).toEqual({
          success: true,
          data: { type: "DeliveryReturned", v: 4, payload: written },
        });
        expect(stored(3, written).success).toBe(false);
      }
    },
  );

  it("reads a named session’s replacement with its whole position only at version 4", () => {
    for (const taken of [true, false]) {
      const written = toSession({ reason: "replaced", taken });
      expect(stored(3, written).success).toBe(false);
      expect(stored(4, written)).toEqual({ success: true, data: { type: "DeliveryReturned", v: 4, payload: written } });
    }
  });

  it("reads collection expiry at version 4 only, for all three recipients before receipt", () => {
    const reason = "collection_expired";
    for (const written of [
      { ...payload, recipient: { ...TO_WORKER, reason } },
      toSession({ reason }),
      toSession({ kind: "group_position", reason }),
    ]) {
      expect(stored(4, written)).toEqual({ success: true, data: { type: "DeliveryReturned", v: 4, payload: written } });
      expect(stored(3, written).success).toBe(false);
    }
  });

  it.each([
    { reason: "session_replaced" },
    { reason: "no_session" },
    { generation: 0 },
    { generation: 1.5 },
    { generation: undefined },
    { taken: undefined },
    { extra: true },
    { reason: "collection_expired", taken: true },
  ])("refuses a group's return with %j", (changes) => {
    expect(stored(4, toSession({ kind: "group_position", reason: "replaced", ...changes })).success).toBe(false);
  });

  it("refuses a numbered position's replacement and a session's expiry after receipt", () => {
    expect(stored(4, { ...payload, recipient: { ...TO_WORKER, reason: "replaced" } }).success).toBe(false);
    expect(stored(4, toSession({ reason: "collection_expired", taken: true })).success).toBe(false);
  });

  it("returns uncollected group mail before handover or after a later binding, never before the last handover", () => {
    const creation = createdEvent(TO_WORKER);
    const recipient = {
      kind: "group_position",
      position: WORKER,
      generation: 2,
      reason: "collection_expired",
      taken: false,
    } as const;
    const back = { ...event, v: 4, payload: { ...payload, recipient } } as const;
    expect(deliveryOf(creation, back).state).toMatchObject({ status: "returned", returned: recipient });
    expect(deliveryOf(creation, handedOverIn(1), back).state).toMatchObject({
      status: "returned",
      returned: recipient,
    });
    expect(() => deliveryOf(creation, handedOverIn(3), back)).toThrow(/otherwise than/);
    expect(() => deliveryOf(creation, handedOverIn(2), workerReceipt(2), back)).toThrow(/otherwise than/);
  });

  it("checks a group's return against the addressee and receipt, including its generation", () => {
    const group = { kind: "group_position", position: WORKER, generation: 2, reason: "replaced", taken: true } as const;
    const creation = createdEvent(TO_WORKER);
    const life = [creation, handedOverIn(2), workerReceipt(2)];
    const back = { ...event, v: 4, payload: { ...payload, recipient: group } } as const;
    expect(deliveryOf(...life, back).state).toMatchObject({ status: "returned", returned: group });
    expect(() => deliveryOf(creation, back)).toThrow(/otherwise than/);
    expect(() => deliveryOf(creation, handedOverIn(2), workerReceipt(3), back)).toThrow(/otherwise than/);
    expect(deliveryOf(creation, handedOverIn(1), workerReceipt(1), back).state).toMatchObject({ returned: group });
    expect(() => deliveryOf(createdEvent(toWorkerSession()), handedOverIn(2), workerReceipt(2), back)).toThrow(
      /otherwise than/,
    );
    for (const changes of [{ generation: 1 }, { taken: false }]) {
      expect(() =>
        deliveryOf(...life, { ...back, payload: { ...payload, recipient: { ...group, ...changes } } }),
      ).toThrow(/otherwise than/);
    }
  });

  it.each(REASONS)("reads version 3 unchanged at version 4, with a position's reason %s", (reason) => {
    const written = { ...payload, recipient: { ...TO_WORKER, reason } };

    expect(stored(3, written)).toEqual({ success: true, data: { type: "DeliveryReturned", v: 4, payload: written } });
    expect(stored(4, written)).toEqual(stored(3, written));
  });

  it.each(SESSION_REASONS)("reads version 3 unchanged at version 4, with one session's reason %s", (reason) => {
    for (const taken of [false, true]) {
      const written = toSession({ reason, taken });

      expect(stored(3, written)).toEqual({ success: true, data: { type: "DeliveryReturned", v: 4, payload: written } });
      expect(stored(4, written)).toEqual(stored(3, written));
    }
  });

  it.each(REASONS)(
    "reads a version 2 return with the reason %s as version 4, the reason under its recipient",
    (reason) => {
      const read = stored(2, older(reason));

      expect(read).toEqual({
        success: true,
        data: { type: "DeliveryReturned", v: 4, payload: { ...payload, recipient: { ...TO_WORKER, reason } } },
      });
      expect(read.success && read.data.type === "DeliveryReturned" && Object.keys(read.data.payload)).toEqual(
        Object.keys(payload),
      );
      expect(read.success && read.data.type === "DeliveryReturned" && Object.keys(read.data.payload.recipient)).toEqual(
        ["kind", "position", "reason"],
      );
    },
  );

  it.each(Object.values(RETURN_REASONS_V1))(
    "reads a version 1 return with the reason %s as version 4, through version 2",
    (reason) => {
      expect(stored(1, older(reason))).toEqual({
        success: true,
        data: { type: "DeliveryReturned", v: 4, payload: { ...payload, recipient: { ...TO_WORKER, reason } } },
      });
    },
  );

  it("refuses drain_expired at version 1, which gave no such reason, so the upcaster never makes one", () => {
    expect(stored(1, older("drain_expired")).success).toBe(false);
    expect(stored(2, older("drain_expired")).success).toBe(true);
  });

  it("refuses a version it does not know", () => {
    expect(stored(5, payload).success).toBe(false);
  });

  it.each([
    ["a person as its recipient", { ...older("hand_over"), recipient: { kind: "person", person: "ada" } }],
    ["one session as its recipient", { ...older("hand_over"), recipient: toSession().recipient }],
    ["a reason it does not know", older("drain_ended")],
    ["a reason only a session's end gives", older("session_replaced")],
    ["a key it does not know", { ...older("hand_over"), receiptAcked: false }],
    ["no reason", { sender, recipient: TO_WORKER, message, kind }],
  ])("is refused with %s, at version 1 or 2", (_case, refused) => {
    expect(stored(1, refused).success).toBe(false);
    expect(stored(2, refused).success).toBe(false);
  });

  it.each([
    [
      "a position's reason beside its recipient",
      { ...older("hand_over"), recipient: { ...TO_WORKER, reason: "hand_over" } },
    ],
    ["a position's recipient with no reason", { ...payload, recipient: TO_WORKER }],
    [
      "a position's recipient with a reason only a session's end gives",
      { ...payload, recipient: { ...TO_WORKER, reason: "session_replaced" } },
    ],
    [
      "a position's recipient that says it was taken",
      { ...payload, recipient: { ...TO_WORKER, reason: "hand_over", taken: false } },
    ],
    ["a session's recipient whose position had none bound", toSession({ reason: "no_session" })],
    [
      "a session's recipient with no word of whether it was taken",
      { ...payload, recipient: { kind: "session", position: WORKER, generation: 2, reason: "hand_over" } },
    ],
    [
      "a session's recipient with no generation",
      { ...payload, recipient: { kind: "session", position: WORKER, reason: "hand_over", taken: false } },
    ],
    ["a session's recipient of generation 0", toSession({ generation: 0 })],
    ["a person as its recipient", { ...payload, recipient: { kind: "person", person: "ada", reason: "hand_over" } }],
  ])("is refused at versions 3 and 4 with %s", (_case, refused) => {
    expect(stored(3, refused).success).toBe(false);
    expect(stored(4, refused).success).toBe(false);
  });
});

describe("the delivery's fold over returns", () => {
  it.each(REASONS)("is returned, with the reason %s, from created or handed over", (reason) => {
    const creation = createdEvent(TO_WORKER);

    expect(deliveryOf(creation, returned(reason)).state).toEqual({
      status: "returned",
      ...creation.payload,
      returned: { ...TO_WORKER, reason },
    });
    expect(deliveryOf(creation, handedOverIn(1), handedOverIn(2), returned(reason)).state).toEqual({
      status: "returned",
      ...creation.payload,
      returned: { ...TO_WORKER, reason },
    });
  });

  it.each([
    ["absent", []],
    ["receipt_acked", ACKED_BY_WORKER],
    ["processing_acked", [...ACKED_BY_WORKER, workerProcessed(2)]],
    ["returned", [createdEvent(TO_WORKER), returned("no_session")]],
  ])("throws on a return of a delivery %s", (status, before: readonly DeliveryEvent[]) => {
    expect(() => deliveryOf(...before, returned("owner_ended"))).toThrow(
      `DeliveryReturned cannot follow a delivery that is ${status}, in delivery/delivery-1 at stream version ${before.length + 1}`,
    );
  });

  it("throws on a return of a delivery an earlier session acked receipt of: mail any session said it had is collected", () => {
    const earlier = [createdEvent(TO_WORKER), handedOverIn(1), workerReceipt(1), handedOverIn(2)];

    expect(() => deliveryOf(...earlier, returned("hand_over"))).toThrow(
      "DeliveryReturned cannot follow a delivery that is receipt_acked, in delivery/delivery-1 at stream version 5",
    );
  });

  it("throws on a return of a delivery in a person's mailbox", () => {
    expect(() => deliveryOf(createdEvent(), returned("owner_ended"))).toThrow(
      "DeliveryReturned of a delivery in a person's mailbox, in delivery/delivery-1 at stream version 2",
    );
  });

  it.each(SESSION_REASONS)(
    "is returned from one session's mailbox, with the reason %s, created, handed over or acked by it",
    (reason) => {
      const creation = createdEvent(toWorkerSession());
      const lives: readonly (readonly [readonly DeliveryEvent[], boolean])[] = [
        [[], false],
        [[handedOverIn(2)], false],
        [[handedOverIn(2), workerReceipt(2)], true],
      ];
      for (const [life, taken] of lives) {
        const recipient = { kind: "session", position: WORKER, generation: 2, reason, taken } as const;

        expect(deliveryOf(creation, ...life, sessionReturned(recipient)).state).toEqual({
          status: "returned",
          ...creation.payload,
          returned: recipient,
        });
      }
    },
  );

  it.each([
    ["says a session took what it never acked", [], { taken: true }],
    ["says a session did not take what it acked", [handedOverIn(2), workerReceipt(2)], { taken: false }],
    ["names another session", [], { generation: 3 }],
    ["names its recipient as a position", [], { kind: "position" }],
  ] as const)("throws on a return of one session's delivery that %s", (_case, life, changes) => {
    const recipient = { kind: "session", position: WORKER, generation: 2, reason: "hand_over", taken: false } as const;
    const event = sessionReturned(recipient, 2);
    if (event.type !== "DeliveryReturned") throw new Error("Expected a return");
    const { kind: _kind, generation: _generation, taken: _taken, ...rest } = recipient;
    const changed = "kind" in changes ? { ...rest, kind: "position" as const } : { ...recipient, ...changes };

    expect(() =>
      deliveryOf(createdEvent(toWorkerSession()), ...life, {
        ...event,
        payload: { ...event.payload, recipient: changed },
      }),
    ).toThrow(
      `DeliveryReturned names its recipient otherwise than the delivery's state, in delivery/delivery-1 at stream version ${life.length + 2}`,
    );
  });

  it("throws on a return of one session's delivery it was done with", () => {
    const recipient = { kind: "session", position: WORKER, generation: 2, reason: "hand_over", taken: true } as const;
    const life = [handedOverIn(2), workerReceipt(2), workerProcessed(2)];

    expect(() => deliveryOf(createdEvent(toWorkerSession()), ...life, sessionReturned(recipient))).toThrow(
      "DeliveryReturned cannot follow a delivery that is processing_acked, in delivery/delivery-1 at stream version 5",
    );
  });

  it.each([
    ["sender", { sender: { kind: "position", position: WORKER, generation: 3 } }],
    ["sender's generation", { sender: { kind: "position", position: LEAD, generation: 4 } }],
    ["sender's kind", { sender: { kind: "person", person: "ada" } }],
    ["recipient", { recipient: { kind: "position", position: LEAD, reason: "hand_over" } }],
    ["message", { message: made(messageId("message-2")) }],
    ["kind", { kind: "direct" }],
  ] as const)("throws on a return that names another %s than the delivery's creation", (_field, changes) => {
    expect(() => deliveryOf(createdEvent(TO_WORKER), returned("hand_over", changes))).toThrow(
      "DeliveryReturned names another message than the delivery's creation, in delivery/delivery-1 at stream version 2",
    );
  });

  it.each([
    ["DeliveryHandedOver", handedOverIn(2)],
    ["ReceiptAcked", workerReceipt(2)],
    ["ProcessingAcked", workerProcessed(2)],
    ["DeliveryCreated", createdEvent(TO_WORKER)],
  ])("throws on %s after a return: a return ends the delivery", (type, after) => {
    expect(() => deliveryOf(createdEvent(TO_WORKER), handedOverIn(2), returned("hand_over"), after)).toThrow(
      `${type} cannot follow a delivery that is returned, in delivery/delivery-1 at stream version 4`,
    );
  });

  it("returns any life of a position's delivery no session acked receipt of, and refuses every other", () => {
    fc.assert(
      fc.property(STEPS, fc.constantFrom(...REASONS), (steps, reason) => {
        const life = lifeOf("position", steps);
        const { status } = life.state;
        if (status === "created" || status === "handed_over") {
          // The returned state keeps the creation alone, not the session last given it.
          expect(deliveryOf(life.created, ...life.events, returned(reason)).state).toEqual({
            ...life.created.payload,
            status: "returned",
            returned: { ...TO_WORKER, reason },
          });
        } else {
          expect(() => deliveryOf(life.created, ...life.events, returned(reason))).toThrow(
            `DeliveryReturned cannot follow a delivery that is ${status}`,
          );
        }
      }),
    );
  });
});

describe("deciding on a returned delivery", () => {
  const RETURNED = [createdEvent(TO_WORKER), handedOverIn(2), returned("hand_over")];

  it("refuses to create it again as delivery_already_created", () => {
    expect(deliveryOf(...RETURNED).create(CREATE, CONTEXT)).toEqual({
      ok: false,
      error: { code: "delivery_already_created" },
    });
  });

  // A position's mail is returned only once the position retires, and its
  // sessions are refused before the delivery is looked at, so a recipient
  // that reaches a returned delivery is a bug.
  it("throws on a handover, a receipt or a processing ack by a recipient that was let call", () => {
    const delivery = deliveryOf(...RETURNED);

    expect(() => delivery.handOver(handOver(), WORKER_READING, CONTEXT)).toThrow(
      "was returned, but its recipient was let call",
    );
    expect(() => delivery.ackReceipt(ackReceipt(), WORKER_READING, CONTEXT)).toThrow("was returned");
    expect(() => delivery.ackProcessing(ackProcessing(), WORKER_READING, CONTEXT)).toThrow("was returned");
  });

  // One session's mail is returned only once that session ends, by a later
  // binding or its position's drain, and a session that ended is refused
  // before the delivery is looked at; so the session it was for reaching it
  // is a bug too. The reading's current session is the delivery's own here,
  // so only the model's own check stands between the call and the return.
  it.each(SESSION_REASONS)(
    "throws on a handover, a receipt or a processing ack by the session its %s return was for, let call",
    (reason) => {
      const delivery = deliveryOf(
        createdEvent(toWorkerSession(2)),
        handedOverIn(2),
        sessionReturned({ kind: "session", position: WORKER, generation: 2, reason, taken: false }),
      );

      expect(() => delivery.handOver(handOver(), WORKER_READING, CONTEXT)).toThrow(
        "was returned, but its recipient was let call",
      );
      expect(() => delivery.ackReceipt(ackReceipt(), WORKER_READING, CONTEXT)).toThrow("was returned");
      expect(() => delivery.ackProcessing(ackProcessing(), WORKER_READING, CONTEXT)).toThrow("was returned");
    },
  );

  it("still refuses another caller as delivery_unknown, before it looks at the return", () => {
    const delivery = deliveryOf(...RETURNED);

    expect(delivery.handOver(handOver({ caller: ADA }), ADA_READING, CONTEXT)).toEqual({
      ok: false,
      error: { code: "delivery_unknown" },
    });
  });
});

function returnTo(overrides: Partial<ReturnDelivery> = {}): ReturnDelivery {
  return { commandId: command("return-1"), delivery: DELIVERY, position: WORKER, reason: "hand_over", ...overrides };
}

describe("returning a delivery", () => {
  it("returns a group's position mail against the last generation, including an earlier receipt", () => {
    const before = [createdEvent(TO_WORKER), handedOverIn(2), workerReceipt(2)];
    const model = deliveryOf(...before);
    const decision = model.returnToSender(returnTo({ groupGeneration: 3, reason: "owner_ended" }), CONTEXT);
    if (!decision.ok) throw new Error("Expected the group's return");
    const returned = { kind: "group_position", position: WORKER, generation: 3, taken: true, reason: "owner_ended" };
    expect(deliveryOf(...before, ...decision.value).state).toMatchObject({ status: "returned", returned });
    expect(() => model.returnToSender(returnTo({ groupGeneration: 1 }), CONTEXT)).toThrow("later session");
    for (const reason of ["session_replaced", "no_session"] as const)
      expect(() => model.returnToSender(returnTo({ groupGeneration: 2, reason }), CONTEXT)).toThrow(
        "cannot leave a group",
      );
    expect(() => model.returnToSender(returnTo({ reason: "replaced" }), CONTEXT)).toThrow("no group generation");
  });

  it.each(REASONS)("returns one no session collected, created or handed over, with the reason %s", (reason) => {
    for (const before of [[createdEvent(TO_WORKER)], [createdEvent(TO_WORKER), handedOverIn(1), handedOverIn(2)]]) {
      const decided = deliveryOf(...before).returnToSender(returnTo({ reason }), CONTEXT);
      const { sender, message, kind } = createdEvent(TO_WORKER).payload;

      expect(decided).toEqual({
        ok: true,
        value: [
          {
            type: "DeliveryReturned",
            v: 4,
            stream: { kind: "delivery", id: DELIVERY },
            assertedBy: { kind: "control_plane" },
            occurredAt: CONTEXT.now,
            commandId: command("return-1"),
            payload: { sender, recipient: { ...TO_WORKER, reason }, message, kind },
          },
        ],
      });
      if (!decided.ok) throw new Error("Expected a return");
      expect(deliveryOf(...before, ...decided.value).state).toMatchObject({
        status: "returned",
        returned: { ...TO_WORKER, reason },
      });
    }
  });

  it("returns a delivery a person sent to the person, as its creation recorded them", () => {
    const decided = Delivery.fromEvents([]).create(
      { ...CREATE, recipient: TO_WORKER, sender: { kind: "person", person: "ada" } },
      CONTEXT,
    );
    if (!decided.ok) throw new Error("Expected a delivery");
    const returning = deliveryOf(...decided.value).returnToSender(returnTo(), CONTEXT);

    expect(returning.ok && returning.value[0]?.payload).toMatchObject({ sender: { kind: "person", person: "ada" } });
  });

  it("refuses a delivery returned already as delivery_already_returned", () => {
    expect(deliveryOf(createdEvent(TO_WORKER), returned("owner_ended")).returnToSender(returnTo(), CONTEXT)).toEqual({
      ok: false,
      error: { code: "delivery_already_returned" },
    });
  });

  it.each([
    ["never created", [], "was never created"],
    ["a session acked receipt of", ACKED_BY_WORKER, "a session acked receipt of it"],
    ["a session acked processing of", [...ACKED_BY_WORKER, workerProcessed(2)], "a session acked receipt of it"],
    [
      "an earlier session acked receipt of",
      [createdEvent(TO_WORKER), handedOverIn(1), workerReceipt(1), handedOverIn(2)],
      "a session acked receipt of it",
    ],
    ["in a person's mailbox", [createdEvent()], "from another mailbox than position position-2's"],
    [
      "in another position's mailbox",
      [createdEvent({ kind: "position", position: LEAD })],
      "from another mailbox than position position-2's",
    ],
  ])("throws on a delivery %s: the operation names only uncollected mail of the position", (_case, before, message) => {
    expect(() => deliveryOf(...before).returnToSender(returnTo(), CONTEXT)).toThrow(message);
  });

  it.each(SESSION_REASONS)(
    "returns one session's delivery with the reason %s, saying whether that session acked receipt",
    (reason) => {
      const lives: readonly (readonly [readonly DeliveryEvent[], boolean])[] = [
        [[], false],
        [[handedOverIn(2)], false],
        [[handedOverIn(2), workerReceipt(2)], true],
      ];
      for (const [life, taken] of lives) {
        const before = [createdEvent(toWorkerSession()), ...life];
        const decided = deliveryOf(...before).returnToSender(returnTo({ reason }), CONTEXT);
        if (!decided.ok) throw new Error("Expected a return");

        expect(decided.value).toMatchObject([
          {
            type: "DeliveryReturned",
            v: 4,
            payload: { recipient: { kind: "session", position: WORKER, generation: 2, reason, taken } },
          },
        ]);
        expect(deliveryOf(...before, ...decided.value).state).toMatchObject({
          status: "returned",
          returned: { kind: "session", position: WORKER, generation: 2, reason, taken },
        });
      }
    },
  );

  it.each([
    [
      "one session's delivery as its position's with none bound",
      toWorkerSession(),
      "no_session",
      "returned as a position's with none bound",
    ],
    [
      "a position's delivery as its session's replacement",
      TO_WORKER,
      "session_replaced",
      "returned as its session's replacement",
    ],
  ] as const)("throws on a return of %s", (_case, recipient, reason, message) => {
    expect(() => deliveryOf(createdEvent(recipient)).returnToSender(returnTo({ reason }), CONTEXT)).toThrow(message);
  });

  it("throws on a return of one session's delivery it was done with", () => {
    const before = [createdEvent(toWorkerSession()), handedOverIn(2), workerReceipt(2), workerProcessed(2)];

    expect(() => deliveryOf(...before).returnToSender(returnTo(), CONTEXT)).toThrow("a session acked receipt of it");
  });

  it("decides a return for any life of a position's delivery exactly when its fold accepts one", () => {
    fc.assert(
      fc.property(STEPS, fc.constantFrom(...REASONS), (steps, reason) => {
        const life = lifeOf("position", steps);
        const delivery = deliveryOf(life.created, ...life.events);
        const { status } = life.state;
        if (status === "created" || status === "handed_over") {
          const decided = delivery.returnToSender(returnTo({ reason }), CONTEXT);
          if (!decided.ok) throw new Error("Expected a return");
          expect(deliveryOf(life.created, ...life.events, ...decided.value).state).toMatchObject({
            status: "returned",
            returned: { ...TO_WORKER, reason },
          });
        } else {
          expect(() => delivery.returnToSender(returnTo({ reason }), CONTEXT)).toThrow("a session acked receipt of it");
        }
      }),
    );
  });
});

describe("a return of a delivery a person sent", () => {
  const FROM_ADA = {
    ...CREATE,
    recipient: TO_WORKER,
    sender: { kind: "person", person: "ada" },
  } as const;

  function sentByAda(): DeliveryEvent {
    const decided = Delivery.fromEvents([]).create(FROM_ADA, CONTEXT);
    if (!decided.ok || decided.value[0] === undefined) throw new Error("Expected a delivery");
    return decided.value[0];
  }

  it("names the person as the creation recorded them", () => {
    const { state } = deliveryOf(sentByAda(), returned("owner_ended", { sender: { kind: "person", person: "ada" } }));

    expect(state).toMatchObject({ status: "returned", sender: { kind: "person", person: "ada" } });
  });

  it.each([
    ["another person", { kind: "person", person: "bea" }],
    ["a position", { kind: "position", position: LEAD, generation: 3 }],
  ] as const)("throws on a return that names %s", (_who, sender) => {
    expect(() => deliveryOf(sentByAda(), returned("owner_ended", { sender }))).toThrow(
      "DeliveryReturned names another message than the delivery's creation",
    );
  });
});

it.each([TO_WORKER, { kind: "session", position: WORKER, generation: 2 } as const])(
  "enforces collectBy on a $kind until the first receipt",
  (recipient) => {
    const created = createdEvent(recipient);
    const later = { ...CONTEXT, now: made(instant(CONTEXT.now + 1)) };
    const limited = { ...created, v: 4, payload: { ...created.payload, collectBy: CONTEXT.now } } as const;
    const plain = deliveryOf(created);
    const timed = deliveryOf(limited);
    const handed = deliveryOf(limited, handedOverIn(2));
    const original = deliveryOf(created, handedOverIn(2));
    expect(handed.state).toMatchObject({ collectBy: CONTEXT.now });
    const expired = { ok: false, error: { code: "delivery_collection_expired" } };
    expect(timed.handOver(handOver(), WORKER_READING, CONTEXT)).toEqual(
      plain.handOver(handOver(), WORKER_READING, CONTEXT),
    );
    expect(timed.handOver(handOver(), WORKER_READING, later)).toEqual(expired);
    expect(handed.ackReceipt(ackReceipt(), WORKER_READING, later)).toEqual(expired);
    expect(handed.receiveForReply(handOver({ route: "reply" }), WORKER_READING, later)).toEqual(expired);
    expect(handed.ackProcessing(ackProcessing(), WORKER_READING, later)).toEqual(expired);
    const receipt = workerReceipt(2);
    const acked = deliveryOf(limited, handedOverIn(2), receipt);
    const unlimited = deliveryOf(created, handedOverIn(2), receipt);
    expect(acked.state).toMatchObject({ collectBy: CONTEXT.now });
    expect(acked.ackProcessing(ackProcessing(), WORKER_READING, later)).toEqual(
      unlimited.ackProcessing(ackProcessing(), WORKER_READING, later),
    );
    for (const reason of ["hand_over", "owner_ended", "drain_expired"] as const) {
      expect(handed.returnToSender(returnTo({ reason }), later)).toEqual(
        original.returnToSender(returnTo({ reason }), later),
      );
    }
  },
);
