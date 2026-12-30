import { afterEach, beforeEach, expect, it } from "vitest";
import { Delivery } from "../../src/delivery/delivery.ts";
import { deliveryId } from "../../src/delivery-id/delivery-id.ts";
import type { NewEvent } from "../../src/event/event.ts";
import { inboxProjector, readOpenDirectives } from "../../src/inbox/inbox.ts";
import { Message, sendRefusal } from "../../src/message/message.ts";
import { countSending } from "../../src/message/message-counts.ts";
import { messageId } from "../../src/message-id/message-id.ts";
import { projectEvents } from "../../src/projection/projection.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { command, GIVEN_AT, made } from "../topology/topology-world.ts";
import { BUILD, LEAD, type MessageWorld, messageWorld, WORKER } from "./message-world.ts";

let world: MessageWorld;
beforeEach(() => {
  world = messageWorld();
});
afterEach(() => world.dispose());

const admin = { kind: "person", person: "recipient", role: "admin" } as const;
const adminStamp = {
  actedAs: "person",
  topology: BUILD,
  topologyVersion: 1,
  person: "sender",
  role: "admin",
  grantKind: "direct",
} as const;
const people = { kind: "people", roles: ["admin"] } as const;
const toAdmins = { kind: "person_role", role: "admin" } as const;

// The send decision still emits v2. Keep the v3 input here since the
// reader now returns a v4 event after validating that input.
function futureMail(): readonly NewEvent[] {
  const common = {
    sender: { kind: "position", position: LEAD, generation: 1 },
    stamp: {
      actedAs: "position",
      topology: BUILD,
      topologyVersion: 1,
      membership: { role: "lead", team: "payments" },
      grantKind: "message",
    },
    kind: "inform",
    bodyBytes: 12,
  };
  const envelope = {
    assertedBy: { kind: "control_plane" },
    occurredAt: GIVEN_AT,
    commandId: command("future"),
  } as const;
  const message = made(messageId("message-3"));
  const delivery = made(deliveryId("delivery-3"));
  const stored = {
    type: "MessageStored",
    v: 3,
    payload: { ...common, to: people, deliveries: [{ delivery, recipient: admin }] },
  };
  const created = { type: "DeliveryCreated", v: 3, payload: { ...common, message, recipient: admin } };
  Message.events.parse(stored);
  Delivery.events.parse(created);
  return [
    { ...envelope, stream: Message.stream(message), ...stored },
    {
      ...envelope,
      stream: Delivery.stream(delivery),
      ...created,
    },
  ];
}

it("stores and reopens the v3 fixtures without a v3 send", async () => {
  await world.given(...futureMail());
  const written = await world.log();
  expect(written.map((event) => event.v)).toEqual([3, 3]);
  for (const event of written) expect(eventFixture(event)).toEqual(event);
});

it("generates the v4 delivery fixture by upcasting v3 without a limit", async () => {
  const [message, creation] = futureMail();
  if (!message || !creation) throw new Error("Missing v3 mail");
  const { type, v, payload } = creation;
  await world.given(message, { ...creation, ...Delivery.events.parse({ type, v, payload }) });
  const [, written] = await world.log();
  if (!written) throw new Error("Missing upcast creation");
  expect(written.v).toBe(4);
  expect(eventFixture(written)).toStrictEqual(written);
  const id = made(deliveryId(creation.stream.id));
  expect((await world.loadDelivery(id)).model.state).toStrictEqual({ status: "created", ...payload });
});

it("loads three versions together and rebuilds the same inbox as live projection", async () => {
  const events: NewEvent[] = [];
  for (const v of [1, 2, 3]) {
    for (const type of ["MessageStored", "DeliveryCreated"]) {
      const { streamVersion: _version, sequence: _sequence, recordedAt: _at, ...event } = readEventFixture(type, v);
      // Older scenarios reuse the same stream ids.
      events.push({ ...event, stream: { ...event.stream, id: `${event.stream.kind}-${v}` } });
    }
  }
  const older = readEventFixture("DeliveryCreated", 2);
  events.push({
    ...older,
    stream: { kind: "delivery", id: "from-admin" },
    v: 3,
    payload: { ...older.payload, sender: { kind: "person", person: adminStamp.person }, stamp: adminStamp },
  });
  await world.given(...events);
  const log = await world.log();
  await world.inTransaction((_core, tx) => projectEvents(tx, { projectors: [inboxProjector], events: log }));
  for (const event of log) {
    const body = { type: event.type, v: event.v, payload: event.payload };
    if (event.type === "MessageStored") {
      expect(Message.events.parse(body)).toEqual({ ...body, v: 4 });
      expect((await world.loadMessage(made(messageId(event.stream.id)))).model.state).toEqual({
        status: "stored",
        ...event.payload,
      });
    } else {
      expect(Delivery.events.parse(body)).toStrictEqual({ ...body, v: 4 });
      expect((await world.loadDelivery(made(deliveryId(event.stream.id)))).model.state).toEqual({
        status: "created",
        ...event.payload,
      });
    }
  }
  const rows = () => world.query("SELECT * FROM inbox ORDER BY sequence");
  const live = await rows();
  expect(live).toHaveLength(4);
  await world.exec("DELETE FROM inbox");
  await world.exec("DELETE FROM projector_versions WHERE projector = 'inbox'");
  expect(await rows()).toEqual(live);
  expect((await world.inbox({ kind: "person", person: admin.person })).entries).toMatchObject([{ recipient: admin }]);
  expect(await world.inTransaction((_core, tx) => readOpenDirectives(tx, WORKER))).toContainEqual(
    expect.objectContaining({ relied: { holder: toAdmins, grantKind: "direct" } }),
  );
});

it.each([1, 2])("keeps v%i strict while v3 accepts admin stamps and recipients and the people addressee", (v) => {
  const m = readEventFixture("MessageStored", 1).payload;
  const d = readEventFixture("DeliveryCreated", 2).payload;
  for (const change of [
    { to: people },
    { to: toAdmins },
    { stamp: adminStamp },
    { deliveries: [{ delivery: "d", recipient: admin }] },
  ]) {
    const body = { type: "MessageStored", v, payload: { ...m, ...change } };
    expect(Message.events.safeParse(body).success).toBe(false);
    expect(Message.events.parse({ ...body, v: 3 }).payload).toEqual(body.payload);
  }
  for (const change of [{ stamp: adminStamp }, { recipient: admin }]) {
    const body = { type: "DeliveryCreated", v, payload: { ...d, ...change } };
    expect(Delivery.events.safeParse(body).success).toBe(false);
    expect(Delivery.events.parse({ ...body, v: 3 }).payload).toEqual(body.payload);
  }
});

it.each([
  { kind: "people" },
  { ...people, role: "owner" },
  { kind: "person_role", role: "people" },
  ...[[], ["admin", "owner"], ["owner", "owner"], ["admin", "admin"], ["owner", "admin", "admin"], ["reader"]].map(
    (roles) => ({
      kind: "people",
      roles,
    }),
  ),
])("rejects a malformed address %j in v3", (to) => {
  const payload = readEventFixture("MessageStored", 1).payload;
  expect(Message.events.safeParse({ type: "MessageStored", v: 3, payload: { ...payload, to } }).success).toBe(false);
});

it("accepts a people send when only owners hold roles", () => {
  const payload = readEventFixture("MessageStored", 1).payload;
  const to = { kind: "people", roles: ["owner"] };
  expect(Message.events.parse({ type: "MessageStored", v: 3, payload: { ...payload, to } }).payload.to).toEqual(to);
});

it("reads a stored limit refusal for the admins, never a combined people limit", () => {
  const refusal = {
    code: "send_limit_reached",
    limit: "pair_per_hour",
    bound: 1,
    nextAt: GIVEN_AT,
    sender: { kind: "position", position: LEAD, generation: 1 },
    recipient: toAdmins,
  };
  expect(sendRefusal.parse(refusal)).toEqual(refusal);
  expect(sendRefusal.safeParse({ ...refusal, recipient: people }).success).toBe(false);
});

// One person can hold both roles. The delivery records only the stronger
// one, so replay has to count from the address, even for a single delivery.
it("replays each role recorded on a people send exactly once", async () => {
  const prior = readEventFixture("MessageStored", 1);
  const payload = {
    ...prior.payload,
    to: { kind: "people", roles: ["owner", "admin"] },
    deliveries: [{ delivery: "d", recipient: { ...admin, role: "owner" } }],
  };
  await world.given({ ...prior, v: 3, payload });
  const log = await world.log();
  await world.inTransaction((_core, tx) => countSending(tx, log));
  expect(
    await world.query(
      "SELECT recipient, messages FROM send_counts WHERE recipient_kind = 'person_role' ORDER BY recipient",
    ),
  ).toEqual([
    { recipient: "admin", messages: 1 },
    { recipient: "owner", messages: 1 },
  ]);
});
