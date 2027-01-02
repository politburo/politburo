import { afterEach, beforeEach, expect, it } from "vitest";
import { type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  issuedRoleInviteAnswer,
  listedPositionsAnswer,
  receivedAnswer,
  reportedInAnswer,
  sentAnswer,
  topologyPlanAnswer,
} from "../http-operations/http-operations.ts";
import type { Storage } from "../storage/storage.ts";
import type { TreeSelection } from "./workspace-tree.ts";

let world: HttpWorld;
const ada = { person: "ada" };
const bea = { person: "bea" };
beforeEach(() => {
  world = httpWorld();
  for (const who of ["ada", "bea"]) world.host.identity.signIn(who, who);
});
afterEach(() => world.dispose());

async function apply(topology: string, worker: object, owner = ada) {
  resultOf(
    await world.post(
      "apply_topology",
      {
        commandId: `apply-${topology}`,
        topology,
        baseVersion: 0,
        document: { topology, teams: { payments: { worker } } },
      },
      owner,
    ),
  );
}

async function read(person = "ada", now = 20_000, selection?: TreeSelection) {
  const statements: string[] = [];
  let transactions = 0;
  let rows = 0;
  const tree = await world.core((core, host, context) => {
    const storage: Storage = {
      transaction(work) {
        transactions++;
        return host.storage.transaction((tx) =>
          work({
            exec: async () => {
              throw new Error("Tree wrote to storage");
            },
            async query(sql, params) {
              statements.push(sql);
              const result = await tx.query(sql, params);
              rows += result.length;
              return result;
            },
          }),
        );
      },
    };
    return core.workspaceTree({ storage }, { person, now: context.now, ...(selection ? { selection } : {}) });
  }, now);
  expect(transactions).toBe(1);
  return { tree, statements, rows };
}

it("reads positions only for current grants and stops on loss of the last one", async () => {
  await apply("build", { role: "worker" });
  await apply("hidden", { role: "worker", count: 4 }, bea);
  const { tree, statements } = await read();
  expect(tree).toMatchObject({
    at: 20_000,
    topologies: [
      { name: "build", positions: [{ key: "payments/worker", state: "vacant", present: false, listening: false }] },
    ],
  });
  expect(JSON.stringify(tree)).not.toContain("hidden");
  expect(statements.filter((s) => s.includes("FROM position_list"))).toHaveLength(1);
  resultOf(await world.post("bind_role", { commandId: "bind", topology: "build", person: "bea", role: "owner" }, ada));
  resultOf(
    await world.post("unbind_role", { commandId: "unbind", topology: "build", person: "ada", role: "owner" }, bea),
  );
  expect((await read()).tree).toBeUndefined();
});

it("uses the same number of statements at one and forty positions", async () => {
  await apply("one", { role: "worker", count: 1 });
  await apply("forty", { role: "worker", count: 40 }, bea);
  const one = await read();
  const forty = await read("bea");
  expect(one.tree?.topologies[0]?.positions).toHaveLength(1);
  expect(forty.tree?.topologies[0]?.positions).toHaveLength(40);
  expect(forty.statements).toHaveLength(one.statements.length);
  for (const [plain, person] of [
    [one, "ada"],
    [forty, "bea"],
  ] as const) {
    const topology = plain.tree?.topologies[0];
    const position = topology?.positions.at(-1)?.id;
    if (!topology || !position) throw new Error("Missing worker");
    const selection = { topology: topology.name, to: { kind: "position", position } } as const;
    const selected = await read(person, 20000, selection);
    expect(selected.tree?.target).toEqual({ ...selection, actions: ["inform", "direct"] });
    expect(selected.statements.length - plain.statements.length).toBe(2);
    expect(selected.rows - plain.rows).toBe(2);
  }
});

it("keeps empty groups and gives each current member its own immutable id", async () => {
  await apply("build", { role: "worker", up_to: 3 });
  const group = "payments/worker";
  expect((await read()).tree?.topologies[0]).toMatchObject({
    groups: [{ key: group, occupied: 0, ceiling: 3 }],
    positions: [],
  });
  const issued = issuedRoleInviteAnswer.parse(
    resultOf(await world.post("issue_role_invite", { commandId: "issue", topology: "build", group }, ada)),
  );
  const joined = reportedInAnswer.parse(
    resultOf(await world.post("report_in", { commandId: "join", code: issued.code })),
  );
  const shown = (await read()).tree?.topologies[0];
  expect(shown).toMatchObject({
    groups: [{ key: group, occupied: 1 }],
    positions: [{ id: joined.position, group, generation: 1, present: true, listening: false }],
  });
  expect(shown?.positions[0]).not.toHaveProperty("lastAskedAt");
});

it("keeps retirement by id when a later position reuses a name, and separates listening from presence", async () => {
  await apply("build", { role: "worker" });
  const original = (await read()).tree?.topologies[0]?.positions[0];
  if (!original) throw new Error("No position");
  await world.core((_, host) =>
    host.storage.transaction(async (tx) => {
      await tx.exec("UPDATE position_list SET retired_in=2 WHERE position_id=?", [original.id]);
      await tx.exec(
        "INSERT INTO position_list(sequence,position_id,topology,key,team,role,generation,topology_version) SELECT sequence+1,'new-worker',topology,key,team,role,2,3 FROM position_list WHERE position_id=?",
        [original.id],
      );
      await tx.exec(
        "INSERT INTO last_heard(position_id,generation,heard_at,asked_at) VALUES ('new-worker',2,10000,10000)",
        [],
      );
    }),
  );
  const former = { topology: "build", to: { kind: "position", position: original.id } } as const;
  expect((await read("ada", 20000, former)).tree?.target).toBeUndefined();
  await world.core((_, host) =>
    host.storage.transaction(async (tx) => {
      await tx.exec("INSERT INTO workspace_closed(only,closed_at) VALUES (1,20000)", []);
    }),
  );
  const { tree } = await read("ada", 1_000_000);
  expect(tree).toMatchObject({
    closedAt: 20000,
    topologies: [
      {
        positions: [
          { id: original.id, key: original.key, state: "retired", retiredIn: 2, present: false, listening: false },
          {
            id: "new-worker",
            key: original.key,
            state: "bound",
            generation: 2,
            present: false,
            listening: true,
            lastHeardAt: 10000,
            lastAskedAt: 10000,
          },
        ],
      },
    ],
  });
  await world.core((_, host) =>
    host.storage.transaction(async (tx) => {
      await tx.exec("UPDATE last_heard SET heard_at=2000000 WHERE position_id='new-worker'", []);
      await tx.exec(
        "UPDATE position_list SET draining_since=2000000,drain_ends_by=3000000 WHERE position_id='new-worker'",
        [],
      );
    }),
  );
  expect((await read("ada", 2_000_001)).tree?.topologies[0]?.positions[1]).toMatchObject({
    state: "draining",
    present: true,
    listening: false,
    lastAskedAt: 10000,
    lastHeardAt: 2000000,
  });
});

async function copyTo(id: string, sequence: number, generation: number | null) {
  await world.core((_, host) =>
    host.storage.transaction(async (tx) => {
      await tx.exec(
        `INSERT INTO inbox(sequence,delivery_id,mailbox,message_id,recipient,sender,kind,body_bytes,created_at,state,recipient_generation)
       VALUES (?,?,?,?,'{}','{}','inform',0,1,'created',?)`,
        [sequence, `copy-${sequence}`, JSON.stringify(["position", id]), `message-${sequence}`, generation],
      );
    }),
  );
}

it.each([100, 101])("returns each of %i positions once and includes the last mailbox", async (size) => {
  const payments = { worker: { role: "worker", count: 100 }, ...(size === 101 ? { lead: { role: "lead" } } : {}) };
  const { positions } = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        {
          commandId: "apply",
          topology: "build",
          baseVersion: 0,
          document: { topology: "build", teams: { payments } },
        },
        ada,
      ),
    ),
  );
  expect(positions).toHaveLength(size);
  const last = positions.at(-1);
  if (!last) throw new Error("Missing last position");
  await copyTo(last.id, 1, null);
  const rows = (await read()).tree?.topologies[0]?.positions;
  expect(rows?.map((row) => row.id)).toEqual(positions.map((row) => row.id));
  expect(rows?.at(-1)).toMatchObject({ id: last.id, unread: 1 });
});

it("keeps a lapse until a later ask from the current generation, even with no unread mail", async () => {
  await apply("build", { role: "worker" });
  await world.core((_, host) =>
    host.storage.transaction(async (tx) => {
      await tx.exec("UPDATE position_list SET generation=2,lapse_generation=2,lapse_asked_at=100", []);
      await tx.exec(
        "INSERT INTO last_heard(position_id,generation,heard_at,asked_at) SELECT position_id,1,101,101 FROM position_list",
        [],
      );
    }),
  );
  const row = async () => (await read()).tree?.topologies[0]?.positions[0];
  const lapsed = { unread: 0, unattended: true, reason: "lapse" };
  const previous = await row();
  expect(previous).toMatchObject(lapsed);
  expect(previous).not.toHaveProperty("lastAskedAt");
  const ask = async (at: number) =>
    world.core((_, host) =>
      host.storage.transaction(async (tx) => {
        await tx.exec("UPDATE last_heard SET generation=2,asked_at=?", [at]);
      }),
    );
  await ask(100);
  expect(await row()).toMatchObject({ ...lapsed, lastAskedAt: 100 });
  await ask(101);
  const cleared = await row();
  expect(cleared).toMatchObject({ lastAskedAt: 101, unattended: false });
  expect(cleared).not.toHaveProperty("reason");
});

it("counts only live members while keeping retired group members by id", async () => {
  await apply("build", { role: "worker", up_to: 3 });
  const group = "payments/worker";
  const issued = issuedRoleInviteAnswer.parse(
    resultOf(await world.post("issue_role_invite", { commandId: "issue", topology: "build", group, uses: 2 }, ada)),
  );
  const join = async (commandId: string) =>
    reportedInAnswer.parse(resultOf(await world.post("report_in", { commandId, code: issued.code }))).position;
  const retired = await join("first");
  const current = await join("second");
  await world.core((_, host) =>
    host.storage.transaction(async (tx) => {
      await tx.exec("UPDATE position_list SET retired_in=2,generation=NULL WHERE position_id=?", [retired]);
    }),
  );
  expect((await read()).tree?.topologies[0]).toMatchObject({
    groups: [{ key: group, occupied: 1, ceiling: 3 }],
    positions: [
      { id: retired, group, state: "retired" },
      { id: current, group, state: "bound" },
    ],
  });
});

it("matches the list during replacement before old session copies return", async () => {
  await apply("build", { role: "worker" });
  const original = (await read()).tree?.topologies[0]?.positions[0];
  if (!original) throw new Error("No position");
  await world.core((_, host) =>
    host.storage.transaction(async (tx) => {
      await tx.exec("UPDATE position_list SET generation=2", []);
    }),
  );
  await copyTo(original.id, 1, 1);
  await copyTo(original.id, 2, 2);
  const listed = listedPositionsAnswer.parse(
    resultOf(
      await world.post(
        "list_positions",
        { topology: "build", after: 0 },
        { ...ada, now: 20000, headers: { "politburo-charter": "reads" } },
      ),
    ),
  );
  expect(listed.positions[0]).toMatchObject({ generation: 2, mail: { unread: 1 } });
  expect((await read()).tree?.topologies[0]?.positions[0]).toMatchObject({
    id: original.id,
    generation: 2,
    unread: listed.positions[0]?.mail?.unread,
  });
});

it("drops an immediately ended group member but keeps one retired after a drain", async () => {
  await apply("build", { role: "worker", up_to: 3 });
  const group = "payments/worker";
  const issued = issuedRoleInviteAnswer.parse(
    resultOf(await world.post("issue_role_invite", { commandId: "issue", topology: "build", group, uses: 2 }, ada)),
  );
  const join = async (commandId: string) =>
    reportedInAnswer.parse(resultOf(await world.post("report_in", { commandId, code: issued.code }))).position;
  const ended = await join("first");
  const kept = await join("second");
  const topology = "build";
  resultOf(await world.post("end_session", { topology, commandId: "end", position: ended }, ada));
  expect((await read()).tree?.topologies[0]).toMatchObject({
    groups: [{ key: group, occupied: 1 }],
    positions: [{ id: kept, state: "bound" }],
  });
  const reader = { ...ada, headers: { "politburo-charter": "reads" } };
  const document = { topology, teams: { payments: {} } };
  const plan = topologyPlanAnswer.parse(resultOf(await world.post("plan_topology", { topology, document }, reader)));
  resultOf(
    await world.post(
      "apply_topology",
      { topology, document, commandId: "remove", baseVersion: 1, planHash: plan.hash },
      reader,
    ),
  );
  const session = { topology, to: { kind: "session", position: kept, generation: 1 } } as const;
  const seat = { topology, to: { kind: "position", position: kept } } as const;
  expect((await read("ada", 20000, seat)).tree?.target).toBeUndefined();
  expect((await read("ada", 20000, session)).tree?.target).toEqual({ ...session, actions: ["inform", "direct"] });
  expect((await read()).tree?.topologies[0]?.positions).toMatchObject([{ id: kept, state: "draining" }]);
  resultOf(await world.post("end_drain", { topology, commandId: "finish", position: kept }, ada));
  expect((await read("ada", 20000, session)).tree?.target).toBeUndefined();
  expect((await read()).tree?.topologies[0]?.positions).toMatchObject([
    { id: kept, state: "retired", retiredIn: 2, unread: 0, unattended: false },
  ]);
});

async function bind(position: string, name: string) {
  const { code } = issuedEnrolmentCodeAnswer.parse(
    resultOf(
      await world.post("issue_enrolment_code", { commandId: `issue-${name}`, position, topology: "build" }, ada),
    ),
  );
  return reportedInAnswer.parse(resultOf(await world.post("report_in", { commandId: `join-${name}`, code })));
}

it("only an explicit position can wait for a holder and a session choice never follows a replacement", async () => {
  await apply("build", { role: "worker" });
  const position = (await read()).tree?.topologies[0]?.positions[0]?.id;
  if (!position) throw new Error("Missing worker");
  const seat = { topology: "build", to: { kind: "position", position } } as const;
  const first = { topology: "build", to: { kind: "session", position, generation: 1 } } as const;
  expect((await read("ada", 20000, seat)).tree?.target).toEqual({ ...seat, actions: ["inform", "direct"] });
  expect((await read("ada", 20000, first)).tree?.target).toBeUndefined();
  const waiting = sentAnswer.parse(
    resultOf(await world.post("send", { commandId: "wait", ...seat, kind: "inform", body: "waiting" }, ada)),
  );
  const holder = await bind(position, "first");
  const arrived = receivedAnswer.parse(
    resultOf(await world.post("receive", { topology: "build", after: 0 }, { authorization: `Bearer ${holder.token}` })),
  );
  expect(arrived.notices.map((notice) => notice.delivery)).toEqual(waiting.deliveries);
  const incoming = sentAnswer.parse(
    resultOf(
      await world.post(
        "send",
        {
          commandId: "incoming",
          topology: "build",
          to: { kind: "person_role", role: "owner" },
          kind: "inform",
          body: "review",
        },
        { authorization: `Bearer ${holder.token}` },
      ),
    ),
  );
  const source = incoming.deliveries[0];
  if (!source) throw new Error("Missing reply source");
  const plain = await read();
  const selected = await read("ada", 20000, first);
  expect(selected.statements.length - plain.statements.length).toBe(2);
  expect(selected.rows - plain.rows).toBe(3);
  expect(selected.tree?.target).toEqual({ ...first, actions: ["inform", "direct"] });
  expect((await read("ada", 20000, { ...first, topology: "other" })).tree?.target).toBeUndefined();
  await bind(position, "second");
  expect((await read("ada", 20000, first)).tree?.target).toBeUndefined();
  expect((await read("ada", 20000, seat)).tree?.target).toEqual({ ...seat, actions: ["inform", "direct"] });
  const reply = { ...first, source, kind: "inform", body: "reply" };
  const before = (await world.log()).length;
  const staleReply = await world.post("reply", { ...reply, commandId: "stale-reply" }, ada);
  expect(staleReply.body).toMatchObject({ error: { code: "message_recipient_session_not_current" } });
  const substitute = await world.post(
    "reply",
    { ...reply, commandId: "changed", to: { ...first.to, generation: 2 } },
    ada,
  );
  expect(substitute.body).toMatchObject({ error: { code: "reply_target_mismatch" } });
  const stale = await world.post("send", { commandId: "stale", ...first, kind: "inform", body: "hello" }, ada);
  expect(stale.body).toMatchObject({ error: { code: "message_recipient_session_not_current" } });
  expect(await world.log()).toHaveLength(before);
});

it("checks each action again after a downgrade and loss of one topology", async () => {
  await apply("build", { role: "worker" });
  await apply("other", { role: "worker" }, bea);
  const position = (await read()).tree?.topologies[0]?.positions[0]?.id;
  if (!position) throw new Error("Missing worker");
  const choice = { topology: "build", to: { kind: "position", position } } as const;
  const grant = { topology: "build", person: "bea" };
  const permitted = { ...choice, actions: ["inform", "direct"] };
  for (const role of ["owner", "admin"]) {
    resultOf(await world.post("bind_role", { ...grant, role, commandId: `add-${role}` }, ada));
  }
  expect((await read("bea", 20000, choice)).tree?.target).toEqual(permitted);
  expect((await read("bea", 20000, { ...choice, topology: "other" })).tree?.target).toBeUndefined();
  resultOf(await world.post("unbind_role", { ...grant, role: "owner", commandId: "drop-owner" }, ada));
  expect((await read("bea", 20000, choice)).tree?.target).toEqual(permitted);
  resultOf(await world.post("unbind_role", { ...grant, role: "admin", commandId: "drop-admin" }, ada));
  const { tree } = await read("bea", 20000, choice);
  expect(tree?.topologies.map((entry) => entry.name)).toEqual(["other"]);
  expect(tree?.target).toBeUndefined();
  for (const kind of permitted.actions) {
    const answer = await world.post("send", { ...choice, kind, commandId: kind, body: "reviewed" }, bea);
    expect(answer.body).toMatchObject({ error: { code: "send_not_authorised" } });
  }
});

it("still offers a checked send while closed and the session receives it after reopening", async () => {
  await apply("build", { role: "worker" });
  const position = (await read()).tree?.topologies[0]?.positions[0]?.id;
  if (!position) throw new Error("Missing worker");
  const holder = await bind(position, "waiting");
  const selection = { topology: "build", to: { kind: "session", position, generation: 1 } } as const;
  world.host.identity.ownDeployment("bea");
  resultOf(await world.post("close_workspace", { commandId: "close" }, { ...bea, now: 20000 }));
  const closed = await read("ada", 21000, selection);
  const sent = sentAnswer.parse(
    resultOf(
      await world.post(
        "send",
        { ...selection, commandId: "while-closed", kind: "inform", body: "For reopening" },
        { ...ada, now: 22000 },
      ),
    ),
  );
  expect((await world.log()).filter((event) => event.type === "MessageStored")).toHaveLength(1);
  resultOf(await world.post("open_workspace", { commandId: "reopen" }, { ...bea, now: 30000 }));
  const received = receivedAnswer.parse(
    resultOf(
      await world.post(
        "receive",
        { topology: "build", after: 0 },
        {
          authorization: `Bearer ${holder.token}`,
          now: 31000,
        },
      ),
    ),
  );
  expect(received.notices.map((notice) => notice.delivery)).toEqual(sent.deliveries);
  expect(closed.tree?.closedAt).toBe(20000);
  expect(closed.tree?.target).toEqual({ ...selection, actions: ["inform", "direct"] });
});

it("takes the oldest unread time for a warning from the existing mail page", async () => {
  await apply("build", { role: "worker" });
  const position = (await read()).tree?.topologies[0]?.positions[0];
  if (!position) throw new Error("Missing worker");
  await copyTo(position.id, 1, null);
  const recent = await read();
  const waiting = await read("ada", 3600000);
  expect(recent.tree?.topologies[0]?.positions[0]).not.toHaveProperty("waitingSince");
  expect(waiting.tree?.topologies[0]?.positions[0]).toMatchObject({
    reason: "unread_without_listener",
    waitingSince: 1,
  });
  expect(waiting.statements).toEqual(recent.statements);
  expect(waiting.rows).toBe(recent.rows);
});
