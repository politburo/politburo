import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eventFixture } from "../../test-support/fixtures/event-fixtures.ts";
import { type HttpWorld, httpWorld, type PostOptions, resultOf } from "../../test-support/http/http-world.ts";
import { messageWorld } from "../../test-support/message/message-world.ts";
import { command, made } from "../../test-support/topology/topology-world.ts";
import { SESSIONS_HEADER, SESSIONS_READS } from "../http-route/http-route.ts";
import { Message } from "../message/message.ts";
import { messageId } from "../message-id/message-id.ts";
import { parseEvent } from "../model/model.ts";
import type { Storage } from "../storage/storage.ts";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  issuedRoleInviteAnswer,
  reportedInAnswer,
  sentAnswer,
} from "./http-operations.ts";

let world: HttpWorld;
const topology = "build";
const owner = { person: "ada-credential" };
const headers = { [SESSIONS_HEADER]: SESSIONS_READS };
const team = { kind: "team", team: "payments" };
const as = (token: string) => ({ authorization: `Bearer ${token}` });
const session = (position: string, generation = 1) => ({ position, generation });
const list = (...sessions: readonly ReturnType<typeof session>[]) => ({ kind: "selection", sessions });
const roles = {
  boss: {
    grants: [
      { may: "direct", over: "team", to: ["worker"] },
      { may: "message", over: "team" },
    ],
  },
  worker: { grants: [{ may: "message", over: "team" }] },
  peer: { grants: [{ may: "message", over: "team" }] },
};
const base = {
  lead: { role: "boss" },
  worker: { role: "worker" },
  spare: { role: "worker" },
  pool: { role: "worker", up_to: 2 },
  teams: { child: { worker: { role: "worker" } } },
};
beforeEach(() => {
  world = httpWorld();
  world.host.identity.signIn(owner.person, "ada");
});
afterEach(() => world.dispose());

async function apply(positions: object = base, version = 0, custom: object = roles) {
  const document = { topology, roles: custom, teams: { payments: positions } };
  const result = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        { topology, baseVersion: version, commandId: `apply-${version}`, document },
        owner,
      ),
    ),
  );
  return (key: string) => {
    const id = result.positions.find((p) => p.key === `payments/${key}`)?.id;
    if (!id) throw new Error(`Missing position ${key}`);
    return id;
  };
}

async function report(position: string, id: string) {
  const { code } = issuedEnrolmentCodeAnswer.parse(
    resultOf(await world.post("issue_enrolment_code", { topology, commandId: `issue-${id}`, position }, owner)),
  );
  return reportedInAnswer.parse(resultOf(await world.post("report_in", { commandId: id, code })));
}

async function join(id: string, group = "payments/pool", inTopology = topology) {
  const { code } = issuedRoleInviteAnswer.parse(
    resultOf(await world.post("issue_role_invite", { topology: inTopology, commandId: `issue-${id}`, group }, owner)),
  );
  return reportedInAnswer.parse(resultOf(await world.post("report_in", { commandId: id, code })));
}

function send(commandId: string, to: object, caller: PostOptions = owner, kind = "direct") {
  return world.post("send", { topology, commandId, to, kind, body: "Check the build." }, { headers, ...caller });
}

const pool = { kind: "group", group: "payments/pool" };

it("reopens the group writer's v4 event without looking up its members", async () => {
  const id = await apply();
  const lead = await report(id("lead"), "lead");
  await join("first");
  await join("second");
  resultOf(await send("fixture", pool, as(lead.token)));
  const written = (await world.log()).find((event) => event.type === "MessageStored");
  if (written?.v !== 4) throw new Error("Missing v4 group send");
  const fixture = eventFixture(written, "group-writer");
  expect(fixture).toEqual(written);
  const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;
  const fresh = messageWorld();
  try {
    await fresh.record([event], recordedAt);
    expect(await fresh.log()).toEqual([{ ...fixture, sequence: 1 }]);
    expect((await fresh.loadMessage(made(messageId(fixture.stream.id)))).model.state).toEqual({
      status: "stored",
      ...fixture.payload,
    });
  } finally {
    fresh.dispose();
  }
});

it("reads only this group's ids in the transaction that appends the send and never on retry", async () => {
  const id = await apply({ ...base, other: base.pool });
  const previous = await report(id("lead"), "previous");
  const lead = await report(id("lead"), "lead");
  await join("other", "payments/other");
  // An identical group key in a different topology must not add even a candidate stream.
  const other = "parallel";
  resultOf(
    await world.post(
      "apply_topology",
      {
        topology: other,
        baseVersion: 0,
        commandId: "apply-parallel",
        document: { topology: other, roles, teams: { payments: base } },
      },
      owner,
    ),
  );
  await join("parallel-member", pool.group, other);
  const target = await join("target");
  const queries: string[][] = [];
  const streams = new Set<string>();
  const attempt = (generation = lead.generation) =>
    world.core(async (core, host, context) => {
      const storage: Storage = {
        transaction: (work) =>
          host.storage.transaction(async (tx) => {
            let queried = false;
            let appended = false;
            const result = await work({
              exec(sql, params) {
                if (sql.includes("INSERT INTO events")) appended = true;
                return tx.exec(sql, params);
              },
              async query(sql, params) {
                const rows = await tx.query(sql, params);
                if (sql.includes("FROM group_positions")) {
                  queried = true;
                  expect(params).toEqual([topology, pool.group]);
                  queries.push(rows.map((row) => String(row.position_id)));
                }
                if (sql.includes("FROM events WHERE stream_kind") && params[0] === "position")
                  streams.add(String(params[1]));
                return rows;
              },
            });
            if (queried) expect(appended).toBe(true);
            return result;
          }),
      };
      return core.sendMessage(
        { ...host, storage },
        {
          command: {
            commandId: command(`scoped-${generation}`),
            topology: made(core.topologyName(topology)),
            sender: { kind: "position", position: made(core.positionId(lead.position)), generation },
            to: { kind: "group", group: made(core.parseGroupKey(pool.group)) },
            kind: "direct",
            body: "Ready",
            readsSessions: true,
          },
          context,
        },
      );
    });
  expect(await attempt(previous.generation)).toEqual({ ok: false, error: { code: "message_sender_not_current" } });
  expect(queries).toEqual([]);
  expect(streams).toEqual(new Set([lead.position]));
  streams.clear();
  const first = made(await attempt());
  expect(first.deliveries).toHaveLength(1);
  expect(streams).toEqual(new Set([lead.position, target.position]));
  expect(made(await attempt())).toEqual(first);
  expect(queries).toEqual([[target.position]]);
});

it("fixes one group at send even beside another entry with the same role", async () => {
  const id = await apply({ ...base, other: base.pool });
  const lead = await report(id("lead"), "lead");
  const from = as(lead.token);
  await report(id("worker"), "numbered");
  await join("other", "payments/other");
  const first = await join("first");
  const second = await join("second");
  const sent = sentAnswer.parse(resultOf(await send("group", pool, from)));
  expect(sent.deliveries).toHaveLength(2);
  const event = (await world.log()).find((e) => e.type === "MessageStored");
  if (!event) throw new Error("No group send");
  const { payload } = parseEvent(Message, event);
  if (payload.stamp !== undefined) throw new Error("Shared group stamp");
  expect(payload.to).toEqual(pool);
  expect(payload.deliveries.map((d) => d.recipient)).toEqual(
    [first.position, second.position].sort().map((position) => ({ kind: "session", position, generation: 1 })),
  );
  for (const entry of payload.deliveries)
    expect(entry.stamp).toMatchObject({
      actedAs: "position",
      membership: { role: "boss", team: "payments" },
      grantKind: "direct",
    });
  expect((await world.post("hand_over", { commandId: "leave" }, as(first.token))).status).toBe(200);
  const later = await join("later");
  const before = await world.log();
  expect(resultOf(await send("group", pool, from))).toEqual(sent);
  for (const changed of [{ ...pool, group: "payments/other" }, team]) {
    expect((await send("group", changed, from)).body).toEqual({ error: { code: "send_request_changed" } });
  }
  expect(await world.log()).toEqual(before);
  const fresh = sentAnswer.parse(resultOf(await send("fresh", pool, as(second.token), "inform")));
  expect(fresh.deliveries).toHaveLength(1);
  expect((await world.log()).filter((e) => e.type === "DeliveryCreated").at(-1)).toMatchObject({
    payload: { recipient: { kind: "session", position: later.position, generation: 1 } },
  });
});

it("uses the sender's limit for the whole group and leaves a person's send independent", async () => {
  const id = await apply({ ...base, limits: { sender_per_hour: 1 } });
  const lead = await report(id("lead"), "lead");
  expect((await send("empty", pool)).body).toEqual({ error: { code: "message_recipient_unknown" } });
  await join("first");
  await join("second");
  const before = await world.log();
  expect((await send("too-many", pool, as(lead.token))).body).toEqual({
    error: { code: "message_too_many_recipients", selected: 2, maximum: 1 },
  });
  expect((await send("empty", pool)).body).toEqual({ error: { code: "message_recipient_unknown" } });
  expect(await world.log()).toEqual(before);
  expect(sentAnswer.parse(resultOf(await send("person", pool))).deliveries).toHaveLength(2);
});

it("refuses group sends without revealing members or sending partial mail", async () => {
  const id = await apply({ ...base, peers: { role: "peer", up_to: 2 } });
  const lead = await report(id("lead"), "lead");
  const first = await join("first");
  await join("peer", "payments/peers");
  const before = await world.log();
  expect((await send("no-grant", { ...pool, group: "payments/peers" }, as(lead.token))).body).toEqual({
    error: { code: "send_not_authorised", grantKind: "direct" },
  });
  expect((await send("only-self", pool, as(first.token), "inform")).body).toEqual({
    error: { code: "message_recipient_unknown" },
  });
  expect((await send("missing", { ...pool, group: "payments/missing" })).body).toEqual({
    error: { code: "message_recipient_unknown" },
  });
  expect((await send("old", pool, { ...owner, headers: {} })).body).toEqual({
    error: { code: "client_too_old_for_group" },
  });
  expect((await send("malformed", { ...pool, group: "pool" })).body).toMatchObject({
    error: { code: "request_invalid" },
  });
  expect(await world.log()).toEqual(before);
  await join("second");
  expect((await send("only-self", pool, as(first.token), "inform")).body).toEqual({
    error: { code: "message_recipient_unknown" },
  });
});

it("fixes team membership in one send and replays it after a join and a replacement", async () => {
  const id = await apply();
  const lead = await report(id("lead"), "lead");
  const worker = await report(id("worker"), "worker");
  await report(id("child/worker"), "child");
  const joined = await join("first");
  const from = as(lead.token);
  const sent = sentAnswer.parse(resultOf(await send("send", team, from)));
  expect(sent.deliveries).toHaveLength(2);
  const log = await world.log();
  const event = log.find((e) => e.type === "MessageStored");
  if (!event) throw new Error("No stored message");
  const { payload } = parseEvent(Message, event);
  if (payload.stamp !== undefined) throw new Error("Shared multicast stamp");
  expect(payload.to).toEqual(team);
  expect(payload.deliveries.map((d) => d.recipient)).toEqual(
    [worker.position, joined.position].sort().map((position) => ({ kind: "session", position, generation: 1 })),
  );
  const deliveries = log.filter((e) => e.type === "DeliveryCreated");
  expect(deliveries.map((e) => e.stream.id)).toEqual(sent.deliveries);
  for (const [index, entry] of payload.deliveries.entries()) {
    expect(deliveries[index]).toMatchObject({
      v: 4,
      stream: { id: entry.delivery },
      payload: { message: sent.message, recipient: entry.recipient, stamp: entry.stamp },
    });
  }
  await join("second");
  await report(worker.position, "replacement");
  const before = await world.log();
  expect(resultOf(await send("send", team, from))).toEqual(sent);
  expect((await send("send", { ...team, team: "payments/child" }, from)).body).toEqual({
    error: { code: "send_request_changed" },
  });
  expect((await send("send", list(session(worker.position)), from)).body).toMatchObject({
    error: { code: "send_request_changed" },
  });
  expect(await world.log()).toEqual(before);
  expect(sentAnswer.parse(resultOf(await send("again", team, from))).deliveries).toHaveLength(3);
});

it("reports every stale request entry without a successor, and an owner can select across teams", async () => {
  const id = await apply();
  const worker = id("worker"),
    child = id("child/worker");
  await report(worker, "first");
  await report(child, "child");
  await report(worker, "next");
  const stale = [worker, child].sort().map((position) => session(position, position === worker ? 1 : 7));
  const answer = await send("stale", list(...stale));
  expect(answer.status).toBe(409);
  expect(answer.body).toMatchObject({ error: { code: "message_selection_stale", stale } });
  expect(JSON.stringify(answer.body)).not.toContain('"generation":2');
  const exact = list(session(child), session(worker, 2));
  expect((await send("stale", exact)).body).toMatchObject({ error: { code: "send_request_changed" } });
  expect(sentAnswer.parse(resultOf(await send("current", exact))).deliveries).toHaveLength(2);
  const before = await world.log();
  expect(before.filter((e) => e.type === "MessageStored")).toHaveLength(1);
  // Vary one part of the reviewed list at a time, keeping the successful command id.
  for (const changed of [
    list(session(worker, 2), session(child)),
    list(session(id("spare")), session(worker, 2)),
    list(session(child), session(worker, 3)),
  ]) {
    expect((await send("current", changed)).body).toEqual({ error: { code: "send_request_changed" } });
  }
  expect(await world.log()).toEqual(before);
});

it("reveals no bindings or recipients when one grant fails, even beside a stale selection", async () => {
  const id = await apply({ ...base, early: base.worker, peer: { role: "peer" } });
  const lead = await report(id("lead"), "lead");
  await report(id("early"), "worker");
  await report(id("peer"), "peer");
  // Check the allowed stale entry before the forbidden one in position id order.
  expect(id("early") < id("peer")).toBe(true);
  const before = await world.log();
  for (const [i, to] of [team, list(session(id("early"), 3), session(id("peer")))].entries()) {
    const answer = await send(`refuse-${i}`, to, as(lead.token));
    expect(answer.status).toBe(403);
    expect(answer.body).toEqual({ error: { code: "send_not_authorised", grantKind: "direct" } });
  }
  expect(await world.log()).toEqual(before);
});

it("refuses empty teams, self, duplicates, unknown positions and clients without session returns", async () => {
  const id = await apply();
  const lead = await report(id("lead"), "lead");
  const from = as(lead.token);
  const before = await world.log();
  expect((await send("empty", team, from)).body).toMatchObject({ error: { code: "message_recipient_unknown" } });
  expect((await send("self", list(session(lead.position)), from)).body).toMatchObject({
    error: { code: "message_selection_invalid" },
  });
  expect((await send("duplicate", list(session(id("worker")), session(id("worker"), 2)))).body).toMatchObject({
    error: { code: "message_selection_invalid" },
  });
  expect((await send("missing", list(session("missing")))).body).toMatchObject({
    error: { code: "message_recipient_unknown" },
  });
  expect((await send("old", team, { ...owner, headers: {} })).body).toMatchObject({
    error: { code: "client_too_old_for_group" },
  });
  expect((await send("none", list())).body).toMatchObject({ error: { code: "request_invalid" } });
  expect((await send("many", list(...Array.from({ length: 31 }, (_, i) => session(String(i)))))).body).toMatchObject({
    error: { code: "request_invalid" },
  });
  expect(await world.log()).toEqual(before);
  await report(id("worker"), "late");
  expect((await send("empty", team, from)).body).toMatchObject({ error: { code: "message_recipient_unknown" } });
});

it("refuses the whole list on a drain and excludes the draining position from its team", async () => {
  const id = await apply();
  await report(id("worker"), "worker");
  await report(id("lead"), "lead");
  const { worker: _removed, ...remaining } = base;
  await apply(remaining, 1);
  const before = await world.log();
  expect((await send("list", list(session(id("worker")), session(id("lead"))))).body).toHaveProperty("error", {
    code: "position_draining",
  });
  expect(await world.log()).toEqual(before);
  expect(sentAnswer.parse(resultOf(await send("team", team))).deliveries).toHaveLength(1);
});

it("exempts only one-way pairs from the directive day and records each grant separately", async () => {
  const id = await apply(
    { lead: base.lead, worker: base.worker, peer: { role: "peer" }, limits: { pair_per_day: 1 } },
    0,
    {
      ...roles,
      boss: {
        grants: [
          { may: "direct", over: "team", to: ["worker"] },
          { may: "direct", over: "team", to: ["peer"] },
        ],
      },
      peer: { grants: [{ may: "direct", over: "team", to: ["boss"] }] },
    },
  );
  const from = as((await report(id("lead"), "lead")).token);
  await report(id("worker"), "worker");
  await report(id("peer"), "peer");
  const one = list(session(id("worker")));
  resultOf(await send("prime", one, from));
  const sent = sentAnswer.parse(resultOf(await send("mixed", team, from)));
  expect(sent.deliveries).toHaveLength(2);
  const before = await world.log();
  const event = before.find((e) => e.stream.id === sent.message && e.type === "MessageStored");
  if (!event) throw new Error("No mixed message");
  const { payload } = parseEvent(Message, event);
  if (payload.stamp !== undefined) throw new Error("Shared multicast stamp");
  for (const entry of payload.deliveries) {
    expect(entry.stamp).toMatchObject({
      actedAs: "position",
      membership: { role: "boss", team: "payments" },
      grantKind: "direct",
    });
    const created = before.find((e) => e.stream.id === entry.delivery && e.type === "DeliveryCreated");
    expect(created?.payload).toMatchObject({ stamp: entry.stamp, recipient: entry.recipient });
  }
  expect((await send("over", team, from)).body).toMatchObject({
    error: { code: "send_limit_reached", limit: "pair_per_day", recipient: { kind: "position", position: id("peer") } },
  });
  expect(await world.log()).toEqual(before);
  resultOf(await send("again", one, from));
});

it("suggests a directive only when the sender can direct the entire set", async () => {
  const id = await apply({ lead: base.lead, worker: base.worker, peer: { role: "peer" }, limits: { pair_per_day: 1 } });
  const from = as((await report(id("lead"), "lead")).token);
  await report(id("worker"), "worker");
  await report(id("peer"), "peer");
  const one = list(session(id("worker")));
  resultOf(await send("prime", one, from));
  const alone = await send("alone", one, from, "inform");
  expect(alone.body).toMatchObject({
    error: { code: "send_limit_reached", limit: "pair_per_day", directivePasses: true },
  });
  const both = await send("both", team, from, "inform");
  expect(both.body).toMatchObject({ error: { code: "send_limit_reached", limit: "pair_per_day" } });
  expect(both.body).not.toHaveProperty("error.directivePasses");
});

it("replies to the original sender alone and never includes source events in the result", async () => {
  const id = await apply();
  const lead = await report(id("lead"), "lead");
  const worker = await report(id("worker"), "worker");
  await report(id("spare"), "spare");
  const sent = sentAnswer.parse(resultOf(await send("original", team, as(lead.token))));
  expect(sent.deliveries).toHaveLength(2);
  const log = await world.log();
  const stored = log.find((e) => e.type === "MessageStored" && e.stream.id === sent.message);
  if (!stored) throw new Error("No message");
  const source = parseEvent(Message, stored).payload.deliveries.find(
    ({ recipient }) => recipient.kind === "session" && recipient.position === worker.position,
  )?.delivery;
  if (!source) throw new Error("No worker delivery");
  const reply = (commandId: string, to: object) =>
    world.post(
      "reply",
      { commandId, topology, source, to, kind: "inform", body: "Done." },
      { ...as(worker.token), headers },
    );
  for (const to of [team, list(session(lead.position))]) {
    expect((await reply("invalid", to)).body).toMatchObject({ error: { code: "request_invalid" } });
  }
  expect(await world.log()).toEqual(log);
  const exact = { kind: "session", position: lead.position, generation: 1 };
  const answer = sentAnswer.parse(resultOf(await reply("reply", exact)));
  expect(answer.deliveries).toHaveLength(1);
  expect(answer.deliveries).not.toContain(source);
  expect((await world.log()).slice(log.length)).toMatchObject([
    { type: "MessageStored", payload: { to: exact } },
    { type: "DeliveryCreated", stream: { id: answer.deliveries[0] }, payload: { recipient: exact } },
    { type: "DeliveryHandedOver", stream: { id: source } },
    { type: "ReceiptAcked", stream: { id: source } },
  ]);
  expect(resultOf(await reply("reply", exact))).toEqual(answer);
});

it("lets a draining sender inform only a set made entirely of supervisors", async () => {
  const id = await apply();
  const worker = await report(id("worker"), "worker");
  await report(id("lead"), "lead");
  await report(id("spare"), "spare");
  const { worker: _removed, ...remaining } = base;
  await apply(remaining, 1);
  const from = as(worker.token);
  const before = await world.log();
  expect((await send("whole", team, from, "inform")).body).toHaveProperty("error", { code: "position_draining" });
  const supervisors = list(session(id("lead")));
  expect((await send("direct", supervisors, from)).body).toHaveProperty("error", { code: "position_draining" });
  expect(await world.log()).toEqual(before);
  expect(sentAnswer.parse(resultOf(await send("inform", supervisors, from, "inform"))).deliveries).toHaveLength(1);
});

it("rejects a cross-topology selection as unknown and refuses mixed addresses at the boundary", async () => {
  const id = await apply();
  await report(id("worker"), "worker");
  const elsewhere = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        {
          topology: "other",
          baseVersion: 0,
          commandId: "other",
          document: { topology: "other", teams: { tools: { worker: { role: "worker" } } } },
        },
        owner,
      ),
    ),
  );
  const other = elsewhere.positions[0];
  if (!other) throw new Error("Missing position");
  const before = await world.log();
  expect((await send("foreign", list(session(id("worker")), session(other.id)))).body).toHaveProperty("error", {
    code: "message_recipient_unknown",
  });
  for (const [index, to] of [
    { ...team, sessions: [session(id("worker"))] },
    { ...pool, team: team.team },
    { ...pool, sessions: [session(id("worker"))] },
    list(session(id("worker"), 0)),
    { ...list(session(id("worker"))), team: "payments" },
  ].entries()) {
    expect((await send(`invalid-${index}`, to)).body).toMatchObject({ error: { code: "request_invalid" } });
  }
  expect(await world.log()).toEqual(before);
});

describe("the original sender's whole message", () => {
  function open(message: string, caller: PostOptions, name = topology) {
    return world.post("fetch_sent", { topology: name, message }, caller);
  }
  it("shows a full team beyond a sent page, by original session only", async () => {
    const id = await apply({ ...base, pool: { role: "worker", up_to: 21 } });
    const lead = await report(id("lead"), "lead");
    const recipients = [];
    for (let n = 0; n < 21; n++) recipients.push(await join(`member-${n}`));
    const sent = sentAnswer.parse(resultOf(await send("team", team, as(lead.token))));
    const before = await world.log();
    expect(sent.deliveries).toHaveLength(21);
    const positions = recipients.map((member) => member.position).sort();
    expect(resultOf(await open(sent.message, as(lead.token)))).toEqual({
      message: sent.message,
      to: team,
      kind: "direct",
      deliveries: sent.deliveries.map((delivery, index) => ({
        delivery,
        recipient: { kind: "position", position: positions[index], generation: 1 },
        state: "created",
      })),
    });
    const unknown = { error: { code: "delivery_unknown" } };
    const [first] = recipients;
    if (!first) throw new Error("No recipient");
    expect((await open(sent.message, as(first.token))).body).toEqual(unknown);
    expect((await open(sent.message, owner)).body).toEqual(unknown);
    expect((await open("missing", as(lead.token))).body).toEqual(unknown);
    expect((await open(sent.message, as(lead.mailboxToken.text))).status).not.toBe(200);
    expect(await world.log()).toEqual(before);
    const replacement = await report(id("lead"), "next");
    expect((await open(sent.message, as(replacement.token))).body).toEqual(unknown);
    expect((await open(sent.message, as(lead.token))).status).not.toBe(200);
  });

  it("checks the sending person's identity, topology and continuing role", async () => {
    await apply();
    const member = await join("member");
    const other = { person: "other-credential" };
    world.host.identity.signIn(other.person, "viewer");
    resultOf(
      await world.post(
        "apply_topology",
        {
          commandId: "parallel",
          topology: "parallel",
          baseVersion: 0,
          document: { topology: "parallel", roles, teams: { payments: base } },
        },
        other,
      ),
    );
    const role = { topology, person: "viewer", role: "admin" };
    resultOf(await world.post("bind_role", { ...role, commandId: "add" }, owner));
    const single = sentAnswer.parse(
      resultOf(await send("single", { kind: "position", position: member.position }, other, "inform")),
    );
    expect((await open(single.message, other, "parallel")).body).toEqual({ error: { code: "delivery_unknown" } });
    const sent = sentAnswer.parse(resultOf(await send("by-person", pool, other, "inform")));
    expect(resultOf(await open(sent.message, other))).toEqual({
      message: sent.message,
      kind: "inform",
      to: pool,
      deliveries: [
        {
          delivery: sent.deliveries[0],
          state: "created",
          recipient: { kind: "position", position: member.position, generation: 1 },
        },
      ],
    });
    for (const denied of [
      await open(sent.message, other, "parallel"),
      await open(sent.message, owner),
      await open(sent.message, as(member.token)),
    ]) {
      expect(denied.body).toEqual({ error: { code: "delivery_unknown" } });
    }
    resultOf(await world.post("unbind_role", { ...role, commandId: "remove" }, owner));
    expect((await open(sent.message, other)).body).toEqual({ error: { code: "mailbox_unknown" } });
  });

  it("returns an unoccupied numbered position's delivery untaken when an apply removes it", async () => {
    const id = await apply();
    const lead = await report(id("lead"), "lead");
    const to = { kind: "position", position: id("worker") };
    const sent = sentAnswer.parse(resultOf(await send("numbered", to, as(lead.token))));
    const { worker: _removed, ...remaining } = base;
    await apply(remaining, 1);
    expect(resultOf(await open(sent.message, as(lead.token)))).toEqual({
      message: sent.message,
      kind: "direct",
      to,
      deliveries: [
        { delivery: sent.deliveries[0], recipient: to, state: "returned", reason: "no_session", taken: false },
      ],
    });
  });

  it("keeps the reference and original recipients after another session joins the group", async () => {
    const id = await apply();
    const lead = await report(id("lead"), "lead");
    const first = await join("first");
    const reference = "urn:sample";
    const sent = sentAnswer.parse(
      resultOf(
        await world.post(
          "send",
          {
            topology,
            commandId: "reference",
            to: pool,
            kind: "direct",
            body: "Check the build.",
            reference,
          },
          { headers, ...as(lead.token) },
        ),
      ),
    );
    await join("later");
    expect(resultOf(await open(sent.message, as(lead.token)))).toEqual({
      message: sent.message,
      kind: "direct",
      reference,
      to: pool,
      deliveries: [
        {
          delivery: sent.deliveries[0],
          recipient: { kind: "position", position: first.position, generation: 1 },
          state: "created",
        },
      ],
    });
  });

  it("shows a person by role alone", async () => {
    const id = await apply();
    const lead = await report(id("lead"), "lead");
    const to = { kind: "person_role", role: "owner" };
    const sent = sentAnswer.parse(resultOf(await send("owners", to, as(lead.token), "inform")));
    expect(resultOf(await open(sent.message, as(lead.token)))).toEqual({
      message: sent.message,
      kind: "inform",
      to,
      deliveries: [{ delivery: sent.deliveries[0], state: "created", recipient: { kind: "person", role: "owner" } }],
    });
  });

  it("keeps the original selection and generation through receipt, done and both kinds of return", async () => {
    const id = await apply();
    const lead = await report(id("lead"), "lead");
    const worker = await report(id("worker"), "worker");
    const selection = list(session(worker.position));
    const sendOne = async (name: string) => sentAnswer.parse(resultOf(await send(name, selection, as(lead.token))));
    const done = await sendOne("done");
    const taken = await sendOne("taken");
    const waiting = await sendOne("waiting");
    const view = async (message: string) => resultOf(await open(message, as(lead.token)));
    for (const item of [done, taken]) {
      const delivery = item.deliveries[0];
      resultOf(await world.post("fetch", { topology, delivery }, as(worker.token)));
      expect(await view(item.message)).toMatchObject({ deliveries: [{ state: "handed_over" }] });
      resultOf(await world.post("ack_receipt", { topology, commandId: `ack-${delivery}`, delivery }, as(worker.token)));
      expect(await view(item.message)).toMatchObject({ deliveries: [{ state: "receipt_acked" }] });
    }
    resultOf(
      await world.post(
        "ack_processing",
        { topology, commandId: "finish", delivery: done.deliveries[0], outcome: "finished" },
        as(worker.token),
      ),
    );
    await report(id("worker"), "next");
    expect(await view(taken.message)).toMatchObject({ deliveries: [{ state: "receipt_acked" }] });
    expect(await view(waiting.message)).toMatchObject({ deliveries: [{ state: "created" }] });
    await world.core((core, host, context) =>
      core.runDue(host, {
        context,
        passedOver: (passed) => {
          throw passed.error;
        },
      }),
    );
    for (const item of [done, taken, waiting]) {
      expect(await view(item.message)).toEqual({
        message: item.message,
        kind: "direct",
        to: { kind: "selection" },
        deliveries: [
          {
            delivery: item.deliveries[0],
            recipient: { kind: "position", position: worker.position, generation: 1 },
            ...(item === done
              ? { state: "done" }
              : { state: "returned", reason: "session_replaced", taken: item === taken }),
          },
        ],
      });
    }
  });
});

it("accepts a deadline for one position in a group", async () => {
  await apply();
  const member = await join("limited");
  const sent = resultOf(
    await world.post(
      "send",
      {
        topology,
        commandId: "limited-send",
        to: { kind: "position", position: member.position },
        kind: "direct",
        body: "Check the build.",
        collectWithin: 900_000,
      },
      { ...owner, headers },
    ),
  );
  expect(sent).toMatchObject({ collectBy: 910_000, deliveries: [expect.any(String)] });
});
