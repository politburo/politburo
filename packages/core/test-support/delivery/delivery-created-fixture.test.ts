import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { Delivery } from "../../src/delivery/delivery.ts";
import { deliveryId } from "../../src/delivery-id/delivery-id.ts";
import type { StoredEvent } from "../../src/event/event.ts";
import { recordOutcome } from "../../src/handler/command-outcome.ts";
import { Message } from "../../src/message/message.ts";
import { instant } from "../../src/time/time.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import {
  BUILD,
  bound,
  created,
  LEAD,
  type MessageWorld,
  messageWorld,
  sendingAt,
  teamApplied,
  WORKER,
} from "../message/message-world.ts";
import { command, firstOwnerBound, made } from "../topology/topology-world.ts";

// The live writer records an owner's directive to a position with a
// reference. Keep the older fixtures unchanged and reopen them through
// the same load path as the current version.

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

describe("the stored DeliveryCreated v2", () => {
  it("replays a send from the v2 writer without creating a second delivery", async () => {
    await world.given(
      teamApplied(),
      created(LEAD, "lead"),
      created(WORKER, "worker"),
      bound(LEAD, 1),
      bound(WORKER, 1),
    );
    const message = readEventFixture("MessageStored", 2);
    // Recorded together by the last v2 writer (4e189ec), in the send
    // that made the MessageStored v2 fixture.
    const creation = readEventFixture("DeliveryCreated", 2, "session");
    await world.record([message, creation], message.recordedAt);
    const before = await world.log();
    await world.inTransaction((_core, tx) =>
      recordOutcome(tx, {
        commandId: message.commandId,
        commandName: "SendMessage",
        outcome: { kind: "events", first: message.sequence, last: creation.sequence },
        recordedAt: message.recordedAt,
      }),
    );

    const again = await world.send(
      {
        commandId: message.commandId,
        topology: BUILD,
        sender: { kind: "position", position: LEAD, generation: 1 },
        to: { kind: "session", position: WORKER, generation: 1 },
        kind: "direct",
        body: "Finish the review you started before you hand over.",
        reference: "https://example.com/pulls/7",
      },
      sendingAt(SENT_AT + 1, "retry"),
    );
    expect(again).toStrictEqual({ ok: true, value: { message: message.stream.id, deliveries: [creation.stream.id] } });
    expect(await world.log()).toStrictEqual(before);
  });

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

it("reopens the creation written by the v3 admin mail writer", async () => {
  const fixture = readEventFixture("DeliveryCreated", 3, "writer");
  await world.record([fixture], fixture.recordedAt);
  const loaded = await world.loadDelivery(made(deliveryId(fixture.stream.id)));
  expect(loaded.model.state).toStrictEqual({ status: "created", ...fixture.payload });
});

// Only the reader accepts a limit until collection expiry is enforced.
describe("the stored DeliveryCreated v4", () => {
  it("writes version 4 without a collection limit on an ordinary send", async () => {
    const written = await writtenByThisVersion();
    expect(written.v).toBe(4);
    expect(written.payload).not.toHaveProperty("collectBy");
    expect(eventFixture(written, "ordinary")).toStrictEqual(written);
  });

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

  it.each([undefined, "ordinary", "limited"])(
    "reopens the v4 fixture (%s) alone and rebuilds its inbox row",
    async (variant) => {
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
      expect(inbox[0]?.collect_by).toBe(variant === "limited" ? collectBy : null);
      expect(await world.query("SELECT * FROM due", [])).toEqual([]);
    },
  );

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

  it("rolls back a live append when the deadline precedes creation", async () => {
    await world.unopened(async (core, { storage }) => {
      await core.openWorkspace(storage, { at: recordedAt });
      // Bypass the normal decision so the inbox has to defend itself.
      const malformed = { ...event, v: 4, payload: { ...event.payload, collectBy: SENT_AT - 1 } };
      await expect(
        core.handle(storage, {
          handler: {
            name: "CreateWithEarlyDeadline",
            error: z.never(),
            streams: () => ({ reads: [event.stream], writes: [event.stream] }),
            async decide(models) {
              await models.load(core.Delivery, id);
              return core.ok([malformed]);
            },
          },
          command: { commandId: event.commandId },
          context: sendingAt(SENT_AT),
        }),
      ).rejects.toThrow("DeliveryCreated collectBy precedes creation");
    });
    expect(await world.log()).toEqual([]);
    expect(await world.query("SELECT * FROM inbox", [])).toEqual([]);
    expect(await world.outcomes()).toEqual([]);
    expect(await world.query("SELECT * FROM due", [])).toEqual([]);
  });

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
