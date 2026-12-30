import { afterEach, beforeEach, expect, it } from "vitest";
import { readEventFixture } from "../../test-support/fixtures/event-fixtures.ts";
import { type MessageWorld, messageWorld } from "../../test-support/message/message-world.ts";
import { GIVEN_AT, made } from "../../test-support/topology/topology-world.ts";
import { messageId } from "../message-id/message-id.ts";
import { PROJECTORS } from "../projectors/projectors.ts";
import { messageOthersProjector, readMessageOthers } from "./message-others.ts";

// Given messages in the log, when the query model is rebuilt, then each holds
// the entries of its deliveries less one: none for mail to one recipient, and
// for a multicast the sessions it recorded but one (#592).

let world: MessageWorld;
beforeEach(() => {
  world = messageWorld();
});
afterEach(() => world.dispose());

const single = readEventFixture("MessageStored", 2);
const people = readEventFixture("MessageStored", 3);
const stamp = single.payload.stamp;

function stored(id: string, event: typeof single | typeof people) {
  const { streamVersion: _version, sequence: _sequence, recordedAt: _at, ...body } = event;
  return { ...body, stream: { kind: "message", id } };
}

function multicast(id: string, sessions: number) {
  if (stamp === undefined) throw new Error("The version 2 fixture holds no stamp");
  const deliveries = Array.from({ length: sessions }, (_, index) => {
    const position = `position-${String(index + 10)}`;
    return { delivery: `d-${id}-${index}`, recipient: { kind: "session", position, generation: 1 }, stamp };
  });
  const { stamp: _single, ...payload } = single.payload;
  return {
    ...stored(id, single),
    v: 4,
    payload: { ...payload, to: { kind: "team", team: "build/tools" }, deliveries },
  };
}

async function others(id: string): Promise<number | undefined> {
  return world.inTransaction((_core, tx) => readMessageOthers(tx, made(messageId(id))));
}

it("holds the deliveries less one for every message, rebuilt from versions 2 to 4", async () => {
  await world.given(stored("one", single), stored("people", people), multicast("two", 2), multicast("thirty", 30));
  await world.exec("DELETE FROM projector_versions WHERE projector = 'message_others'");
  await world.openProjections(() => [messageOthersProjector], GIVEN_AT);

  expect(await others("one")).toBe(0);
  // The fixture of version 3 has one delivery, to one person for a role.
  expect(await others("people")).toBe(0);
  expect(await others("two")).toBe(1);
  expect(await others("thirty")).toBe(29);
  expect(await others("none")).toBeUndefined();
});

async function rows(on: MessageWorld): Promise<readonly unknown[]> {
  return on.query("SELECT message, others FROM message_others ORDER BY message", []);
}

async function rebuild(on: MessageWorld): Promise<void> {
  await on.exec("DELETE FROM projector_versions WHERE projector = 'message_others'");
  await on.openProjections(() => [messageOthersProjector], GIVEN_AT);
}

const messages = [stored("one", single), stored("people", people), multicast("two", 2), multicast("thirty", 30)];

it("holds the same rows for the same messages in another arrival order", async () => {
  // Each message is a stream of one event, so any order of them is one a log could hold.
  await world.given(...messages);
  await rebuild(world);
  const reversed = messageWorld();
  try {
    await reversed.given(...[...messages].reverse());
    await rebuild(reversed);
    expect(await rows(world)).toHaveLength(4);
    expect(await rows(reversed)).toEqual(await rows(world));
  } finally {
    reversed.dispose();
  }
});

it("rebuilds the same rows over the rows it holds and after they are deleted", async () => {
  await world.given(...messages);
  await rebuild(world);
  const kept = await rows(world);
  expect(kept).toHaveLength(4);
  await rebuild(world);
  expect(await rows(world)).toEqual(kept);
  await world.exec("DELETE FROM message_others");
  await rebuild(world);
  expect(await rows(world)).toEqual(kept);
});

it("is kept for every command's events and rebuilt on open, as a projector of the core", () => {
  expect(PROJECTORS).toContain(messageOthersProjector);
});
