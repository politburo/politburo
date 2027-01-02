import { afterEach, beforeEach, expect, it } from "vitest";
import { type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import { issuedRoleInviteAnswer, reportedInAnswer } from "../http-operations/http-operations.ts";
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
