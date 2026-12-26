import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deliveryId } from "../../src/delivery-id/delivery-id.ts";
import type { StoredEvent } from "../../src/event/event.ts";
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
// Version 2 is what the code writes: by the policy that follows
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

describe("the stored DeliveryCreated v2", () => {
  // While v2 is the version the code writes. When v3 arrives, this test moves
  // to the v3 fixture, and this one is only reopened.
  it("is what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();

    expect(written.v).toBe(2);
    expect(eventFixture(written)).toEqual(written);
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
