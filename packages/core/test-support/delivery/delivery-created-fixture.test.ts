import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Delivery } from "../../src/delivery/delivery.ts";
import { deliveryId } from "../../src/delivery-id/delivery-id.ts";
import type { StoredEvent } from "../../src/event/event.ts";
import { Message } from "../../src/message/message.ts";
import { instant } from "../../src/time/time.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import {
  BUILD,
  created,
  LEAD,
  type MessageWorld,
  messageWorld,
  sendingAt,
  teamApplied,
  WORKER,
} from "../message/message-world.ts";
import { command, firstOwnerBound, made } from "../topology/topology-world.ts";

// The stored DeliveryCreated of each released version. Version 1 was written
// by that version and is only reopened now, read through its upcaster.
// Versions 2 and 3 record the same example: by the policy that follows
// MessageStored, for an owner's directive to a position, with a reference, so
// it records a person's sender and stamp and a position's mailbox. Version 2
// also lets the recipient be one session of a position (#360), which no send
// names until #360's part 5, so the fixture holds a position's mailbox, as
// version 1's does.

const SENT_AT = 1_797_379_200_000;

let world: MessageWorld;
beforeEach(() => {
  world = messageWorld();
});
afterEach(() => world.dispose());

async function writtenByThisVersion(): Promise<StoredEvent> {
  await world.given(teamApplied(), created(LEAD, "lead"), created(WORKER, "worker"), firstOwnerBound("ada"));
  const sent = await world.send(
    {
      commandId: command("send"),
      topology: BUILD,
      sender: { kind: "person", person: "ada" },
      to: { kind: "position", position: WORKER },
      kind: "direct",
      body: "Pick up the flaky test next.",
      reference: "https://example.com/pulls/7",
    },
    sendingAt(SENT_AT),
  );
  if (!sent.ok) throw new Error(`Expected a send, got ${sent.error.code}`);
  const [event, ...rest] = (await world.log()).filter((each) => each.type === "DeliveryCreated");
  if (event === undefined || rest.length > 0) throw new Error("Expected the send to create one delivery");
  return event;
}

describe("the stored DeliveryCreated v1", () => {
  it("reopens: it appends to a fresh log unchanged and loads, through its upcaster, into the state it records", async () => {
    const fixture = readEventFixture("DeliveryCreated", 1);
    const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;

    await world.record([event], recordedAt);

    // Alone in a fresh log it is the first event; a policy wrote it after its message, so its sequence was later.
    expect(fixture.sequence).toBeGreaterThan(1);
    expect(await world.log()).toEqual([{ ...fixture, sequence: 1 }]);
    const { state } = (await world.loadDelivery(made(deliveryId(fixture.stream.id)))).model;
    // Version 2 changed nothing a version 1 creation records, so its state is the payload as it stands.
    expect(state).toEqual({ status: "created", ...fixture.payload });
    expect(state).toMatchObject({
      message: "id-1",
      recipient: { kind: "position", position: "position-2" },
      sender: { kind: "person", person: "ada" },
      stamp: { actedAs: "person", person: "ada", role: "owner", grantKind: "direct" },
    });
  });
});

describe("the stored DeliveryCreated v3 writer", () => {
  it("reopens what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();
    expect(written.v).toBe(3);
    const fixture = eventFixture(written, "writer");
    expect(fixture).toEqual(written);
    const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;
    const fresh = messageWorld();
    try {
      await fresh.record([event], recordedAt);
      expect((await fresh.loadDelivery(made(deliveryId(fixture.stream.id)))).model.state).toMatchObject(
        fixture.payload,
      );
    } finally {
      fresh.dispose();
    }
  });
});

describe("the stored DeliveryCreated v2", () => {
  it("reopens: it appends to a fresh log unchanged and loads into the state it records", async () => {
    const fixture = readEventFixture("DeliveryCreated", 2);
    const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;

    await world.record([event], recordedAt);

    expect(fixture.sequence).toBeGreaterThan(1);
    expect(await world.log()).toEqual([{ ...fixture, sequence: 1 }]);
    const { state } = (await world.loadDelivery(made(deliveryId(fixture.stream.id)))).model;
    expect(state).toEqual({ status: "created", ...fixture.payload });
    expect(state).toMatchObject({ recipient: { kind: "position", position: "position-2" } });
  });

  it("reads a recipient that is one session of a position, which version 1 could not name", async () => {
    const fixture = readEventFixture("DeliveryCreated", 2);
    const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;
    const recipient = { kind: "session", position: "position-2", generation: 3 };

    await world.record([{ ...event, payload: { ...event.payload, recipient } }], recordedAt);

    const { state } = (await world.loadDelivery(made(deliveryId(fixture.stream.id)))).model;
    expect(state).toMatchObject({ status: "created", recipient });
  });

  it("refuses a session recipient under version 1, which had none", async () => {
    const fixture = readEventFixture("DeliveryCreated", 1);
    const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;
    const recipient = { kind: "session", position: "position-2", generation: 3 };

    await world.record([{ ...event, payload: { ...event.payload, recipient } }], recordedAt);

    await expect(world.loadDelivery(made(deliveryId(fixture.stream.id)))).rejects.toThrow(
      /Event DeliveryCreated v1 in delivery\/.+ does not parse:\n.+Expected 'position' \| 'person'\n.+at payload\.recipient\.kind$/,
    );
  });
});

// Version 4 has a reader before it has a writer. Use the real store to
// record a limited delivery in the shape the reader accepts.
describe("the stored DeliveryCreated v4", () => {
  const prior = readEventFixture("DeliveryCreated", 2);
  const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = prior;
  const id = made(deliveryId(event.stream.id));
  const collectBy = SENT_AT + 15 * 60_000;

  it("records the limited fixture after the message to a named session", async () => {
    const message = readEventFixture("MessageStored", 2);
    const sent = Message.events.parse({ type: message.type, v: 4, payload: { ...message.payload, collectBy } });
    const { sender, stamp, bodyBytes, to: recipient } = sent.payload;
    if (!stamp || recipient.kind !== "session") throw new Error("Expected mail to a session");
    const payload = { ...event.payload, sender, stamp, bodyBytes, recipient, collectBy };
    const body = Delivery.events.parse({ type: event.type, v: 4, payload });
    await world.record(
      [
        { ...message, ...sent },
        { ...event, ...body },
      ],
      recordedAt,
    );
    const [, written] = await world.log();
    if (!written) throw new Error("Missing creation");
    const fixture = eventFixture(written, "limited");
    expect(fixture).toStrictEqual(written);
    expect(fixture.v).toBe(4);
    expect(fixture.sequence).toBe(2);
    expect(fixture.payload).toStrictEqual(payload);
  });

  it.each([undefined, "limited"])("reopens the v4 fixture (%s) alone and rebuilds its inbox row", async (variant) => {
    const fixture = readEventFixture("DeliveryCreated", 4, variant);
    const { streamVersion: _v, sequence: _s, recordedAt: at, ...creation } = fixture;
    await world.record([creation], at);
    expect(await world.log()).toStrictEqual([{ ...fixture, sequence: 1 }]);
    const loaded = await world.loadDelivery(made(deliveryId(creation.stream.id)));
    expect(loaded.model.state).toStrictEqual({ status: "created", ...creation.payload });
    if (variant === "limited") expect(creation.payload.collectBy).toBe(collectBy);
    else expect(creation.payload).not.toHaveProperty("collectBy");
    await world.exec("DELETE FROM projector_versions WHERE projector = 'inbox'");
    const inbox = await world.query("SELECT * FROM inbox", []);
    expect(inbox).toMatchObject([
      {
        delivery_id: creation.stream.id,
        created_at: creation.occurredAt,
        recipient_generation: variant === "limited" ? 1 : null,
      },
    ]);
    expect(inbox[0]).not.toHaveProperty("collect_by");
  });

  it("refuses an unknown v4 payload key", () => {
    const payload = { ...event.payload, collectBy, other: true };
    const parsed = Delivery.events.safeParse({ type: event.type, v: 4, payload });
    expect(parsed.error?.issues).toMatchObject([{ code: "unrecognized_keys", keys: ["other"], path: ["payload"] }]);
  });

  it.each([0, 1, 31 * 86_400_000])(
    "accepts an instant %i ms after creation regardless of the send's range",
    async (delay) => {
      const payload = { ...event.payload, collectBy: SENT_AT + delay };
      await world.record([{ ...event, v: 4, payload }], made(instant(SENT_AT + 100)));
      expect((await world.loadDelivery(id)).model.state).toStrictEqual({ status: "created", ...payload });
    },
  );

  it("rejects a deadline before the event occurred", async () => {
    await world.record([{ ...event, v: 4, payload: { ...event.payload, collectBy: SENT_AT - 1 } }], recordedAt);
    await expect(world.loadDelivery(id)).rejects.toThrow(/collectBy/);
    await world.exec("DELETE FROM projector_versions WHERE projector = 'inbox'");
    await expect(world.query("SELECT * FROM inbox", [])).rejects.toThrow(/collectBy/);
  });

  it.each(["owner", "admin"])("refuses a deadline on mail to a person holding %s", async (role) => {
    const recipient = { kind: "person", person: "bea", role };
    const payload = { ...event.payload, recipient };
    expect(Delivery.events.parse({ type: event.type, v: 4, payload }).payload).toStrictEqual(payload);
    await world.record([{ ...event, v: 4, payload: { ...payload, collectBy } }], recordedAt);
    await expect(world.loadDelivery(id)).rejects.toThrow(/does not parse/);
  });

  it("keeps older versions strict and accepts only an instant in v4", () => {
    for (const v of [1, 2, 3]) {
      expect(Delivery.events.safeParse({ type: event.type, v, payload: { ...event.payload, collectBy } }).success).toBe(
        false,
      );
    }
    for (const value of [undefined, null, "later", SENT_AT + 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(
        Delivery.events.safeParse({ type: event.type, v: 4, payload: { ...event.payload, collectBy: value } }).success,
      ).toBe(false);
    }
  });
});
