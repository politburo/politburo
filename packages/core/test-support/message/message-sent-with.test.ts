import { afterEach, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import type { JsonObject, JsonValue } from "../../src/json/json.ts";
import { Message } from "../../src/message/message.ts";
import { messageId } from "../../src/message-id/message-id.ts";
import { parseEvent } from "../../src/model/model.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { made } from "../topology/topology-world.ts";
import { type MessageWorld, messageWorld } from "./message-world.ts";

// Given a version 4 message, when it is loaded, then a person's message may
// say whether the host verified a browser session or a token, a session's
// never does, and every older version loads without the mark (#614).
let world: MessageWorld;
beforeEach(() => {
  world = messageWorld();
});
afterEach(() => world.dispose());

const prior = readEventFixture("MessageStored", 3);
function required(value: JsonValue | undefined): JsonValue {
  if (value === undefined) throw new Error("The version 3 fixture lacks a key this test reads");
  return value;
}
const person = { kind: "person", person: "sender" };
const session = { kind: "position", position: "position-1", generation: 1 };
const personStamp = {
  actedAs: "person",
  person: "sender",
  role: "owner",
  topology: "build",
  topologyVersion: 1,
  grantKind: "message",
};
const common = { kind: "inform", bodyBytes: 12 };
const toPosition = { kind: "position", position: "position-2" };
const toSession = { kind: "session", position: "position-2", generation: 1 };
const entry = { delivery: "d-1", recipient: toSession, stamp: personStamp };
const byPerson: readonly JsonObject[] = [
  {
    ...common,
    sender: person,
    stamp: personStamp,
    to: required(prior.payload.to),
    deliveries: required(prior.payload.deliveries),
  },
  {
    ...common,
    sender: person,
    stamp: personStamp,
    to: toPosition,
    deliveries: [{ delivery: "d-1", recipient: toPosition }],
  },
  {
    ...common,
    sender: person,
    stamp: personStamp,
    to: toSession,
    deliveries: [{ delivery: "d-1", recipient: toSession }],
  },
  { ...common, sender: person, to: { kind: "team", team: "build/tools" }, deliveries: [entry] },
  { ...common, sender: person, to: { kind: "group", group: "build/tools/workers" }, deliveries: [entry] },
  { ...common, sender: person, to: { kind: "selection" }, deliveries: [entry] },
];
const bySession: readonly JsonObject[] = byPerson.map((payload) => ({ ...payload, sender: session }));

function body(payload: unknown, v = 4) {
  return { type: "MessageStored", v, payload };
}
const addressed = z.object({ to: z.object({ kind: z.string() }) });
function to(payload: JsonObject): string {
  return addressed.parse(payload).to.kind;
}

it.each(
  byPerson.flatMap((payload) =>
    ["browser_session", "token"].map((sentWith) => ({ to: to(payload), payload, sentWith })),
  ),
)("reads a person's $to message sent with a $sentWith, and folds it into the state", ({ payload, sentWith }) => {
  const marked = { ...payload, sentWith };
  expect(Message.events.parse(body(marked))).toStrictEqual(body(marked));
  const event = parseEvent(Message, { ...prior, v: 4, payload: marked });
  expect(Message.fromEvents([event]).state).toStrictEqual({ status: "stored", ...marked });
});

it.each(byPerson.map((payload) => ({ to: to(payload), payload })))(
  "reads a person's $to message without the mark as not recorded, with no field in the state",
  ({ payload }) => {
    const event = parseEvent(Message, { ...prior, v: 4, payload });
    const { state } = Message.fromEvents([event]);
    expect(state).toStrictEqual({ status: "stored", ...payload });
    expect(Object.hasOwn(state, "sentWith")).toBe(false);
  },
);

it.each(bySession.map((payload) => ({ to: to(payload), payload })))(
  "refuses the mark on a session's $to message, naming the field",
  ({ payload }) => {
    expect(Message.events.parse(body(payload))).toStrictEqual(body(payload));
    for (const sentWith of ["browser_session", "token"]) {
      const refused = Message.events.safeParse(body({ ...payload, sentWith }));
      expect(refused.error?.issues).toMatchObject([
        { code: "unrecognized_keys", keys: ["sentWith"], path: ["payload"] },
      ]);
    }
  },
);

it.each(byPerson.map((payload) => ({ to: to(payload), payload })))(
  "refuses anything but a browser session or a token on a person's $to message",
  ({ payload }) => {
    for (const sentWith of ["cli", "form", "", "Token", undefined, null, true, { kind: "token" }]) {
      const refused = Message.events.safeParse(body({ ...payload, sentWith }));
      expect(refused.error?.issues[0]?.path).toEqual(["payload", "sentWith"]);
    }
  },
);

it("refuses a sender of no known kind before reading its address", () => {
  const [payload] = byPerson;
  const refused = Message.events.safeParse(body({ ...payload, sender: { kind: "routine" } }));
  expect(refused.error?.issues[0]?.path).toEqual(["payload", "sender", "kind"]);
});

it.each([1, 2, 3])("upcasts version %i without the mark and refuses it there", (v) => {
  const fixture = readEventFixture("MessageStored", v);
  const read = Message.events.parse(body(fixture.payload, v));
  expect(read.v).toBe(4);
  expect(Object.hasOwn(read.payload, "sentWith")).toBe(false);
  // A person's old message is the case an upcast could mislabel as sent with
  // a browser session or a token, so its own read, not only the fixture's
  // position sender, must come out without the mark.
  const personal = { ...fixture.payload, sender: person };
  const readPersonal = Message.events.parse(body(personal, v));
  expect(readPersonal.payload.sender).toEqual(person);
  expect(Object.hasOwn(readPersonal.payload, "sentWith")).toBe(false);
  const refused = Message.events.safeParse(body({ ...personal, sentWith: "token" }, v));
  expect(refused.error?.issues).toMatchObject([{ code: "unrecognized_keys", keys: ["sentWith"] }]);
});

it("reopens the v4 fixture of a person's message sent with a browser session", async () => {
  const [payload] = byPerson;
  const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = prior;
  const marked = { ...payload, sentWith: "browser_session" };
  await world.record([{ ...event, ...Message.events.parse(body(marked)) }], recordedAt);
  const [written] = await world.log();
  if (!written) throw new Error("Missing marked message");
  expect(written.payload).toMatchObject({ sentWith: "browser_session" });
  expect(eventFixture(written, "sent-with")).toStrictEqual(written);
});

it("loads the stored v4 fixture of a person's message with the mark in its state", async () => {
  const fixture = readEventFixture("MessageStored", 4, "sent-with");
  const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;
  await world.record([event], recordedAt);
  expect(await world.log()).toStrictEqual([fixture]);
  const { state } = (await world.loadMessage(made(messageId(fixture.stream.id)))).model;
  expect(state).toStrictEqual({ status: "stored", ...fixture.payload });
  expect(state).toMatchObject({ sentWith: "browser_session" });
});
