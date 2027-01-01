import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { workspaceId } from "../workspace-id/workspace-id.ts";
import type { DirectoryObject } from "./directory-object.ts";

type Stub = DurableObjectStub<DirectoryObject>;

function directory(): Stub {
  if (!env.DIRECTORY) throw new Error("The test configuration binds DIRECTORY");
  return env.DIRECTORY.get(env.DIRECTORY.newUniqueId());
}

function name(text: string) {
  const parsed = workspaceId(text);
  if (!parsed.ok) throw new Error("Invalid fixture name");
  return parsed.value;
}

const shop = name("shop");
const studio = name("studio");

function sql(stub: Stub, statement: string) {
  return runInDurableObject(stub, (instance: DirectoryObject) =>
    instance.storage.transaction((tx) => tx.query(statement, [])),
  );
}

function pairs(stub: Stub) {
  return sql(stub, "SELECT workspace, person FROM inbox_membership ORDER BY workspace, person");
}

function reports(stub: Stub) {
  return sql(stub, "SELECT workspace, state, revision FROM inbox_report ORDER BY workspace");
}

it("records an unknown workspace at revision zero without inventing a maker or consuming an allowance", async () => {
  const stub = directory();
  const maker = await stub.addPerson({ name: "Alice", workspaces: 1 });
  const before = await stub.person(maker.id);
  expect(await stub.receiveMembership({ workspace: shop, revision: 0, people: [] })).toBe(0);
  expect(await stub.workspace(shop)).toEqual({ opened: false });
  expect(await stub.person(maker.id)).toEqual(before);
  expect(await pairs(stub)).toEqual([]);
  expect(await reports(stub)).toEqual([{ workspace: shop, state: "reported", revision: 0 }]);
});

it("acknowledges a lost answer, a conflicting repeat and a reversed grant without writing", async () => {
  const stub = directory();
  const grant = { workspace: shop, revision: 2, people: ["guest"] };
  const removal = { workspace: shop, revision: 5, people: [] };
  await stub.receiveMembership(grant);
  await stub.receiveMembership(removal);
  await evictDurableObject(stub);
  await runInDurableObject(stub, async (instance: DirectoryObject, state) => {
    for (const table of ["workspaces", "inbox_report", "inbox_membership"]) {
      for (const op of ["INSERT", "UPDATE", "DELETE"]) {
        state.storage.sql.exec(
          `CREATE TRIGGER deny_${table}_${op} BEFORE ${op} ON ${table} BEGIN SELECT RAISE(ABORT,'unexpected write'); END`,
        );
      }
    }
    expect(await instance.receiveMembership(removal)).toBe(5);
    expect(await instance.receiveMembership({ ...grant, revision: 5 })).toBe(5);
    expect(await instance.receiveMembership(grant)).toBe(5);
  });
  expect(await pairs(stub)).toEqual([]);
  expect(await reports(stub)).toEqual([{ workspace: shop, state: "reported", revision: 5 }]);
});

it("writes just the changed pairs and one watermark, keeping other workspaces and claims intact", async () => {
  const stub = directory();
  await stub.noteWorkspace(shop);
  await sql(stub, "UPDATE workspaces SET maker='maker', opened=1, claim_id='held', claimed_at=42");
  const before = await sql(stub, "SELECT * FROM workspaces");
  await stub.receiveMembership({ workspace: studio, revision: 9, people: ["guest"] });
  await stub.receiveMembership({ workspace: shop, revision: 1, people: ["guest", "keep"] });
  await sql(stub, "CREATE TABLE writes (op TEXT, value TEXT)");
  await sql(
    stub,
    "CREATE TRIGGER added AFTER INSERT ON inbox_membership BEGIN INSERT INTO writes VALUES ('add',NEW.person); END",
  );
  await sql(
    stub,
    "CREATE TRIGGER removed AFTER DELETE ON inbox_membership BEGIN INSERT INTO writes VALUES ('drop',OLD.person); END",
  );
  await sql(
    stub,
    "CREATE TRIGGER advanced AFTER UPDATE ON inbox_report BEGIN INSERT INTO writes VALUES ('revision',NEW.revision); END",
  );
  const next = { workspace: shop, revision: 3, people: ["\0guest", "keep"] };
  expect(await stub.receiveMembership(next)).toBe(3);
  expect(await stub.receiveMembership({ ...next, revision: 4 })).toBe(4);
  expect(await sql(stub, "SELECT * FROM writes ORDER BY op,value")).toEqual([
    { op: "add", value: "\0guest" },
    { op: "drop", value: "guest" },
    { op: "revision", value: "3" },
    { op: "revision", value: "4" },
  ]);
  expect(await sql(stub, "SELECT * FROM workspaces WHERE name='shop'")).toEqual(before);
  expect(await pairs(stub)).toEqual([
    { workspace: shop, person: "\0guest" },
    { workspace: shop, person: "keep" },
    { workspace: studio, person: "guest" },
  ]);
});

it("accepts an initial report for a pending name or one previously confirmed absent", async () => {
  const stub = directory();
  await stub.noteWorkspace(shop);
  await stub.noteWorkspace(studio);
  await sql(stub, "INSERT INTO inbox_report(workspace,state) VALUES ('shop','absent'),('studio','pending')");
  expect(await stub.receiveMembership({ workspace: shop, revision: 0, people: [] })).toBe(0);
  expect(await stub.receiveMembership({ workspace: studio, revision: 1, people: ["guest"] })).toBe(1);
  expect(await reports(stub)).toEqual([
    { workspace: shop, state: "reported", revision: 0 },
    { workspace: studio, state: "reported", revision: 1 },
  ]);
  expect(await pairs(stub)).toEqual([{ workspace: studio, person: "guest" }]);
});

it("rolls back the name and pair changes if settling the report fails, then accepts a retry", async () => {
  const stub = directory();
  const first = { workspace: shop, revision: 2, people: ["guest"] };
  await stub.receiveMembership(first);
  const next = { workspace: shop, revision: 3, people: ["new"] };
  await runInDurableObject(stub, async (instance: DirectoryObject, state) => {
    state.storage.sql.exec(
      "CREATE TRIGGER fail_report BEFORE INSERT ON inbox_report BEGIN SELECT RAISE(ABORT,'interrupted'); END",
    );
    state.storage.sql.exec(
      "CREATE TRIGGER fail_change BEFORE UPDATE ON inbox_report BEGIN SELECT RAISE(ABORT,'interrupted'); END",
    );
    await expect(instance.receiveMembership(next)).rejects.toThrow(/interrupted/);
    await expect(instance.receiveMembership({ ...next, workspace: studio })).rejects.toThrow(/interrupted/);
    state.storage.sql.exec("DROP TRIGGER fail_report");
    state.storage.sql.exec("DROP TRIGGER fail_change");
  });
  await evictDurableObject(stub);
  expect(await stub.workspace(studio)).toBeUndefined();
  expect(await pairs(stub)).toEqual([{ workspace: shop, person: "guest" }]);
  expect(await reports(stub)).toEqual([{ workspace: shop, state: "reported", revision: 2 }]);
  expect(await stub.receiveMembership(next)).toBe(3);
  expect(await pairs(stub)).toEqual([{ workspace: shop, person: "new" }]);
});

it("keeps the highest revision under concurrent delivery, including after eviction", async () => {
  const stub = directory();
  const sent = [1, 4, 7, 3, 2];
  const answers = await Promise.all(
    sent.map((revision) => stub.receiveMembership({ workspace: shop, revision, people: [`person-${revision}`] })),
  );
  for (const [index, revision] of sent.entries()) expect(answers[index]).toBeGreaterThanOrEqual(revision);
  await evictDurableObject(stub);
  expect(await pairs(stub)).toEqual([{ workspace: shop, person: "person-7" }]);
  expect(await reports(stub)).toEqual([{ workspace: shop, state: "reported", revision: 7 }]);
});

it("rejects an invalid revision or person before a malformed snapshot can settle a name", async () => {
  const stub = directory();
  await runInDurableObject(stub, async (instance: DirectoryObject) => {
    for (const revision of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1])
      await expect(instance.receiveMembership({ workspace: shop, revision, people: [] })).rejects.toThrow(/revision/);
    for (const person of ["", "\ud800"])
      await expect(instance.receiveMembership({ workspace: shop, revision: 5, people: [person] })).rejects.toThrow(
        /person/,
      );
  });
  expect(await stub.workspace(shop)).toBeUndefined();
  expect(await pairs(stub)).toEqual([]);
  expect(await reports(stub)).toEqual([]);
});

it("rejects 257 UTF-16 units without advancing and accepts a corrected retry at 256", async () => {
  const stub = directory();
  const valid = `a\0${"😀".repeat(127)}`;
  expect(valid.length).toBe(256);
  await stub.receiveMembership({ workspace: shop, revision: 1, people: ["kept"] });
  const before = await sql(stub, "SELECT * FROM workspaces");
  await runInDurableObject(stub, async (instance: DirectoryObject) => {
    const invalid = { workspace: shop, revision: 2, people: ["other", `${valid}x`] };
    await expect(instance.receiveMembership(invalid)).rejects.toThrow(/person/);
    await expect(instance.receiveMembership({ ...invalid, workspace: studio })).rejects.toThrow(/person/);
  });
  expect(await sql(stub, "SELECT * FROM workspaces")).toEqual(before);
  expect(await reports(stub)).toEqual([{ workspace: shop, state: "reported", revision: 1 }]);
  expect(await pairs(stub)).toEqual([{ workspace: shop, person: "kept" }]);
  expect(await stub.receiveMembership({ workspace: shop, revision: 2, people: [valid] })).toBe(2);
  await evictDurableObject(stub);
  expect(await pairs(stub)).toEqual([{ workspace: shop, person: valid }]);
  expect(await reports(stub)).toEqual([{ workspace: shop, state: "reported", revision: 2 }]);
});

it("rejects empty and malformed workspace names at the RPC boundary without changing the directory", async () => {
  const stub = directory();
  await stub.receiveMembership({ workspace: shop, revision: 1, people: ["kept"] });
  const before = await sql(stub, "SELECT * FROM workspaces");
  await runInDurableObject(stub, async (instance: DirectoryObject) => {
    // An RPC caller can send text that did not pass the WorkspaceId constructor.
    for (const workspace of ["", "bad/name"]) {
      const call = Reflect.apply(instance.receiveMembership, instance, [{ workspace, revision: 2, people: ["other"] }]);
      await expect(call).rejects.toThrow(/workspace/);
    }
  });
  expect(await sql(stub, "SELECT * FROM workspaces")).toEqual(before);
  expect(await reports(stub)).toEqual([{ workspace: shop, state: "reported", revision: 1 }]);
  expect(await pairs(stub)).toEqual([{ workspace: shop, person: "kept" }]);
});
