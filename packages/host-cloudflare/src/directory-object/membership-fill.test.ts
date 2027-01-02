import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { workspaceId } from "../workspace-id/workspace-id.ts";
import { DIRECTORY_NAME, type DirectoryObject } from "./directory-object.ts";
import { needsFill, takeBatch } from "./membership-fill.ts";

function directory() {
  if (!env.DIRECTORY) throw new Error("Missing directory");
  return env.DIRECTORY.get(env.DIRECTORY.newUniqueId());
}

type Stub = DurableObjectStub<DirectoryObject>;
function alarm(stub: Stub) {
  return runInDurableObject(stub, (_, state) => state.storage.getAlarm());
}

it("answers before the first batch, arms once, repairs a dropped alarm and stops after completion", async () => {
  const stub = directory();
  await stub.people();
  await runInDurableObject(stub, async (_, state) => {
    const sql = state.storage.sql;
    for (const table of ["push_device", "push_signing", "inbox_membership", "inbox_report", "inbox_fill"])
      sql.exec(`DROP TABLE ${table}`);
    sql.exec("DELETE FROM directory_schema_steps WHERE step>=9");
    sql.exec("INSERT INTO workspaces(name) VALUES ('before-upgrade')");
    await state.storage.deleteAlarm();
  });
  await evictDurableObject(stub);
  await runInDurableObject(stub, async (instance: DirectoryObject, state) => {
    const arm = vi.spyOn(state.storage, "setAlarm");
    expect(await instance.people()).toEqual([]);
    expect(arm).toHaveBeenCalledTimes(1);
    expect(state.storage.sql.exec("SELECT * FROM inbox_fill").toArray()).toEqual([]);
    expect(state.storage.sql.exec("SELECT * FROM inbox_report").toArray()).toEqual([]);
    expect(await instance.notedWorkspaces()).toEqual(["before-upgrade"]);
    expect(arm).toHaveBeenCalledTimes(1);
    await state.storage.deleteAlarm();
    arm.mockRestore();
  });
  await evictDurableObject(stub);
  await stub.people();
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  await evictDurableObject(stub);
  await stub.people();
  expect(await alarm(stub)).toBeNull();
});

it("commits a new pending name even if arming fails and tries again on the next open", async () => {
  const stub = directory();
  await stub.people();
  await runDurableObjectAlarm(stub);
  await runInDurableObject(stub, async (instance: DirectoryObject, state) => {
    const fault = vi.spyOn(console, "error").mockImplementation(() => {});
    const arm = vi.spyOn(state.storage, "setAlarm").mockRejectedValueOnce(new Error("failed to arm"));
    try {
      await instance.noteWorkspace("new");
    } finally {
      fault.mockRestore();
    }
    expect(arm).toHaveBeenCalledOnce();
    arm.mockRestore();
    expect(state.storage.sql.exec("SELECT state FROM inbox_report").one().state).toBe("pending");
  });
  await evictDurableObject(stub);
  expect(await stub.notedWorkspaces()).toEqual(["new"]);
  expect(await alarm(stub)).not.toBeNull();
});

it("covers all six ways to add names behind the cursor and keeps received reports", async () => {
  const stub = directory();
  const maker = await stub.addPerson({ name: "Alice", workspaces: 1 });
  const z = workspaceId("z");
  if (!z.ok) throw new Error("fixture");
  await stub.receiveMembership({ workspace: z.value, revision: 0, people: [] });
  await runDurableObjectAlarm(stub);
  expect(await alarm(stub)).toBeNull();
  await stub.noteWorkspace("a");
  await stub.noteWorkspace("b", "none");
  await stub.noteWorkspace("c", "none", 1);
  await stub.noteOpened("d");
  await stub.noteOpened("e", { by: "owner" });
  await stub.claimWorkspace({ name: "f", person: maker.id, claimId: "held", topology: "none", now: 1 });
  await stub.noteOpened("z");
  await runInDurableObject(stub, (_, state) => {
    expect(
      state.storage.sql
        .exec("SELECT workspace FROM inbox_report WHERE state='pending' ORDER BY workspace")
        .toArray()
        .map((r) => r.workspace),
    ).toEqual(["a", "b", "c", "d", "e", "f"]);
    expect(state.storage.sql.exec("SELECT revision FROM inbox_report WHERE workspace='z'").one().revision).toBe(0);
  });
  expect(await alarm(stub)).not.toBeNull();
});

function probes(instance: DirectoryObject, probe: (name: string) => Promise<"absent" | "pending">) {
  Object.defineProperty(instance, "env", {
    configurable: true,
    value: { ...env, WORKSPACE: { getByName: (name: string) => ({ prepareMembership: () => probe(name) }) } },
  });
}

it("commits pending names first, resumes after eviction and rotates past stalled and failing probes", async () => {
  const stub = directory();
  await stub.people();
  const seen: string[] = [];
  await runInDurableObject(stub, async (instance: DirectoryObject, state) => {
    const sql = state.storage.sql;
    for (let i = 0; i < 5; i++) sql.exec("INSERT INTO workspaces(name) VALUES (?)", `old${i}`);
    probes(instance, async (name) => {
      seen.push(name);
      if (name === "old0") return new Promise<never>(() => {});
      if (name === "old1") throw new Error("unavailable");
      return "pending";
    });
    await instance.alarm();
    expect(seen).toEqual(["old0", "old1", "old2", "old3"]);
    expect(sql.exec("SELECT count(*) AS n FROM inbox_report WHERE state='pending'").one().n).toBe(4);
    expect(sql.exec("SELECT after_name FROM inbox_fill").one().after_name).toBe("old3");
    expect(await state.storage.getAlarm()).not.toBeNull();
  });
  await evictDurableObject(stub);
  await runInDurableObject(stub, async (instance: DirectoryObject, state) => {
    const sql = state.storage.sql;
    const observed: string[] = [];
    probes(instance, async (name) => {
      const id = workspaceId(name);
      if (!id.ok) throw new Error("bad name");
      const pending = await instance.storage.transaction((tx) =>
        tx.query("SELECT state FROM inbox_report WHERE workspace=?", [name]),
      );
      if (pending[0]?.state === "pending") observed.push(name);
      await instance.receiveMembership({ workspace: id.value, revision: 0, people: [] });
      return "absent";
    });
    await instance.alarm();
    expect(observed).toEqual(["old4"]);
    expect(sql.exec("SELECT state FROM inbox_report WHERE workspace='old4'").one().state).toBe("reported");
    expect(await state.storage.getAlarm()).toBeGreaterThan(Date.now() + 30000);
    await instance.alarm();
    expect(observed).toEqual(["old4", "old0", "old1", "old2", "old3"]);
    expect(await state.storage.getAlarm()).toBeNull();
  });
}, 10000);

it("confirms a never-applied name without creating workspace tables", async () => {
  const stub = directory();
  const name = "fill-never";
  await stub.noteWorkspace(name);
  await runDurableObjectAlarm(stub);
  await runInDurableObject(stub, (_, state) => {
    expect(state.storage.sql.exec("SELECT state FROM inbox_report").one().state).toBe("absent");
  });
  await runInDurableObject(env.WORKSPACE.getByName(name), (_, state) => {
    expect(
      state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='events'").toArray(),
    ).toEqual([]);
  });
});

const ORIGIN = "https://politburo.invalid";
const TEAM = { topology: "build", teams: { payments: { lead: { role: "lead" } } } };

function required(value: string | undefined, name: string): string {
  if (value === undefined) throw new Error(`The test configuration sets ${name}`);
  return value;
}

const OWNER = `Owner ${required(env.OWNER_TOKEN, "OWNER_TOKEN")}`;
async function post(workspace: string, operation: string, body: unknown): Promise<number> {
  const response = await exports.default.fetch(
    new Request(`${ORIGIN}/w/${workspace}/v1/${operation}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: OWNER },
      body: JSON.stringify(body),
    }),
  );
  await response.body?.cancel();
  return response.status;
}

const object = (workspace: string) => env.WORKSPACE.getByName(workspace);

async function apply(name: string) {
  expect(
    await post(name, "apply_topology", { commandId: "apply", topology: "build", baseVersion: 0, document: TEAM }),
  ).toBe(200);
}

it("starts the normal producer for an applied workspace with a lost opened mark", async () => {
  if (!env.DIRECTORY) throw new Error("Missing directory");
  const stub = env.DIRECTORY.getByName(DIRECTORY_NAME);
  const name = "old-applied";
  await apply(name);
  await runDurableObjectAlarm(object(name));
  await runInDurableObject(object(name), (_, state) => {
    state.storage.sql.exec("DELETE FROM membership_report");
  });
  await evictDurableObject(object(name));
  await runInDurableObject(stub, async (_, state) => {
    const sql = state.storage.sql;
    sql.exec("DELETE FROM inbox_membership WHERE workspace=?", name);
    sql.exec("DELETE FROM inbox_report WHERE workspace=?", name);
    sql.exec("DELETE FROM inbox_fill");
    sql.exec("UPDATE workspaces SET opened=0 WHERE name=?", name);
    await state.storage.deleteAlarm();
  });
  await evictDurableObject(stub);
  expect(await stub.workspace(name)).toEqual({ opened: false });
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  await runInDurableObject(stub, (_, state) => {
    expect(state.storage.sql.exec("SELECT state FROM inbox_report WHERE workspace=?", name).one().state).toBe(
      "pending",
    );
  });
  expect(await runDurableObjectAlarm(object(name))).toBe(true);
  await runInDurableObject(stub, (_, state) => {
    expect(state.storage.sql.exec("SELECT state FROM inbox_report WHERE workspace=?", name).one().state).toBe(
      "reported",
    );
  });
  await runDurableObjectAlarm(stub);
  expect(await alarm(stub)).toBeNull();
});

it("keeps a new name inserted behind the cursor during the final probe", async () => {
  const stub = directory();
  await stub.noteWorkspace("z-last");
  await runInDurableObject(stub, async (instance: DirectoryObject, state) => {
    probes(instance, async (name) => {
      if (name === "z-last") await instance.noteWorkspace("a-new");
      return "absent";
    });
    await instance.alarm();
    expect(state.storage.sql.exec("SELECT workspace FROM inbox_report WHERE state='pending'").one().workspace).toBe(
      "a-new",
    );
    expect(await state.storage.getAlarm()).not.toBeNull();
    await instance.alarm();
    expect(await state.storage.getAlarm()).toBeNull();
  });
});

it("recovers if the scan commits and the object stops before any probe", async () => {
  const stub = directory();
  await stub.people();
  await runInDurableObject(stub, async (instance: DirectoryObject, state) => {
    state.storage.sql.exec("INSERT INTO workspaces(name) VALUES ('interrupted')");
    expect(await instance.storage.transaction(takeBatch)).toEqual({ names: ["interrupted"], next: false });
    await state.storage.deleteAlarm();
  });
  await evictDurableObject(stub);
  expect(await stub.notedWorkspaces()).toEqual(["interrupted"]);
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  await runInDurableObject(stub, (_, state) => {
    expect(state.storage.sql.exec("SELECT state FROM inbox_report").one().state).toBe("absent");
  });
  expect(await alarm(stub)).toBeNull();
});

it("bounds reads for a retry sweep and a finished open as settled names grow", async () => {
  const measured: number[][] = [];
  for (const count of [10, 10000]) {
    const stub = directory();
    await stub.people();
    await runInDurableObject(stub, async (instance: DirectoryObject, state) => {
      const sql = state.storage.sql;
      await state.storage.deleteAlarm();
      sql.exec("INSERT INTO inbox_fill(singleton,scanned) VALUES (1,1)");
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?)
 INSERT INTO workspaces(name) SELECT 'settled-'||i FROM n`,
        count,
      );
      sql.exec("INSERT INTO inbox_report(workspace,state,revision) SELECT name,'reported',1 FROM workspaces");
      sql.exec("INSERT INTO workspaces(name) VALUES ('a'),('b'),('c'),('d'),('z')");
      sql.exec("INSERT INTO inbox_report(workspace,state) SELECT name,'pending' FROM workspaces WHERE length(name)=1");
      const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
      const exec = sql.exec.bind(sql);
      Object.defineProperty(sql, "exec", {
        configurable: true,
        value: (statement: string, ...bindings: unknown[]) => {
          const cursor = exec(statement, ...bindings);
          cursors.push(cursor);
          return cursor;
        },
      });
      const reads = () => cursors.splice(0).reduce((sum, c) => sum + c.rowsRead, 0);
      expect(await instance.storage.transaction(needsFill)).toBe(true);
      const pending = reads();
      expect(await instance.storage.transaction(takeBatch)).toEqual({ names: ["a", "b", "c", "d"], next: true });
      const first = reads();
      expect(await instance.storage.transaction(takeBatch)).toEqual({ names: ["z"], next: false });
      const last = reads();
      exec("UPDATE inbox_report SET state='absent' WHERE state='pending'");
      expect(await instance.storage.transaction(needsFill)).toBe(false);
      measured.push([pending, first, last, reads()]);
    });
  }
  // Pending check, four names plus lookahead, one name at the tail,
  // finished check. The page counts include reading and saving progress.
  expect(measured).toEqual([
    [2, 7, 4, 2],
    [2, 7, 4, 2],
  ]);
});

it("backs off after exactly four failures and retries all four on the next alarm", async () => {
  const stub = directory();
  await stub.people();
  await runDurableObjectAlarm(stub);
  const names = ["a", "b", "c", "d"];
  await runInDurableObject(stub, async (instance: DirectoryObject, state) => {
    for (const name of names) await instance.noteWorkspace(name);
    const seen: string[] = [];
    probes(instance, async (name) => {
      seen.push(name);
      throw new Error("unavailable");
    });
    for (let sweep = 0; sweep < 2; sweep++) {
      const before = Date.now();
      await instance.alarm();
      const next = await state.storage.getAlarm();
      expect(next).toBeGreaterThanOrEqual(before + 60_000);
      expect(next).toBeLessThanOrEqual(Date.now() + 60_000);
      expect(seen.splice(0)).toEqual(names);
    }
  });
});
