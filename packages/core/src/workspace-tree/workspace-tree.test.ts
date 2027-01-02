import { afterEach, beforeEach, expect, it } from "vitest";
import { type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import {
  appliedTopologyAnswer,
  issuedRoleInviteAnswer,
  listedPositionsAnswer,
  reportedInAnswer,
  topologyPlanAnswer,
} from "../http-operations/http-operations.ts";
import type { Storage } from "../storage/storage.ts";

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

async function read(person = "ada", now = 20_000) {
  const statements: string[] = [];
  let transactions = 0;
  const tree = await world.core((core, host, context) => {
    const storage: Storage = {
      transaction(work) {
        transactions++;
        return host.storage.transaction((tx) =>
          work({
            exec: async () => {
              throw new Error("Tree wrote to storage");
            },
            query(sql, params) {
              statements.push(sql);
              return tx.query(sql, params);
            },
          }),
        );
      },
    };
    return core.workspaceTree({ storage }, { person, now: context.now });
  }, now);
  expect(transactions).toBe(1);
  return { tree, statements };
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
  expect((await read()).tree?.topologies[0]?.positions).toMatchObject([{ id: kept, state: "draining" }]);
  resultOf(await world.post("end_drain", { topology, commandId: "finish", position: kept }, ada));
  expect((await read()).tree?.topologies[0]?.positions).toMatchObject([
    { id: kept, state: "retired", retiredIn: 2, unread: 0, unattended: false },
  ]);
});
