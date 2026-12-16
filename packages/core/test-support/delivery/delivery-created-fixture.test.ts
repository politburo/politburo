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

// The stored DeliveryCreated v1, written by version 1 and reopened by every
// later one. It is written as the code writes it: by the policy that follows
// MessageStored, for an owner's directive to a position, with a reference, so
// it records a person's sender and stamp and a position's mailbox.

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
  // While v1 is the version the code writes. When v2 arrives, this test moves
  // to the v2 fixture, and this one is only reopened.
  it("is what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();

    expect(eventFixture(written)).toEqual(written);
  });

  it("reopens: it appends to a fresh log unchanged and loads into the state it records", async () => {
    const fixture = readEventFixture("DeliveryCreated", 1);
    const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;

    await world.record([event], recordedAt);

    // Alone in a fresh log it is the first event; a policy wrote it after its message, so its sequence was later.
    expect(fixture.sequence).toBeGreaterThan(1);
    expect(await world.log()).toEqual([{ ...fixture, sequence: 1 }]);
    const { state } = (await world.loadDelivery(made(deliveryId(fixture.stream.id)))).model;
    expect(state).toEqual({ status: "created", ...fixture.payload });
    expect(state).toMatchObject({
      message: "id-1",
      recipient: { kind: "position", position: "position-2" },
      sender: { kind: "person", person: "ada" },
      stamp: { actedAs: "person", person: "ada", role: "owner", grantKind: "direct" },
    });
  });
});
