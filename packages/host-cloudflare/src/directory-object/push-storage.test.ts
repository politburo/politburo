import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Secret } from "@politburo/core";
import { expect, it } from "vitest";
import { type DirectoryObject, openDirectorySchema } from "./directory-object.ts";
import { ensurePushSigning } from "./push-storage.ts";

function directory() {
  if (!env.DIRECTORY) throw new Error("Missing test directory");
  return env.DIRECTORY.get(env.DIRECTORY.newUniqueId());
}

function step(sql: SqlStorage) {
  return sql.exec("SELECT max(step) AS step FROM directory_schema_steps").one().step;
}

function backToNine(sql: SqlStorage) {
  sql.exec("DROP TABLE IF EXISTS push_device");
  sql.exec("DROP TABLE IF EXISTS push_signing");
  sql.exec("DELETE FROM directory_schema_steps WHERE step=10");
  expect(step(sql)).toBe(9);
}

it("upgrades a populated step nine once, keeps its rows and refuses the older opener", async () => {
  const stub = directory();
  const person = await stub.addPerson({ name: "Test", workspaces: 1 });
  await runInDurableObject(stub, async (instance: DirectoryObject, state) => {
    const sql = state.storage.sql;
    backToNine(sql);
    sql.exec("INSERT INTO workspaces(name,opened) VALUES ('before',1)");
    sql.exec("INSERT INTO inbox_membership(person,workspace) VALUES (?, 'before')", person.id);
    sql.exec("INSERT INTO inbox_report VALUES ('before','reported',2)");
    sql.exec("INSERT INTO inbox_fill VALUES (1,'before',NULL,1)");
    sql.exec(
      `INSERT INTO browser_session(id,token,userId,subject,fingerprint,expiresAt,createdAt,updatedAt)
      VALUES ('fixture','sample',?,?,'first','2099','2027','2027')`,
      person.id,
      person.id,
    );
    const previous = sql
      .exec("SELECT statements FROM directory_schema_steps ORDER BY step")
      .toArray()
      .map((row) => JSON.parse(String(row.statements)));
    expect(previous).toHaveLength(9);
    const rows = () =>
      JSON.stringify(
        [
          "people",
          "browser_user",
          "browser_session",
          "workspaces",
          "inbox_membership",
          "inbox_report",
          "inbox_fill",
        ].map((table) => sql.exec(`SELECT * FROM ${table} ORDER BY rowid`).toArray()),
      );
    const before = rows();
    for (let i = 0; i < 2; i++) {
      await instance.people();
      expect(step(sql)).toBe(10);
      expect(rows() === before).toBe(true);
      expect(sql.exec("SELECT count(*) AS n FROM push_signing").one().n).toBe(0);
      expect(sql.exec("SELECT count(*) AS n FROM push_device").one().n).toBe(0);
    }
    await instance.storage.transaction(async (tx) => {
      await expect(openDirectorySchema(tx, previous)).rejects.toThrow("schema steps this code does not have");
    });
  });
});

it("rolls back the entire tenth step if the device table cannot be created", async () => {
  const stub = directory();
  await stub.people();
  await runInDurableObject(stub, async (instance: DirectoryObject, state) => {
    const sql = state.storage.sql;
    backToNine(sql);
    sql.exec("CREATE TABLE push_device (blocked INTEGER) STRICT");
    await expect(instance.people()).rejects.toThrow("already exists");
    expect(step(sql)).toBe(9);
    expect(sql.exec("SELECT name FROM sqlite_schema WHERE name='push_signing'").toArray()).toHaveLength(0);
    sql.exec("DROP TABLE push_device");
    await instance.people();
    expect(step(sql)).toBe(10);
  });
});

// Synthetic bytes only. No signing, browser registration or network request.
function material(value: number) {
  return new Secret({ publicKey: new Uint8Array(65).fill(value), privateKey: new Uint8Array(32).fill(value) });
}

it("creates one signing pair on concurrent first use and reuses it after eviction", async () => {
  const stub = directory();
  await stub.people();
  await runInDurableObject(stub, async (instance: DirectoryObject) => {
    let made = 0;
    const firstUse = () => ensurePushSigning(instance.storage, async () => material(++made));
    const results = await Promise.all([firstUse(), firstUse()]);
    expect(made).toBe(1);
    expect(results.every((value) => value === undefined)).toBe(true);
  });
  await evictDurableObject(stub);
  await runInDurableObject(stub, async (instance: DirectoryObject) => {
    await ensurePushSigning(instance.storage, async () => {
      throw new Error("Unexpected replacement");
    });
    await instance.storage.transaction(async (tx) => {
      const pair = material(1);
      const rows = await tx.query("SELECT public_key=? AND private_key=? AS same FROM push_signing", [
        pair.reveal().publicKey,
        pair.reveal().privateKey,
      ]);
      expect(rows).toEqual([{ same: 1 }]);
      await expect(
        tx.exec("INSERT INTO push_signing SELECT 2, public_key, private_key FROM push_signing", []),
      ).rejects.toThrow("CHECK constraint");
    });
  });
});

function device(sql: SqlStorage, subject: string, id: string, fingerprint = "first", destination = id) {
  const endpoint = new Secret(`https://push.invalid/${destination}`);
  const auth = new Secret(new Uint8Array(16));
  sql.exec(
    `INSERT INTO push_device(device_hash,subscription,subject,fingerprint,endpoint,receiver,auth,label,registered_at)
    VALUES (?,?,?,?,?,?,?,?,?)`,
    id,
    `subscription-${id}-${destination}`,
    subject,
    fingerprint,
    endpoint.reveal(),
    new Uint8Array(65).buffer,
    auth.reveal().buffer,
    "Example browser",
    1,
  );
}

function devices(sql: SqlStorage) {
  return sql
    .exec("SELECT device_hash FROM push_device ORDER BY device_hash")
    .toArray()
    .map((row) => row.device_hash);
}

it("keeps separate devices after session expiry and eviction, including the owner's browser identity", async () => {
  const stub = directory();
  const person = await stub.addPerson({ name: "Example", workspaces: 0 });
  await runInDurableObject(stub, async (instance: DirectoryObject, state) => {
    const sql = state.storage.sql;
    await ensurePushSigning(instance.storage, async () => material(1));
    sql.exec(`INSERT INTO browser_user(id,name,email,emailVerified,createdAt,updatedAt)
      VALUES ('owner:example','Example','owner@owner.invalid',1,'2027','2027')`);
    sql.exec(
      `INSERT INTO browser_session(id,token,userId,subject,fingerprint,expiresAt,createdAt,updatedAt)
      VALUES ('expired','sample',?,?,'first','2000','1999','1999')`,
      person.id,
      person.id,
    );
    device(sql, person.id, "phone");
    device(sql, person.id, "tablet");
    device(sql, "owner:example", "desktop");
    expect(() => device(sql, "owner:example", "another", "first", "phone")).toThrow("UNIQUE constraint");
    expect(() => device(sql, "owner:example", "phone", "first", "other")).toThrow("UNIQUE constraint");
    expect(() =>
      sql.exec(
        "UPDATE push_device SET subscription=(SELECT subscription FROM push_device WHERE device_hash='phone') WHERE device_hash='tablet'",
      ),
    ).toThrow("UNIQUE constraint");
    sql.exec("DELETE FROM browser_session WHERE expiresAt < ?", "2027");
    expect(sql.exec("SELECT count(*) AS n FROM browser_session").one().n).toBe(0);
  });
  await evictDurableObject(stub);
  await runInDurableObject(stub, (_: DirectoryObject, state) => {
    const sql = state.storage.sql;
    expect(devices(sql)).toEqual(["desktop", "phone", "tablet"]);
    sql.exec("DELETE FROM push_device WHERE subject=? AND device_hash=?", person.id, "desktop");
    sql.exec("DELETE FROM push_device WHERE subject=? AND device_hash=?", person.id, "phone");
    expect(devices(sql)).toEqual(["desktop", "tablet"]);
    // A changed owner fingerprint is independent of both the session and
    // other people's devices. Claim once before switching browser users.
    device(sql, "owner:example", "new-desktop", "second");
    expect(claimOld(sql, "owner:example")).toBe(1);
    expect(claimOld(sql, "owner:example")).toBe(0);
    expect(devices(sql)).toEqual(["new-desktop", "tablet"]);
    sql.exec("DELETE FROM push_signing WHERE singleton=1");
    expect(devices(sql)).toEqual([]);
  });
});

// Model a later consumer's atomic claim without delivering a notice.
function claimOld(sql: SqlStorage, subject: string) {
  return sql
    .exec("DELETE FROM push_device WHERE subject=? AND fingerprint=? RETURNING subscription", subject, "first")
    .toArray().length;
}

it("keeps old bindings for one renewal attempt but silently drops a removed person's devices", async () => {
  const stub = directory();
  const a = await stub.addPerson({ name: "A", workspaces: 0 });
  const b = await stub.addPerson({ name: "B", workspaces: 0 });
  await runInDurableObject(stub, async (instance: DirectoryObject, state) => {
    await ensurePushSigning(instance.storage, async () => material(1));
    device(state.storage.sql, a.id, "phone");
    device(state.storage.sql, b.id, "other");
  });
  await stub.renewPerson({ person: a.id, commandId: "renew" });
  await stub.removePerson(b.id);
  await runInDurableObject(stub, (_: DirectoryObject, state) => {
    const sql = state.storage.sql;
    expect(devices(sql)).toEqual(["phone"]);
    device(sql, a.id, "fresh", "second");
    expect(claimOld(sql, b.id)).toBe(0);
    expect(claimOld(sql, a.id)).toBe(1);
    expect(claimOld(sql, a.id)).toBe(0);
    expect(devices(sql)).toEqual(["fresh"]);
  });
});
