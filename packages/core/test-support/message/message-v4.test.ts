import fc from "fast-check";
import { afterEach, beforeEach, expect, it } from "vitest";
import { grantSet } from "../../src/grant-set/grant-set.ts";
import { recordOutcome } from "../../src/handler/command-outcome.ts";
import type { JsonObject, JsonValue } from "../../src/json/json.ts";
import { Message } from "../../src/message/message.ts";
import { countSending } from "../../src/message/message-counts.ts";
import { createDeliveries } from "../../src/message/message-policies.ts";
import { messageId } from "../../src/message-id/message-id.ts";
import { parseEvent } from "../../src/model/model.ts";
import { positionId } from "../../src/position-id/position-id.ts";
import { normaliseTopology } from "../../src/topology-document/topology-document.ts";
import { parsePositionKey } from "../../src/topology-document/topology-names.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { command, firstOwnerBound, GIVEN_AT, made } from "../topology/topology-world.ts";
import {
  BUILD,
  created,
  deliveryCreated,
  type MessageWorld,
  messageWorld,
  retired,
  sendingAt,
  teamApplied,
  WORKER,
} from "./message-world.ts";

let world: MessageWorld;
beforeEach(() => {
  world = messageWorld();
});
afterEach(() => world.dispose());

const prior = readEventFixture("MessageStored", 3);
const { to: people, deliveries: peopleDeliveries } = prior.payload;
const common = { sender: { kind: "person", person: "sender" }, kind: "inform", bodyBytes: 12, reference: "urn:work:1" };
const stamp = {
  actedAs: "person",
  person: "sender",
  role: "owner",
  topology: BUILD,
  topologyVersion: 1,
  grantKind: "message",
};
const team = { kind: "team", team: "build/tools" };
const group = { kind: "group", group: "build/tools/workers" };
const selection = { kind: "selection" };
const addresses = [team, group, selection];
function entry(index: number) {
  const recipient = { kind: "session", position: `p-${String(index).padStart(2, "0")}`, generation: index };
  return { delivery: `d-${index}`, recipient, stamp: { ...stamp, topologyVersion: index } };
}
const first = entry(1);
const second = entry(2);
const multicast = { ...common, to: team, deliveries: [first, second] };

function body(payload: unknown, v = 4) {
  return { type: "MessageStored", v, payload };
}

it("reopens the v4 fixture made by upcasting v3 before the v4 writer shipped", async () => {
  const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = prior;
  await world.record([{ ...event, ...Message.events.parse(body(event.payload, 3)) }], recordedAt);
  const [written] = await world.log();
  if (!written) throw new Error("Missing upcast message");
  expect(written.v).toBe(4);
  expect(eventFixture(written)).toStrictEqual(written);
});

it("loads versions 1 through 4 together, preserving the roles held then and each delivery's stamp", async () => {
  const events = [1, 2, 3, 4].map((v) => {
    const {
      streamVersion: _version,
      sequence: _sequence,
      recordedAt: _at,
      ...event
    } = readEventFixture("MessageStored", v);
    return { ...event, stream: { kind: "message", id: `m-${v}` } };
  });
  await world.given(...events, { ...prior, stream: { kind: "message", id: "many" }, v: 4, payload: multicast });
  const log = await world.log();
  expect(log.map(({ v }) => v)).toEqual([1, 2, 3, 4, 4]);
  for (const event of log) {
    expect(Message.events.parse(body(event.payload, event.v))).toStrictEqual(body(event.payload));
    const { state } = (await world.loadMessage(made(messageId(event.stream.id)))).model;
    expect(state).toStrictEqual({ status: "stored", ...event.payload });
    expect(Object.hasOwn(state, "collectBy")).toBe(false);
  }
});

it("folds every selected generation and stamp in position id order", () => {
  const positions = fc.uniqueArray(fc.integer({ min: 1, max: 100 }), { minLength: 1, maxLength: 30 });
  fc.assert(
    fc.property(fc.constantFrom(...addresses), positions, (to, ids) => {
      const deliveries = ids.map(entry).sort((a, b) => (a.recipient.position < b.recipient.position ? -1 : 1));
      const payload = { ...common, to, deliveries };
      const event = parseEvent(Message, { ...prior, v: 4, payload });
      expect(Message.fromEvents([event]).state).toStrictEqual({ status: "stored", ...payload });
    }),
  );
});

it.each(addresses)("reads $kind with one to thirty session deliveries only in v4", (to) => {
  for (const size of [0, 1, 30, 31]) {
    const payload = { ...common, to, deliveries: Array.from({ length: size }, (_, i) => entry(i + 1)) };
    if (size === 1 || size === 30) {
      expect(Message.events.parse(body(payload))).toStrictEqual(body(payload));
      expect(Message.events.safeParse(body(payload, 3)).success).toBe(false);
    } else {
      expect(Message.events.safeParse(body(payload)).success).toBe(false);
    }
  }
  for (const extra of [{ stamp }, { collectBy: GIVEN_AT }]) {
    expect(Message.events.safeParse(body({ ...multicast, to, ...extra })).success).toBe(false);
  }
});

it.each([
  { to: { ...team, team: "bad//path" } },
  { to: { ...group, group: "workers" } },
  { to: { ...group, group: "build/tools/workers.blue" } },
  { to: { ...selection, positions: [] } },
  { deliveries: [second, first] },
  { deliveries: [first, entry(3), second] },
  { deliveries: [first, second, { ...entry(3), delivery: first.delivery }] },
  { deliveries: [first, { ...second, recipient: { ...first.recipient, generation: 3 } }] },
  { deliveries: [first, { ...second, delivery: first.delivery }] },
  { deliveries: [{ ...first, delivery: "" }] },
  { deliveries: [{ ...first, stamp: {} }] },
  { deliveries: [{ delivery: first.delivery, recipient: first.recipient }] },
  { deliveries: [{ ...first, recipient: { kind: "position", position: "p-01" } }] },
  { deliveries: [{ ...first, recipient: { ...first.recipient, generation: 0 } }] },
  { deliveries: [{ ...first, recipient: { ...first.recipient, position: "" } }] },
])("refuses malformed multicast %j", (change) => {
  expect(Message.events.safeParse(body({ ...multicast, ...change })).success).toBe(false);
});

it.each([{ kind: "position", position: "p" }, first.recipient])(
  "reads a collection time only from v4 for a $kind",
  (to) => {
    const payload = { ...common, to, stamp, deliveries: [{ delivery: "d", recipient: to }] };
    for (const v of [3, 4]) expect(Message.events.parse(body(payload, v))).toStrictEqual(body(payload));
    const timed = { ...payload, collectBy: GIVEN_AT };
    expect(Message.events.parse(body(timed))).toStrictEqual(body(timed));
    const event = parseEvent(Message, { ...prior, v: 4, payload: timed });
    expect(Message.fromEvents([event]).state).toStrictEqual({ status: "stored", ...timed });
    expect(Message.events.safeParse(body(timed, 3)).success).toBe(false);
    for (const collectBy of [undefined, 1.5, null]) {
      expect(Message.events.safeParse(body({ ...payload, collectBy })).success).toBe(false);
    }
    expect(Message.events.safeParse(body({ ...timed, deliveries: [first] })).success).toBe(false);
  },
);

it.each([people, { kind: "person_role", role: "admin" }])("keeps one stamp and no collection time for $kind", (to) => {
  const payload = { ...common, to, stamp, deliveries: peopleDeliveries };
  expect(Message.events.parse(body(payload))).toStrictEqual(body(payload));
  expect(Message.events.safeParse(body({ ...payload, collectBy: GIVEN_AT })).success).toBe(false);
  expect(Message.events.safeParse(body({ ...common, to, deliveries: [first] })).success).toBe(false);
});

it("names the bad field when loading a malformed address or delivery", () => {
  const unknown = Message.events.safeParse(body({ ...multicast, to: { kind: "missing" } }));
  expect(unknown.error?.issues[0]?.path).toEqual(["payload", "to", "kind"]);
  const missing = Message.events.safeParse(body({ ...common, to: people, deliveries: peopleDeliveries }));
  expect(missing.error?.issues[0]?.path).toEqual(["payload", "stamp"]);
  const bad = Message.events.safeParse(body({ ...prior.payload, collectBy: GIVEN_AT }));
  expect(bad.error?.issues).toMatchObject([{ code: "unrecognized_keys", keys: ["collectBy"], path: ["payload"] }]);
  const payload = {
    ...multicast,
    deliveries: [first, { ...second, recipient: { ...second.recipient, generation: 0 } }],
  };
  expect(() => parseEvent(Message, { ...prior, v: 4, payload })).toThrow(
    /payload\.deliveries\[1\]\.recipient\.generation/,
  );
});

it.each(addresses)("refuses a $kind message that crosses topologies", (to) => {
  const deliveries = [first, { ...second, stamp: { ...second.stamp, topology: "other" } }];
  expect(Message.events.safeParse(body({ ...multicast, to, deliveries })).success).toBe(false);
});

// Given multicast mail in the log, when the counts are rebuilt, then each
// recorded entry counts as a send to its session's position, as the single
// sends the live code counts do, whatever the topology says by then (#592).
const lead = { kind: "position", position: "position-1", generation: 1 };
const leadStamp = fixtureStamp();
function fixtureStamp(): JsonValue {
  const { stamp: written } = readEventFixture("MessageStored", 2).payload;
  if (written === undefined) throw new Error("The version 2 fixture holds no stamp");
  return written;
}
const fromLead = { ...common, sender: lead, kind: "direct" };
function session(position: string) {
  return { kind: "session", position, generation: 1 };
}
function stored(id: string, payload: JsonObject) {
  return { ...prior, stream: { kind: "message", id }, v: 4, payload };
}
/** A message from the lead to one session, in the form a single send records. */
function single(id: string, position: string) {
  const to = session(position);
  return stored(id, { ...fromLead, stamp: leadStamp, to, deliveries: [{ delivery: `d-${id}`, recipient: to }] });
}
function multicastTo(id: string, positions: readonly string[], to: JsonObject = team) {
  const deliveries = positions.map((position) => ({
    delivery: `d-${id}-${position}`,
    recipient: session(position),
    stamp: leadStamp,
  }));
  return stored(id, { ...fromLead, to, deliveries });
}
/** The DeliveryCreated events the send of `multicastTo(id, positions)` would have appended. */
function createdFor(id: string, positions: readonly string[]) {
  return positions.map((position) =>
    deliveryCreated(
      `d-${id}-${position}`,
      { kind: "session", position: made(positionId(position)), generation: 1 },
      id,
    ),
  );
}

/** Both tables the count rebuild writes for the log, emptied first and read in an order that does not depend on how they were written. */
async function rebuilt(
  on: MessageWorld,
): Promise<{ readonly counts: readonly unknown[]; readonly notTaken: readonly unknown[] }> {
  const log = await on.log();
  return on.inTransaction(async (_core, tx) => {
    await tx.exec("DELETE FROM send_counts", []);
    await tx.exec("DELETE FROM send_not_taken", []);
    await countSending(tx, log);
    return {
      counts: await tx.query("SELECT * FROM send_counts ORDER BY sender, recipient_kind, recipient, minute", []),
      notTaken: await tx.query("SELECT * FROM send_not_taken ORDER BY sender, recipient, delivery_id", []),
    };
  });
}
async function rebuiltCounts(on: MessageWorld): Promise<readonly unknown[]> {
  return (await rebuilt(on)).counts;
}

it("counts each multicast entry as the single send to its position the live code counts", async () => {
  await world.given(multicastTo("many", ["position-2", "position-3"]));
  const singles = messageWorld();
  try {
    await singles.given(single("to-2", "position-2"), single("to-3", "position-3"));
    const counts = await rebuiltCounts(world);
    expect(counts).toHaveLength(2);
    expect(counts).toEqual(await rebuiltCounts(singles));
  } finally {
    singles.dispose();
  }
});

it("rebuilds a mixed log of versions 2, 3 and 4 into the rows of the same sends made one at a time", async () => {
  const written = readEventFixture("MessageStored", 2);
  const { streamVersion: _version, sequence: _sequence, recordedAt: _at, ...older } = written;
  const people = { ...prior, stream: { kind: "message", id: "people" } };
  const many = ["position-3", "position-4"];
  await world.given(older, people, multicastTo("many", many));
  const singles = messageWorld();
  try {
    await singles.given(older, people, single("to-3", "position-3"), single("to-4", "position-4"));
    // The message alone takes no place among the mail not taken: only its deliveries' creations do.
    const alone = await rebuilt(world);
    expect(alone.counts).toHaveLength(4);
    expect(alone.notTaken).toEqual([]);
    expect(alone).toEqual(await rebuilt(singles));
    await world.given(...createdFor("many", many));
    const withDeliveries = await rebuilt(world);
    expect(withDeliveries.counts).toEqual(alone.counts);
    expect(withDeliveries.notTaken).toEqual(
      many.map((position) => ({ sender: "position-1", recipient: position, delivery_id: `d-many-${position}` })),
    );
    // A second rebuild over the same log writes the same rows.
    expect(await rebuilt(world)).toEqual(withDeliveries);
  } finally {
    singles.dispose();
  }
});

it("rebuilds the same counts after a membership change, resolving no team again", async () => {
  // build/payments holds position-2 and position-3 when the lead's message goes to the team.
  const applied = teamApplied("build", { lead: "position-2", worker: "position-3" });
  await world.given(applied, created("position-2", "lead"), created("position-3", "worker"));
  const sent = ["position-2", "position-3"];
  await world.given(multicastTo("many", sent, { kind: "team", team: "build/payments" }));
  const named = sent.map((position) => expect.objectContaining({ recipient_kind: "position", recipient: position }));
  const before = await rebuiltCounts(world);
  expect(before).toEqual(expect.arrayContaining(named));
  // A re-apply replaces the team's worker with a helper of the same role: position-3 is retired and position-4 joins.
  const document = normaliseTopology({
    topology: "build",
    teams: { payments: { lead: { role: "lead" }, helper: { role: "worker" } } },
  });
  if (!document.ok) throw new Error("The re-applied topology does not normalise");
  const lead = made(parsePositionKey("payments/lead"));
  const helper = made(parsePositionKey("payments/helper"));
  const worker = made(parsePositionKey("payments/worker"));
  const joined = created("position-4", "worker");
  await world.given(
    {
      ...applied,
      commandId: command("apply-build-2"),
      payload: {
        ...applied.payload,
        version: 2,
        document: document.value,
        grants: grantSet(document.value),
        positions: [
          { key: helper, id: made(positionId("position-4")) },
          { key: lead, id: made(positionId("position-2")) },
        ],
        added: [helper],
        kept: [lead],
        retired: [{ key: worker, id: made(positionId("position-3")) }],
      },
    },
    retired("position-3"),
    { ...joined, commandId: command("apply-build-2"), payload: { ...joined.payload, topologyVersion: 2, key: helper } },
  );
  const members = (await world.loadTopology(BUILD)).model.state;
  expect(members.status === "applied" && members.positions.map(({ id }) => id)).toEqual(["position-4", "position-2"]);
  const after = await rebuiltCounts(world);
  expect(after).toEqual(before);
  expect(after).not.toContainEqual(expect.objectContaining({ recipient: "position-4" }));
});

const unexpected = (): never => {
  throw new Error("unexpected access");
};

it.each([{ kind: "position", position: "p" }, first.recipient])(
  "copies the recorded collectBy to the $kind delivery",
  async (to) => {
    const collectBy = GIVEN_AT + 900_000;
    const payload = { ...common, to, stamp, collectBy, deliveries: [{ delivery: "d", recipient: to }] };
    const event = parseEvent(Message, { ...prior, v: 4, payload });
    const result = await world.inTransaction((core, tx) =>
      createDeliveries.decide(
        { load: (model, id) => core.load(tx, model, id), readIndex: unexpected },
        event,
        sendingAt(GIVEN_AT),
      ),
    );
    expect(made(result)).toMatchObject([
      { type: "DeliveryCreated", v: 4, stream: { id: "d" }, payload: { recipient: to, stamp, collectBy } },
    ]);
  },
);

it("creates each delivery with its own stamp even when the versions differ", async () => {
  const event = parseEvent(Message, { ...prior, v: 4, payload: multicast });
  const result = await world.inTransaction((core, tx) =>
    createDeliveries.decide(
      { load: (model, id) => core.load(tx, model, id), readIndex: unexpected },
      event,
      sendingAt(GIVEN_AT),
    ),
  );
  const events = made(result);
  expect(events).toHaveLength(2);
  for (const [index, entry] of multicast.deliveries.entries()) {
    expect(events[index]).toMatchObject({
      type: "DeliveryCreated",
      v: 4,
      stream: { id: entry.delivery },
      payload: { recipient: entry.recipient, stamp: entry.stamp },
    });
  }
});

it.each([BUILD, "other"])("checks the multicast topology (%s) on a person's retry", async (topology) => {
  const deliveries = [first, second].map((entry) => ({ ...entry, stamp: { ...entry.stamp, topology } }));
  const created = readEventFixture("DeliveryCreated", 3);
  await world.given(
    { ...prior, v: 4, payload: { ...multicast, deliveries } },
    ...deliveries.map(({ delivery, recipient, stamp }) => ({
      ...created,
      stream: { kind: "delivery", id: delivery },
      payload: { ...common, message: prior.stream.id, recipient, stamp },
    })),
    firstOwnerBound("sender"),
  );
  await world.inTransaction((_core, tx) =>
    recordOutcome(tx, {
      commandId: prior.commandId,
      commandName: "SendMessage",
      outcome: { kind: "events", first: 1, last: 3 },
      recordedAt: GIVEN_AT,
    }),
  );
  const retry = world.send(
    {
      commandId: prior.commandId,
      topology: BUILD,
      sender: { kind: "person", person: "sender" },
      to: { kind: "position", position: WORKER },
      kind: "inform",
      body: "retry",
    },
    sendingAt(2000),
  );
  if (topology === BUILD) {
    await expect(retry).resolves.toStrictEqual({
      ok: true,
      value: { message: prior.stream.id, deliveries: ["d-1", "d-2"] },
    });
  } else {
    await expect(retry).rejects.toThrow(/handled by SendMessage for another command/);
  }
});
