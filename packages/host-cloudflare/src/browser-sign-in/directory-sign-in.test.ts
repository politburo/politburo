import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Secret } from "@politburo/core";
import { afterEach, expect, it, vi } from "vitest";
import { type DirectoryObject, openDirectorySchema } from "../directory-object/directory-object.ts";
import { PersonTokenKey } from "../person-token/person-token.ts";
import { issue, redeem, viewer } from "./directory-sign-in.ts";

type Directory = DurableObjectStub<DirectoryObject>;
function directory(): Directory {
  if (!env.DIRECTORY) throw new Error("Expected a directory");
  return env.DIRECTORY.get(env.DIRECTORY.newUniqueId());
}

function request(authorization: string): Request {
  return new Request("https://example.invalid/", { headers: { authorization } });
}

function withCookie(response: Response): Request {
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("Expected a session cookie");
  return new Request("https://example.invalid/", { headers: { cookie } });
}

async function link(stub: Directory, credential: Request): Promise<Secret<string>> {
  const response = await stub.issueBrowserLink(credential);
  if (!response.ok) throw new Error("Expected a link");
  return new Secret(await response.text());
}

async function personRequest(person: string, generation: number): Promise<Request> {
  const key = await PersonTokenKey.derive(new Secret(env.DEPLOYMENT_SECRET ?? ""));
  const token = await key.sign({ person, generation });
  return request(`Person ${token.reveal()}`);
}

it("makes one owner user on concurrent first use and redeems a link only once", async () => {
  const stub = directory();
  const links = await Promise.all(Array.from({ length: 3 }, () => link(stub, request(`Owner ${env.OWNER_TOKEN}`))));
  const first = links[0];
  if (!first) throw new Error("Expected a link");
  const answers = await Promise.all(links.map(() => stub.redeemBrowserLink(request(first.reveal()))));
  expect(answers.map((answer) => answer.status).sort()).toEqual([200, 401, 401]);
  const found = answers.find((answer) => answer.ok);
  if (!found) throw new Error("Expected a session");
  expect(await stub.browserViewer(withCookie(found))).toBe(env.OWNER_PERSON_ID);
  await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    expect(sql.exec("SELECT count(*) AS n FROM browser_user").one().n).toBe(1);
    expect(sql.exec("SELECT count(*) AS n FROM browser_session").one().n).toBe(1);
    expect(sql.exec("SELECT count(*) AS n FROM browser_link").one().n).toBe(2);
  });
});

it.each(["renew", "remove"])("ends links and sessions on %s and refuses the previous credential", async (action) => {
  const stub = directory();
  const { id } = await stub.addPerson({ name: "Recipient", workspaces: 0 });
  const used = await link(stub, await personRequest(id, 1));
  const spare = await link(stub, await personRequest(id, 1));
  const opened = await stub.redeemBrowserLink(request(used.reveal()));
  expect(await stub.browserViewer(withCookie(opened))).toBe(id);
  if (action === "renew") await stub.renewPerson({ person: id, commandId: "renew" });
  else await stub.removePerson(id);
  expect(await stub.browserViewer(withCookie(opened))).toBeUndefined();
  expect((await stub.redeemBrowserLink(request(spare.reveal()))).status).toBe(401);
  expect((await stub.issueBrowserLink(await personRequest(id, 1))).status).toBe(401);
  await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    expect(sql.exec("SELECT count(*) AS n FROM browser_link").one().n).toBe(0);
    expect(sql.exec("SELECT count(*) AS n FROM browser_session").one().n).toBe(0);
    expect(sql.exec("SELECT count(*) AS n FROM browser_user").one().n).toBe(action === "renew" ? 1 : 0);
  });
  if (action === "renew") expect((await stub.issueBrowserLink(await personRequest(id, 2))).ok).toBe(true);
});

it("rejects a mismatched owner token before creating a user or link", async () => {
  const stub = directory();
  const response = await stub.issueBrowserLink(request(`Owner ${crypto.randomUUID()}`));
  expect(response.status).toBe(401);
  await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    expect(sql.exec("SELECT count(*) AS n FROM browser_user").one().n).toBe(0);
    expect(sql.exec("SELECT count(*) AS n FROM browser_link").one().n).toBe(0);
  });
});

it("reserves a person's id for the new owner even before the owner signs in", async () => {
  const stub = directory();
  const { id } = await stub.addPerson({ name: "Recipient", workspaces: 0 });
  const used = await link(stub, await personRequest(id, 1));
  const spare = await link(stub, await personRequest(id, 1));
  const opened = await stub.redeemBrowserLink(request(used.reveal()));
  expect(await stub.browserViewer(withCookie(opened))).toBe(id);
  await runInDurableObject(stub, async (_instance, state) => {
    const directory = { sql: state.storage.sql, env: { ...env, OWNER_PERSON_ID: id } };
    expect(await issue(directory, await personRequest(id, 1))).toBeUndefined();
    expect(await viewer(directory, withCookie(opened))).toBeUndefined();
    expect(await redeem(directory, request(spare.reveal()))).toBeUndefined();
  });
});

it.each(["OWNER_TOKEN", "OWNER_PERSON_ID"])("invalidates owner records on changing only %s", async (setting) => {
  const stub = directory();
  const used = await link(stub, request(`Owner ${env.OWNER_TOKEN}`));
  const spare = await link(stub, request(`Owner ${env.OWNER_TOKEN}`));
  const opened = await stub.redeemBrowserLink(request(used.reveal()));
  expect(await stub.browserViewer(withCookie(opened))).toBe(env.OWNER_PERSON_ID);
  await runInDurableObject(stub, async (_instance, state) => {
    const directory = { sql: state.storage.sql, env: { ...env, [setting]: crypto.randomUUID() } };
    expect(await viewer(directory, withCookie(opened))).toBeUndefined();
    expect(await redeem(directory, request(spare.reveal()))).toBeUndefined();
  });
});

afterEach(() => {
  vi.useRealTimers();
});

it("accepts a link at five minutes and refuses it a millisecond later", async () => {
  const stub = directory();
  vi.useFakeTimers({ toFake: ["Date"] });
  const start = Date.now();
  const onTime = await link(stub, request(`Owner ${env.OWNER_TOKEN}`));
  const late = await link(stub, request(`Owner ${env.OWNER_TOKEN}`));
  vi.setSystemTime(start + 300_000);
  const opened = await stub.redeemBrowserLink(request(onTime.reveal()));
  expect(opened.status).toBe(200);
  vi.setSystemTime(start + 300_001);
  expect((await stub.redeemBrowserLink(request(late.reveal()))).status).toBe(401);
  vi.setSystemTime(start + 365 * 86_400_000);
  expect(await stub.browserViewer(withCookie(opened))).toBeUndefined();
});

it("requires a subject and fingerprint together for registration and neither for authentication", async () => {
  const stub = directory();
  const person = await stub.addPerson({ name: "Test", workspaces: 1 });
  await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    for (const ceremony of ["registration", "authentication", "unknown"]) {
      for (const subject of [person.id, null]) {
        for (const fingerprint of ["stamp", null]) {
          const id = crypto.randomUUID();
          const insert = () =>
            sql
              .exec(
                `INSERT INTO browser_challenge
               (id, identifier, value, expiresAt, createdAt, updatedAt, origin, rpId, ceremony, binding, subject, fingerprint)
               VALUES (?, ?, '{}', 'later', 'now', 'now', 'https://example.invalid', 'example.invalid', ?, 'bound', ?, ?)`,
                id,
                id,
                ceremony,
                subject,
                fingerprint,
              )
              .toArray();
          if (
            (ceremony === "registration" && subject !== null && fingerprint !== null) ||
            (ceremony === "authentication" && subject === null && fingerprint === null)
          ) {
            insert();
          } else {
            expect(insert).toThrow("CHECK constraint failed");
          }
        }
      }
    }
    expect(sql.exec("SELECT count(*) AS n FROM browser_challenge").one().n).toBe(2);
  });
});

it("stores a passkey only with its fingerprint and a unique credential id", async () => {
  const stub = directory();
  const person = await stub.addPerson({ name: "Test", workspaces: 1 });
  await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    const insert = (credential: string, fingerprint: string | null) =>
      sql
        .exec(
          `INSERT INTO browser_passkey (id, publicKey, userId, credentialID, counter, deviceType, backedUp, fingerprint)
         VALUES (?, 'public', ?, ?, 0, 'multiDevice', 1, ?)`,
          crypto.randomUUID(),
          person.id,
          credential,
          fingerprint,
        )
        .toArray();
    insert("first", "stamp");
    expect(() => insert("second", null)).toThrow("NOT NULL constraint failed");
    expect(() => insert("first", "another")).toThrow("UNIQUE constraint failed");
    expect(sql.exec("SELECT userId, fingerprint FROM browser_passkey").toArray()).toEqual([
      { userId: person.id, fingerprint: "stamp" },
    ]);
  });
});

function restoreStepEight(sql: SqlStorage): void {
  sql.exec("DROP TABLE push_device");
  sql.exec("DROP TABLE push_signing");
  sql.exec("DROP TABLE inbox_fill");
  sql.exec("DROP TABLE inbox_report");
  sql.exec("DROP TABLE inbox_membership");
  sql.exec("DELETE FROM directory_schema_steps WHERE step >= 9");
  expect(sql.exec("SELECT max(step) AS step FROM directory_schema_steps").one().step).toBe(8);
}

it("opens populated step eight without inferring memberships and refuses the previous opener", async () => {
  const stub = directory();
  const person = await stub.addPerson({ name: "Test", workspaces: 2, commandId: "add" });
  await stub.setAllowance({ person: person.id, workspaces: 3, commandId: "change" });
  const used = await link(stub, await personRequest(person.id, 1));
  const opened = await stub.redeemBrowserLink(request(used.reveal()));
  const spare = await link(stub, await personRequest(person.id, 1));
  await runInDurableObject(stub, async (instance: DirectoryObject, state) => {
    const sql = state.storage.sql;
    restoreStepEight(sql);
    sql.exec(
      "INSERT INTO workspaces(name,maker,opened,claim_id,claimed_at) VALUES ('made',?,1,'claim',42),('noted',NULL,0,NULL,NULL)",
      person.id,
    );
    sql.exec(
      `INSERT INTO browser_passkey(id, publicKey, userId, credentialID, counter, deviceType, backedUp, fingerprint)
      VALUES ('key','public',?,'first',3,'multiDevice',1,'stamp')`,
      person.id,
    );
    sql.exec(`INSERT INTO browser_challenge(id, identifier, value, expiresAt, createdAt, updatedAt, origin, rpId, ceremony, binding)
      VALUES ('challenge','first','value','2099','2027','2027','https://example.invalid','example.invalid','authentication','binding')`);
    const previous = sql
      .exec("SELECT statements FROM directory_schema_steps ORDER BY step")
      .toArray()
      .map((row) => JSON.parse(String(row.statements)));
    expect(previous).toHaveLength(8);
    const tables = [
      "people",
      "people_added",
      "allowances_set",
      "workspaces",
      "browser_user",
      "browser_session",
      "browser_link",
      "browser_passkey",
      "browser_challenge",
    ];
    const rows = () =>
      JSON.stringify(tables.map((table) => sql.exec(`SELECT * FROM ${table} ORDER BY rowid`).toArray()));
    // Compare in place so a failed assertion never prints a session or link.
    const before = rows();
    for (let i = 0; i < 2; i++) {
      expect(await instance.notedWorkspaces()).toEqual(["made", "noted"]);
      expect(sql.exec("SELECT max(step) AS step FROM directory_schema_steps").one().step).toBe(10);
      expect(rows() === before).toBe(true);
      expect(
        sql
          .exec("SELECT statements FROM directory_schema_steps WHERE step <= 8 ORDER BY step")
          .toArray()
          .map((row) => JSON.parse(String(row.statements))),
      ).toEqual(previous);
      for (const table of ["inbox_membership", "inbox_report", "inbox_fill"]) {
        expect(sql.exec(`SELECT count(*) AS n FROM ${table}`).one().n).toBe(0);
      }
    }
    await instance.storage.transaction(async (tx) => {
      await expect(openDirectorySchema(tx, previous)).rejects.toThrow("schema steps this code does not have");
    });
    expect(rows() === before).toBe(true);
  });
  expect(await stub.browserViewer(withCookie(opened))).toBe(person.id);
  expect((await stub.redeemBrowserLink(request(spare.reveal()))).status).toBe(200);
});

it("rolls back the whole ninth step if its final table cannot be created", async () => {
  const stub = directory();
  await stub.addPerson({ name: "Test", workspaces: 1 });
  await runInDurableObject(stub, async (instance: DirectoryObject, state) => {
    const sql = state.storage.sql;
    restoreStepEight(sql);
    sql.exec("CREATE TABLE inbox_fill (existing TEXT) STRICT");
    await expect(instance.notedWorkspaces()).rejects.toThrow("already exists");
    expect(sql.exec("SELECT max(step) AS step FROM directory_schema_steps").one().step).toBe(8);
    expect(sql.exec("SELECT name FROM sqlite_schema WHERE name LIKE 'inbox_%'").toArray()).toEqual([
      { name: "inbox_fill" },
    ]);
    sql.exec("DROP TABLE inbox_fill");
    expect(await instance.notedWorkspaces()).toEqual([]);
    expect(sql.exec("SELECT max(step) AS step FROM directory_schema_steps").one().step).toBe(10);
  });
});

it("upgrades populated step seven without spending a link or ending a session, and refuses rollback", async () => {
  const stub = directory();
  const person = await stub.addPerson({ name: "Test", workspaces: 1 });
  const used = await link(stub, await personRequest(person.id, 1));
  const spare = await link(stub, await personRequest(person.id, 1));
  const opened = await stub.redeemBrowserLink(request(used.reveal()));
  await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    restoreStepEight(sql);
    sql.exec("DROP TABLE browser_challenge");
    sql.exec("DROP TABLE browser_passkey");
    sql.exec("DELETE FROM directory_schema_steps WHERE step = 8");
    expect(sql.exec("SELECT max(step) AS step FROM directory_schema_steps").one().step).toBe(7);
    expect(sql.exec("SELECT count(*) AS n FROM browser_link").one().n).toBe(1);
    expect(sql.exec("SELECT count(*) AS n FROM browser_session").one().n).toBe(1);
  });

  expect(await stub.browserViewer(withCookie(opened))).toBe(person.id);
  const next = await stub.redeemBrowserLink(request(spare.reveal()));
  expect(await stub.browserViewer(withCookie(next))).toBe(person.id);
  await runInDurableObject(stub, async (instance: DirectoryObject, state) => {
    const sql = state.storage.sql;
    expect(sql.exec("SELECT max(step) AS step FROM directory_schema_steps").one().step).toBe(10);
    expect(sql.exec("SELECT count(*) AS n FROM browser_challenge").one().n).toBe(0);
    expect(sql.exec("SELECT count(*) AS n FROM browser_passkey").one().n).toBe(0);
    await instance.storage.transaction(async (tx) => {
      const previous = await tx.query(
        "SELECT statements FROM directory_schema_steps WHERE step <= 7 ORDER BY step",
        [],
      );
      const steps = previous.map((row) => JSON.parse(String(row.statements)));
      expect(steps).toHaveLength(7);
      await expect(openDirectorySchema(tx, steps)).rejects.toThrow("schema steps this code does not have");
    });
  });
});

it("upgrades step six with active, renewed and removed people, keeping existing tokens", async () => {
  const stub = directory();
  const kept = await stub.addPerson({ name: "Same", workspaces: 1 });
  const gone = await stub.addPerson({ name: "Same", workspaces: 1 });
  await stub.renewPerson({ person: kept.id, commandId: "renew" });
  await stub.removePerson(gone.id);
  const current = await personRequest(kept.id, 2);
  await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    restoreStepEight(sql);
    sql.exec("DROP TABLE browser_challenge");
    sql.exec("DROP TABLE browser_passkey");
    sql.exec("DROP TABLE browser_session");
    sql.exec("DROP TABLE browser_link");
    sql.exec("DROP TABLE browser_account");
    sql.exec("DROP TABLE browser_user");
    sql.exec("DELETE FROM directory_schema_steps WHERE step >= 7");
    expect(sql.exec("SELECT max(step) AS step FROM directory_schema_steps").one().step).toBe(6);
  });
  const issued = await link(stub, current);
  const opened = await stub.redeemBrowserLink(request(issued.reveal()));
  expect(await stub.browserViewer(withCookie(opened))).toBe(kept.id);
  expect((await stub.issueBrowserLink(await personRequest(kept.id, 1))).status).toBe(401);
  expect((await stub.issueBrowserLink(await personRequest(gone.id, 2))).status).toBe(401);
  await runInDurableObject(stub, (_instance, state) => {
    expect(state.storage.sql.exec("SELECT id FROM browser_user").toArray()).toEqual([{ id: kept.id }]);
    expect(state.storage.sql.exec("SELECT max(step) AS step FROM directory_schema_steps").one().step).toBe(10);
  });
  await runInDurableObject(stub, async (instance: DirectoryObject) => {
    await instance.storage.transaction(async (tx) => {
      const previous = await tx.query(
        "SELECT statements FROM directory_schema_steps WHERE step <= 6 ORDER BY step",
        [],
      );
      const steps = previous.map((row) => JSON.parse(String(row.statements)));
      expect(steps).toHaveLength(6);
      await expect(openDirectorySchema(tx, steps)).rejects.toThrow("schema steps this code does not have");
    });
  });
});

it.each(["renew", "remove"])("refuses writes that finish after %s, even with a user present", async (action) => {
  const stub = directory();
  const added = await stub.addPerson({ name: "Same", workspaces: 0 });
  const used = await link(stub, await personRequest(added.id, 1));
  const spare = await link(stub, await personRequest(added.id, 1));
  const opened = await stub.redeemBrowserLink(request(used.reveal()));
  // Save the exact values the in-flight calls had computed before invalidation.
  await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    sql.exec("CREATE TABLE old_links AS SELECT * FROM browser_link");
    sql.exec("CREATE TABLE old_sessions AS SELECT * FROM browser_session");
    sql.exec("CREATE TABLE old_users AS SELECT * FROM browser_user");
  });
  if (action === "renew") await stub.renewPerson({ person: added.id, commandId: "renew" });
  else {
    await stub.removePerson(added.id);
    const next = await stub.addPerson({ name: "Same", workspaces: 0 });
    expect(next.id).not.toBe(added.id);
  }
  await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    // Even restoring the same id at its next generation must not revive either record.
    if (action === "remove") {
      sql.exec("UPDATE people SET removed = 0 WHERE id = ?", added.id);
      sql.exec("INSERT INTO browser_user SELECT * FROM old_users");
    }
    sql.exec("INSERT INTO browser_link SELECT * FROM old_links");
    sql.exec("INSERT INTO browser_session SELECT * FROM old_sessions");
  });
  expect(await stub.browserViewer(withCookie(opened))).toBeUndefined();
  expect((await stub.redeemBrowserLink(request(spare.reveal()))).status).toBe(401);
});

it("rolls back consumption if inserting the session fails", async () => {
  const stub = directory();
  const token = await link(stub, request(`Owner ${env.OWNER_TOKEN}`));
  await runInDurableObject(stub, async (instance: DirectoryObject, state) => {
    const sql = state.storage.sql;
    sql.exec(
      "CREATE TRIGGER refuse_session BEFORE INSERT ON browser_session BEGIN SELECT RAISE(ABORT, 'refused'); END",
    );
    await expect(instance.redeemBrowserLink(request(token.reveal()))).rejects.toThrow();
    expect(sql.exec("SELECT count(*) AS n FROM browser_link").one().n).toBe(1);
    sql.exec("DROP TRIGGER refuse_session");
  });
  expect((await stub.redeemBrowserLink(request(token.reveal()))).ok).toBe(true);
});

it("removes links before user deletion and again after the person loses access", async () => {
  const stub = directory();
  const { id } = await stub.addPerson({ name: "Recipient", workspaces: 0 });
  await link(stub, await personRequest(id, 1));
  await runInDurableObject(stub, (_instance, state) => {
    // Verify the first pass and simulate a link arriving between passes.
    state.storage.sql.exec(`CREATE TRIGGER check_cleanup BEFORE DELETE ON browser_user BEGIN
      SELECT RAISE(ABORT, 'link still present') WHERE EXISTS (SELECT 1 FROM browser_link WHERE subject = OLD.id);
      INSERT INTO browser_link VALUES ('late', 'late', '{}', 'later', 'now', 'now', OLD.id, 'old');
    END`);
  });
  expect(await stub.removePerson(id.toUpperCase())).toBeUndefined();
  expect((await stub.removePerson(id))?.removed).toBe(true);
  await runInDurableObject(stub, (_instance, state) => {
    expect(state.storage.sql.exec("SELECT count(*) AS n FROM browser_link").one().n).toBe(0);
  });
});

it("refuses an absent, empty or short owner credential and an unknown person", async () => {
  const stub = directory();
  expect((await stub.issueBrowserLink(request("Person unknown"))).status).toBe(401);
  await runInDurableObject(stub, async (_instance, state) => {
    const { OWNER_TOKEN: _token, ...unset } = env;
    for (const settings of [unset, { ...env, OWNER_TOKEN: "" }, { ...env, OWNER_TOKEN: "short" }]) {
      expect(await issue({ sql: state.storage.sql, env: settings }, request("Owner short"))).toBeUndefined();
    }
    expect(state.storage.sql.exec("SELECT count(*) AS n FROM browser_user").one().n).toBe(0);
  });
});

it("ends only the browser's previous session on a successful switch", async () => {
  const stub = directory();
  const { id } = await stub.addPerson({ name: "Recipient", workspaces: 0 });
  const signIn = async () => {
    const token = await link(stub, request(`Owner ${env.OWNER_TOKEN}`));
    return withCookie(await stub.redeemBrowserLink(request(token.reveal())));
  };
  const previous = await signIn();
  const other = await signIn();
  const change = new Request(previous);
  change.headers.set("authorization", "unknown");
  expect((await stub.redeemBrowserLink(change.clone())).status).toBe(401);
  expect(await stub.browserViewer(previous.clone())).toBe(env.OWNER_PERSON_ID);
  const token = await link(stub, await personRequest(id, 1));
  change.headers.set("authorization", token.reveal());
  const next = await stub.redeemBrowserLink(change);
  expect(await stub.browserViewer(previous)).toBeUndefined();
  expect(await stub.browserViewer(other)).toBe(env.OWNER_PERSON_ID);
  expect(await stub.browserViewer(withCookie(next))).toBe(id);
});

it("leaves the current session alone when a stored link has expired", async () => {
  const stub = directory();
  vi.useFakeTimers({ toFake: ["Date"] });
  const first = await link(stub, request(`Owner ${env.OWNER_TOKEN}`));
  const cookie = withCookie(await stub.redeemBrowserLink(request(first.reveal())));
  const second = await link(stub, request(`Owner ${env.OWNER_TOKEN}`));
  const change = cookie.clone();
  change.headers.set("authorization", second.reveal());
  vi.setSystemTime(Date.now() + 300001);
  expect((await stub.redeemBrowserLink(change)).status).toBe(401);
  expect(await stub.browserViewer(cookie)).toBe(env.OWNER_PERSON_ID);
});

it("discards the page if the session ends during discovery", async () => {
  const stub = directory();
  const token = await link(stub, request(`Owner ${env.OWNER_TOKEN}`));
  const cookie = withCookie(await stub.redeemBrowserLink(request(token.reveal())));
  expect(await stub.browserViewer(cookie.clone())).toBe(env.OWNER_PERSON_ID);
  await runInDurableObject(stub, async (instance: DirectoryObject, state) => {
    const lookup = vi.spyOn(instance, "notedWorkspaces").mockImplementationOnce(async () => {
      state.storage.sql.exec("DELETE FROM browser_session");
      return [];
    });
    try {
      expect(await instance.browserWorkspaces(cookie)).toBeUndefined();
      expect(lookup).toHaveBeenCalledOnce();
    } finally {
      lookup.mockRestore();
    }
  });
});

async function searchFixture() {
  const stub = directory();
  const signIn = async () => {
    const token = await link(stub, request(`Owner ${env.OWNER_TOKEN}`));
    const session = withCookie(await stub.redeemBrowserLink(request(token.reveal())));
    return new Request("https://example.invalid/?retry=1", { headers: session.headers });
  };
  const first = await signIn();
  const second = await signIn();
  const check = vi.fn<() => Promise<boolean>>().mockRejectedValue(new Error("Unavailable"));
  await runInDurableObject(stub, (instance: DirectoryObject) => {
    Object.defineProperty(instance, "env", {
      value: {
        ...env,
        WORKSPACE: {
          getByName: (name: string) => ({
            admitsViewer: async () => {
              if (name === "known") return check();
              throw new Error("Unavailable");
            },
          }),
        },
      },
    });
    vi.spyOn(instance, "notedWorkspaces").mockResolvedValue(["known", "other"]);
  });
  check.mockResolvedValueOnce(true);
  expect((await stub.browserWorkspaces(first.clone()))?.workspaces).toEqual(["known"]);
  return { stub, first, second, check };
}

it("keeps earlier admissions private to one browser session of the same person", async () => {
  const { stub, first, second } = await searchFixture();
  expect(await stub.browserWorkspaces(first)).toMatchObject({ workspaces: [], unconfirmed: ["known"] });
  expect(await stub.browserWorkspaces(second)).toMatchObject({ workspaces: [], unconfirmed: [] });
});

it("does not let a late failure overwrite a newer refusal", async () => {
  const { stub, first, check } = await searchFixture();
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<boolean>();
  check
    .mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    })
    .mockResolvedValueOnce(false);
  await runInDurableObject(stub, async (instance: DirectoryObject) => {
    const early = instance.browserWorkspaces(first.clone());
    await started.promise;
    expect(await instance.browserWorkspaces(first.clone())).toMatchObject({ workspaces: [], unconfirmed: [] });
    pending.reject(new Error("Late"));
    expect(await early).toBeUndefined();
    expect(await instance.browserWorkspaces(first)).toMatchObject({ workspaces: [], unconfirmed: [] });
  });
});

it("keeps the deployment warning out of an ordinary person's inbox Help", async () => {
  const stub = directory();
  const { id } = await stub.addPerson({ name: "Reader", workspaces: 0 });
  const issued = await link(stub, await personRequest(id, 1));
  const opened = await stub.redeemBrowserLink(request(issued.reveal()));
  const session = withCookie(opened);
  expect(await stub.browserViewer(session)).toBe(id);
  const response = await stub.browserInbox(withCookie(opened));
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(html.includes("The unread count covers only workspaces that answered.")).toBe(true);
  expect(html.includes("Older workspaces")).toBe(false);
});
