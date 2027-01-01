import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { REQUEST_BODY_MAX_BYTES, Secret } from "@politburo/core";
import { expect, it } from "vitest";
import type { DirectoryObject } from "../directory-object/directory-object.ts";
import { PersonTokenKey } from "../person-token/person-token.ts";
import { listPasskeys, registrationBody, registrationOptions, removePasskey } from "./passkeys.ts";

const origin = "https://example.invalid";

function directory(): DurableObjectStub<DirectoryObject> {
  if (!env.DIRECTORY) throw new Error("Expected a directory");
  return env.DIRECTORY.get(env.DIRECTORY.newUniqueId());
}

async function signIn(stub: DurableObjectStub<DirectoryObject>, person: string, generation = 1): Promise<string> {
  const key = await PersonTokenKey.derive(new Secret(env.DEPLOYMENT_SECRET ?? ""));
  const token = await key.sign({ person, generation });
  const link = await stub.issueBrowserLink(
    new Request(origin, { headers: { authorization: `Person ${token.reveal()}` } }),
  );
  const opened = await stub.redeemBrowserLink(new Request(origin, { headers: { authorization: await link.text() } }));
  const cookie = opened.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("Expected a session");
  return cookie;
}

function post(cookie: string, body?: string): Request {
  return new Request(origin, { method: "POST", headers: { cookie, origin }, ...(body === undefined ? {} : { body }) });
}

it("keeps registration challenges separate from links and bound to an authenticated same-origin POST", async () => {
  const stub = directory();
  const person = await stub.addPerson({ name: "One", workspaces: 0 });
  const cookie = await signIn(stub, person.id);
  for (const bad of [
    new Request(origin, { headers: { cookie, origin } }),
    post(""),
    new Request(origin, { method: "POST", headers: { cookie, origin: "https://other.invalid" } }),
  ]) {
    expect((await stub.registrationOptions(bad)).ok).toBe(false);
  }
  const options = await stub.registrationOptions(post(cookie));
  expect(options.status).toBe(200);
  expect(await options.json()).toMatchObject({
    rp: { id: "example.invalid" },
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
  expect(options.headers.get("set-cookie")).toContain("HttpOnly");
  await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    expect(sql.exec("SELECT count(*) AS n FROM browser_link").one().n).toBe(0);
    expect(
      sql
        .exec(
          "SELECT count(*) AS n FROM browser_challenge c JOIN browser_session s ON c.subject=s.subject AND c.fingerprint=s.fingerprint WHERE c.ceremony='registration' AND c.origin=? AND c.rpId='example.invalid'",
          origin,
        )
        .one().n,
    ).toBe(1);
  });
  expect((await stub.registerPasskey(post(cookie, "{}"))).ok).toBe(false);
});

it("registers a discoverable passkey and lists the saved record", async () => {
  const stub = directory();
  const person = await stub.addPerson({ name: "One", workspaces: 0 });
  const cookie = await signIn(stub, person.id);
  const options = await stub.registrationOptions(post(cookie));
  const challengeCookie = options.headers.get("set-cookie")?.split(";")[0];
  expect(challengeCookie).toBeTruthy();
  const { challenge } = await options.json<{ challenge: string }>();
  // Public fixture from Chromium's virtual CTAP2 authenticator for example.invalid.
  // With "none" attestation the client data carries the fresh challenge separately.
  const id = "zjseiQjJEJ630O69rPkm2AxWo8uz1ONrGYARvECR8w8";
  const attestationObject =
    "o2NmbXRkbm9uZWdhdHRTdG10oGhhdXRoRGF0YViBJnieIDZhHoSuxlBFqFBiSKiV5H-n3-pQ5K0QyFXL8rlFAAAAAQECAwQFBgcIAQIDBAUGBwgAIM47HokIyRCet9Duvaz5JtgMVqPLs9TjaxmAEbxAkfMPpAEBAycgBiFYIDU0TtWG-psth1wRcWrrS5FC8t063zOuYcafaVyzuF82";
  const clientDataJSON = btoa(JSON.stringify({ type: "webauthn.create", challenge, origin, crossOrigin: false }))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
  const response = { id, rawId: id, type: "public-key", response: { attestationObject, clientDataJSON } };
  const body = JSON.stringify({ name: "Laptop", response });
  const complete = () => stub.registerPasskey(post(`${cookie}; ${challengeCookie}`, body));
  expect((await complete()).status).toBe(204);
  expect((await complete()).status).toBe(400);
  expect(await stub.listPasskeys(post(cookie))).toEqual([{ id: expect.any(String), name: "Laptop" }]);
});

it.each(["renew", "remove"])(
  "scopes passkeys by subject and fingerprint and clears both tables on %s",
  async (action) => {
    const stub = directory();
    const first = await stub.addPerson({ name: "One", workspaces: 0 });
    const other = await stub.addPerson({ name: "Two", workspaces: 0 });
    const cookie = await signIn(stub, first.id);
    const second = await signIn(stub, other.id);
    await stub.registrationOptions(post(cookie));
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      for (const id of ["kept", "gone", "stale"]) {
        sql.exec(
          `INSERT INTO browser_passkey (id,name,publicKey,userId,credentialID,counter,deviceType,backedUp,fingerprint)
        SELECT ?,?,'key',subject,?,0,'multiDevice',1, CASE WHEN ?='stale' THEN 'old' ELSE fingerprint END FROM browser_session WHERE subject=?`,
          id,
          id,
          id,
          id,
          first.id,
        );
      }
    });
    expect(await stub.listPasskeys(new Request(origin, { headers: { cookie: second } }))).toEqual([]);
    expect(await stub.removePasskey(post(second), "gone")).toBe(false);
    expect(await stub.removePasskey(post(cookie), "stale")).toBe(false);
    expect(await stub.removePasskey(post(cookie), "gone")).toBe(true);
    expect(await stub.listPasskeys(new Request(origin, { headers: { cookie } }))).toEqual([
      { id: "kept", name: "kept" },
    ]);
    if (action === "renew") await stub.renewPerson({ person: first.id, commandId: "renew" });
    else await stub.removePerson(first.id);
    expect(await stub.listPasskeys(new Request(origin, { headers: { cookie } }))).toBeUndefined();
    await runInDurableObject(stub, (_instance, state) => {
      expect(state.storage.sql.exec("SELECT count(*) AS n FROM browser_passkey").one().n).toBe(0);
      expect(state.storage.sql.exec("SELECT count(*) AS n FROM browser_challenge").one().n).toBe(0);
    });
  },
);

it.each(["OWNER_TOKEN", "OWNER_PERSON_ID"])("refuses the previous owner's session on changing %s", async (setting) => {
  const stub = directory();
  const link = await stub.issueBrowserLink(
    new Request(origin, { headers: { authorization: `Owner ${env.OWNER_TOKEN}` } }),
  );
  const opened = await stub.redeemBrowserLink(new Request(origin, { headers: { authorization: await link.text() } }));
  const cookie = opened.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("Expected a session");
  expect((await stub.registrationOptions(post(cookie))).ok).toBe(true);
  await runInDurableObject(stub, async (_instance, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO browser_passkey (id,publicKey,userId,credentialID,counter,deviceType,backedUp,fingerprint)
        SELECT 'item','public',subject,'credential',0,'multiDevice',1,fingerprint FROM browser_session`);
    const changed = { sql, env: { ...env, [setting]: crypto.randomUUID() } };
    expect(await listPasskeys(changed, post(cookie))).toBeUndefined();
    expect(await removePasskey(changed, { request: post(cookie), id: "item" })).toBe(false);
    expect((await registrationOptions(changed, post(cookie))).status).toBe(401);
  });
});

it("bounds the registration body and forwards only a name and response", async () => {
  const response = {
    type: "public-key",
    id: "test",
    rawId: "test",
    response: { clientDataJSON: "data", attestationObject: "object" },
  };
  const body = JSON.stringify({ response, name: " Test ", createSession: true, subject: "untrusted" }).padEnd(
    REQUEST_BODY_MAX_BYTES,
  );
  expect(await registrationBody(post("", body))).toEqual({ response, name: "Test" });
  expect(await registrationBody(post("", `${body} `))).toBeUndefined();
  expect(await registrationBody(post("", "{"))).toBeUndefined();
});

it("refuses a late registration carrying the session fingerprint from before renewal", async () => {
  const stub = directory();
  const person = await stub.addPerson({ name: "One", workspaces: 0 });
  const cookie = await signIn(stub, person.id);
  expect((await stub.registrationOptions(post(cookie))).ok).toBe(true);
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec("CREATE TABLE pending_registration AS SELECT subject, fingerprint FROM browser_challenge");
  });
  await stub.renewPerson({ person: person.id, commandId: "renew" });
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec(`INSERT INTO browser_passkey (id,publicKey,userId,credentialID,counter,deviceType,backedUp,fingerprint)
      SELECT 'late','public',subject,'credential',0,'multiDevice',1,fingerprint FROM pending_registration`);
    expect(state.storage.sql.exec("SELECT count(*) AS n FROM browser_passkey").one().n).toBe(1);
  });
  const fresh = await signIn(stub, person.id, 2);
  expect(await stub.listPasskeys(new Request(origin, { headers: { cookie: fresh } }))).toEqual([]);
  expect(await stub.removePasskey(post(fresh), "late")).toBe(false);
  const options = await stub.registrationOptions(post(fresh));
  expect(await options.json()).toMatchObject({ excludeCredentials: [] });
});
