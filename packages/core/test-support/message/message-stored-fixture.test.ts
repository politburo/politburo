import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StoredEvent } from "../../src/event/event.ts";
import { messageId } from "../../src/message-id/message-id.ts";
import { instant } from "../../src/time/time.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { command, firstOwnerBound, made } from "../topology/topology-world.ts";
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

// The stored MessageStored v1, written by version 1 and reopened by every
// later one. It is written as the code writes it: by SendMessage, from a lead
// to the owners of its topology, two people, with a reference, so it records
// a person role addressed and a delivery for each holder.

const SENT_AT = 1_797_379_200_000;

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
    firstOwnerBound("ada"),
    {
      type: "RoleBound",
      v: 1,
      stream: { kind: "role-bindings", id: "build" },
      assertedBy: { kind: "person", id: "ada" },
      occurredAt: made(instant(700)),
      commandId: command("bind-grace"),
      payload: { person: "grace", role: "owner", boundBy: { kind: "person", id: "ada" } },
    },
    bound(LEAD, 1),
  );
  const sent = await world.send(
    {
      commandId: command("send"),
      topology: BUILD,
      sender: { kind: "position", position: LEAD, generation: 1 },
      to: { kind: "person_role", role: "owner" },
      kind: "inform",
      body: "The release is blocked on a decision only an owner can take.",
      reference: "https://example.com/issues/42",
    },
    sendingAt(SENT_AT),
  );
  if (!sent.ok) throw new Error(`Expected a send, got ${sent.error.code}`);
  const [event, ...rest] = (await world.log()).filter((each) => each.type === "MessageStored");
  if (event === undefined || rest.length > 0) throw new Error("Expected the send to store one message");
  return event;
}

describe("the stored MessageStored v1", () => {
  // While v1 is the version the code writes. When v2 arrives, this test moves
  // to the v2 fixture, and this one is only reopened.
  it("is what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();

    expect(eventFixture(written)).toEqual(written);
  });

  it("reopens: it appends to a fresh log unchanged and loads into the state it records", async () => {
    const fixture = readEventFixture("MessageStored", 1);
    const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;

    await world.record([event], recordedAt);

    // Alone in a fresh log it is the first event; written after its topology's, it was the seventh.
    expect(await world.log()).toEqual([{ ...fixture, sequence: 1 }]);
    const { state } = (await world.loadMessage(made(messageId(fixture.stream.id)))).model;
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
});
