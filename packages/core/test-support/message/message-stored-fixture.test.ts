import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StoredEvent } from "../../src/event/event.ts";
import { messageId } from "../../src/message-id/message-id.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { command, made } from "../topology/topology-world.ts";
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
} from "./message-world.ts";

// The stored MessageStored of each released version. Version 1 was written
// by that version, from a lead to the owners of its topology, two people,
// with a reference, so it records a person role addressed and a delivery for
// each holder; it is only reopened now, read through its upcaster. Versions 2
// and 3 record the same example: a lead's directive to one session of a worker's
// position (#360 part 5), with a reference, so it records a session
// addressed and the one delivery to it.

const SENT_AT = 1_797_379_200_000;

let world: MessageWorld;
beforeEach(() => {
  world = messageWorld();
});
afterEach(() => world.dispose());

async function writtenByThisVersion(): Promise<StoredEvent> {
  await world.given(teamApplied(), created(LEAD, "lead"), created(WORKER, "worker"), bound(LEAD, 1), bound(WORKER, 1));
  const sent = await world.send(
    {
      commandId: command("send"),
      topology: BUILD,
      sender: { kind: "position", position: LEAD, generation: 1 },
      to: { kind: "session", position: WORKER, generation: 1 },
      kind: "direct",
      body: "Finish the review you started before you hand over.",
      reference: "https://example.com/pulls/7",
    },
    sendingAt(SENT_AT),
  );
  if (!sent.ok) throw new Error(`Expected a send, got ${sent.error.code}`);
  const [event, ...rest] = (await world.log()).filter((each) => each.type === "MessageStored");
  if (event === undefined || rest.length > 0) throw new Error("Expected the send to store one message");
  return event;
}

describe("the stored MessageStored v1", () => {
  it("reopens: it appends to a fresh log unchanged and loads, through its upcaster, into the state it records", async () => {
    const fixture = readEventFixture("MessageStored", 1);
    const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;

    await world.record([event], recordedAt);

    // Alone in a fresh log it is the first event; written after its topology's, it was the seventh.
    expect(await world.log()).toEqual([{ ...fixture, sequence: 1 }]);
    const { state } = (await world.loadMessage(made(messageId(fixture.stream.id)))).model;
    // Version 2 changed nothing a version 1 message records, so its state is the payload as it stands.
    expect(state).toEqual({ status: "stored", ...fixture.payload });
    expect(state).toMatchObject({
      to: { kind: "person_role", role: "owner" },
      deliveries: [
        { delivery: "id-2", recipient: { kind: "person", person: "ada", role: "owner" } },
        { delivery: "id-3", recipient: { kind: "person", person: "grace", role: "owner" } },
      ],
      reference: "https://example.com/issues/42",
    });
  });

  it("refuses a session addressed under version 1, which had none", async () => {
    const fixture = readEventFixture("MessageStored", 1);
    const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;
    const to = { kind: "session", position: "position-1", generation: 1 };

    await world.record([{ ...event, payload: { ...event.payload, to } }], recordedAt);

    await expect(world.loadMessage(made(messageId(fixture.stream.id)))).rejects.toThrow(
      /Event MessageStored v1 in message\/.+ does not parse:\n.+Expected 'position' \| 'person_role'\n.+at payload\.to\.kind$/,
    );
  });

  it("refuses a session reached under version 1, which had none", async () => {
    const fixture = readEventFixture("MessageStored", 1);
    const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;
    const deliveries = [{ delivery: "id-2", recipient: { kind: "session", position: "position-1", generation: 1 } }];

    await world.record([{ ...event, payload: { ...event.payload, deliveries } }], recordedAt);

    await expect(world.loadMessage(made(messageId(fixture.stream.id)))).rejects.toThrow(
      /Event MessageStored v1 in message\/.+ does not parse:\n.+Expected 'position' \| 'person'\n.+at payload\.deliveries\[0\]\.recipient\.kind$/,
    );
  });
});

describe("the stored MessageStored v3 writer", () => {
  it("reopens what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();
    expect(written.v).toBe(3);
    const fixture = eventFixture(written, "writer");
    expect(fixture).toEqual(written);
    const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;
    const fresh = messageWorld();
    try {
      await fresh.record([event], recordedAt);
      expect((await fresh.loadMessage(made(messageId(fixture.stream.id)))).model.state).toMatchObject(fixture.payload);
    } finally {
      fresh.dispose();
    }
  });
});

describe("the stored MessageStored v2", () => {
  it("reopens: it appends to a fresh log unchanged and loads into the state it records", async () => {
    const fixture = readEventFixture("MessageStored", 2);
    const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;

    await world.record([event], recordedAt);

    expect(await world.log()).toEqual([{ ...fixture, sequence: 1 }]);
    const { state } = (await world.loadMessage(made(messageId(fixture.stream.id)))).model;
    expect(state).toEqual({ status: "stored", ...fixture.payload });
    expect(state).toMatchObject({
      to: { kind: "session", position: "position-2", generation: 1 },
      deliveries: [{ delivery: "id-2", recipient: { kind: "session", position: "position-2", generation: 1 } }],
    });
  });
});
