import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { authenticate, authenticationBody } from "./passkey-sign-in.ts";
import { directory, origin, post, signIn } from "./passkey-test-support.ts";

const encoder = new TextEncoder();
function encode(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

// An ephemeral Ed25519 authenticator. Only its public COSE key enters the directory.
async function setup(owner = false) {
  const stub = directory();
  const person = await stub.addPerson({ name: "One", workspaces: 0 });
  const other = await stub.addPerson({ name: "Two", workspaces: 0 });
  const previous = await signIn(stub, other.id);
  let cookie = await signIn(stub, person.id);
  if (owner) {
    const link = await stub.issueBrowserLink(
      new Request(origin, { headers: { authorization: `Owner ${env.OWNER_TOKEN}` } }),
    );
    const opened = await stub.redeemBrowserLink(new Request(origin, { headers: { authorization: await link.text() } }));
    cookie = opened.headers.get("set-cookie")?.split(";")[0] ?? "";
  }
  const keys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  if (!("publicKey" in keys)) throw new Error("Expected a key pair");
  const { privateKey } = keys;
  const exported = await crypto.subtle.exportKey("raw", keys.publicKey);
  if (!(exported instanceof ArrayBuffer)) throw new Error("Expected raw public key bytes");
  const raw = new Uint8Array(exported);
  const cose = new Uint8Array([0xa4, 1, 1, 3, 0x27, 0x20, 6, 0x21, 0x58, 0x20, ...raw]);
  const id = encode(crypto.getRandomValues(new Uint8Array(32)));
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec(
      `INSERT INTO browser_passkey (id,publicKey,userId,credentialID,counter,deviceType,backedUp,fingerprint)
      SELECT 'test',?,subject,?,0,'singleDevice',0,fingerprint FROM browser_session WHERE subject = ?`,
      btoa(String.fromCharCode(...cose)),
      id,
      owner ? `owner:${env.OWNER_PERSON_ID}` : person.id,
    );
  });
  async function begin(session = "", counter = 0, rp = "example.invalid", site = origin, flags = 5) {
    const options = await stub.authenticationOptions(post(session));
    expect(options.status).toBe(200);
    const data = await options.json<{ challenge: string }>();
    expect(data).toMatchObject({ rpId: "example.invalid", userVerification: "required" });
    expect(data).not.toHaveProperty("allowCredentials");
    const proof = options.headers.get("set-cookie")?.split(";")[0];
    expect(proof).toBeTruthy();
    const client = encoder.encode(
      JSON.stringify({ type: "webauthn.get", challenge: data.challenge, origin: site, crossOrigin: false }),
    );
    const rpHash = await crypto.subtle.digest("SHA-256", encoder.encode(rp));
    const auth = new Uint8Array(37);
    auth.set(new Uint8Array(rpHash));
    auth[32] = flags;
    new DataView(auth.buffer).setUint32(33, counter);
    const hash = await crypto.subtle.digest("SHA-256", client);
    const signature = await crypto.subtle.sign(
      "Ed25519",
      privateKey,
      new Uint8Array([...auth, ...new Uint8Array(hash)]),
    );
    const body = JSON.stringify({
      response: {
        type: "public-key",
        id,
        rawId: id,
        response: {
          authenticatorData: encode(auth),
          clientDataJSON: encode(client),
          signature: encode(new Uint8Array(signature)),
        },
      },
    });
    const request = () => post([session, proof].filter(Boolean).join("; "), body);
    return { request, finish: () => stub.signInWithPasskey(request()) };
  }
  return { stub, person, other, previous, cookie, begin };
}

it("replaces a previous session only on success, rejects replay and keeps the token fingerprint", async () => {
  const { stub, person, previous, begin } = await setup();
  const attempt = await begin(previous);
  const result = await attempt.finish();
  expect(result.status).toBe(204);
  expect(result.body).toBeNull();
  const session = result.headers.get("set-cookie")?.split(";")[0] ?? "";
  expect(await stub.browserViewer(post(session))).toBe(person.id);
  expect(await stub.browserViewer(post(previous))).toBeUndefined();
  expect((await attempt.finish()).ok).toBe(false);
  await stub.renewPerson({ person: person.id, commandId: "renew" });
  expect(await stub.browserViewer(post(session))).toBeUndefined();
});

it("accepts repeated zero counters and requires an increase after a positive one", async () => {
  const { begin } = await setup();
  for (const [counter, ok] of [
    [0, true],
    [0, true],
    [2, true],
    [2, false],
    [1, false],
    [0, false],
    [3, true],
  ] as const) {
    const attempt = await begin("", counter);
    expect((await attempt.finish()).ok).toBe(ok);
    expect((await attempt.finish()).ok).toBe(false);
  }
});

it.each(["delete", "renew", "remove", "stale", "expire"])(
  "refuses an outstanding assertion after %s and preserves the old session",
  async (action) => {
    const { stub, person, other, cookie, previous, begin } = await setup();
    const attempt = await begin(previous);
    if (action === "delete") expect(await stub.removePasskey(post(cookie), "test")).toBe(true);
    if (action === "renew") await stub.renewPerson({ person: person.id, commandId: "renew" });
    if (action === "remove") await stub.removePerson(person.id);
    if (action === "stale" || action === "expire")
      await runInDurableObject(stub, (_instance, state) => {
        if (action === "stale") state.storage.sql.exec("UPDATE browser_passkey SET fingerprint='old'");
        else state.storage.sql.exec("UPDATE browser_challenge SET expiresAt='2000-01-01T00:00:00.000Z'");
      });
    const result = await attempt.finish();
    expect(result.ok).toBe(false);
    expect(result.headers.has("set-cookie")).toBe(false);
    expect(await stub.browserViewer(post(previous))).toBe(other.id);
  },
);

it.each(["OWNER_TOKEN", "OWNER_PERSON_ID"])("refuses the old owner key after changing %s", async (setting) => {
  const { stub, begin } = await setup(true);
  expect((await (await begin()).finish()).ok).toBe(true);
  const { request } = await begin();
  const body = await authenticationBody(request());
  if (!body) throw new Error("Expected an assertion");
  await runInDurableObject(stub, async (_instance, state) => {
    const changed = { sql: state.storage.sql, env: { ...env, [setting]: crypto.randomUUID() } };
    expect((await authenticate(changed, { request: request(), body })).ok).toBe(false);
  });
});

it("requires the exact origin, RP, verification, session and signed challenge", async () => {
  const { stub, begin, previous } = await setup();
  for (const bad of [
    new Request(origin),
    new Request(origin, { method: "POST" }),
    new Request(origin, { method: "POST", headers: { origin: "https://other.invalid" } }),
  ]) {
    expect((await stub.authenticationOptions(bad)).ok).toBe(false);
  }
  for (const attempt of [
    await begin("", 0, "invalid"),
    await begin("", 0, "example.invalid", "https://other.invalid"),
    await begin("", 0, "example.invalid", origin, 1),
  ]) {
    expect((await attempt.finish()).ok).toBe(false);
  }
  const { request, finish } = await begin(previous);
  const noSession = request();
  noSession.headers.set("cookie", noSession.headers.get("cookie")?.split("; ")[1] ?? "");
  expect((await stub.signInWithPasskey(noSession)).ok).toBe(false);
  const noProof = request();
  noProof.headers.set("cookie", previous);
  expect((await stub.signInWithPasskey(noProof)).ok).toBe(false);
  expect((await finish()).ok).toBe(true);
});

it("creates one session for two simultaneous completions", async () => {
  const { stub, begin } = await setup();
  const { finish } = await begin();
  const results = await Promise.all([finish(), finish()]);
  expect(results.map((result) => result.status).sort()).toEqual([204, 401]);
  await runInDurableObject(stub, (_instance, state) => {
    expect(state.storage.sql.exec("SELECT count(*) AS n FROM browser_session").one().n).toBe(3);
  });
});

it("refuses a late passkey write with the old fingerprint after renewal", async () => {
  const { stub, person, begin } = await setup();
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec("CREATE TABLE late_key AS SELECT * FROM browser_passkey");
  });
  await stub.renewPerson({ person: person.id, commandId: "renew" });
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec("INSERT INTO browser_passkey SELECT * FROM late_key");
  });
  expect((await (await begin()).finish()).ok).toBe(false);
  expect(await stub.browserViewer(post(await signIn(stub, person.id, 2)))).toBe(person.id);
});

it("refuses completion at a different configured web address or without the original POST origin", async () => {
  const { stub, begin } = await setup();
  const { request, finish } = await begin();
  const body = await authenticationBody(request());
  if (!body) throw new Error("Expected an assertion");
  await runInDurableObject(stub, async (_instance, state) => {
    const changed = { sql: state.storage.sql, env: { ...env, WEB_ORIGIN: "https://other.invalid" } };
    expect((await authenticate(changed, { request: request(), body })).ok).toBe(false);
  });
  const wrong = request();
  wrong.headers.delete("origin");
  expect((await stub.signInWithPasskey(wrong)).ok).toBe(false);
  expect((await stub.signInWithPasskey(post("", "{}"))).status).toBe(400);
  expect((await finish()).ok).toBe(true);
});
