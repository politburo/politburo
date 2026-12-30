import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LINK_SECONDS, type LinkSink, makeAuth, OWNER_EMAIL } from "./auth.ts";
import { ownerAdmits } from "./index.ts";

const ORIGIN = "http://localhost";
const OWNER = { authorization: `Owner ${env.OWNER_TOKEN}` };

async function addPerson(id: string, token: string): Promise<void> {
  const response = await SELF.fetch(`${ORIGIN}/trial/people`, {
    method: "POST",
    headers: { ...OWNER, "content-type": "application/json" },
    body: JSON.stringify({ id, token }),
  });
  expect(response.status).toBe(200);
}

async function renew(id: string, token: string): Promise<Response> {
  return SELF.fetch(`${ORIGIN}/trial/people/${id}/renew`, {
    method: "POST",
    headers: { ...OWNER, "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
}

async function link(token: string): Promise<Response> {
  return SELF.fetch(`${ORIGIN}/trial/link`, {
    method: "POST",
    headers: { authorization: `Person ${token}`, origin: ORIGIN },
  });
}

async function linkUrl(token: string): Promise<string> {
  const response = await link(token);
  expect(response.status).toBe(200);
  const { url } = await response.json<{ url: string }>();
  return url;
}

/** Opens the link as a browser would, and gives back the session cookie it set. */
async function open(
  url: string,
): Promise<{ readonly status: number; readonly location: string; readonly cookie?: string }> {
  const response = await SELF.fetch(url, { redirect: "manual" });
  const cookie = response.headers
    .getSetCookie()
    .find((c) => c.startsWith("better-auth.session_token="))
    ?.split(";")[0];
  return {
    status: response.status,
    location: response.headers.get("location") ?? "",
    ...(cookie === undefined ? {} : { cookie }),
  };
}

async function session(cookie: string): Promise<unknown> {
  const response = await SELF.fetch(`${ORIGIN}/api/auth/get-session`, { headers: { cookie } });
  expect(response.status).toBe(200);
  return response.json();
}

/** Adds a passkey row for a person, or for the owner's address, as a registration would leave it. */
async function addPasskey(id: string, credentialID: string, email = `${id}@people.invalid`): Promise<void> {
  const stub = env.TRIAL.get(env.TRIAL.idFromName("trial"));
  await runInDurableObject(stub, async (_instance, state) => {
    const auth = makeAuth({ sql: state.storage.sql, baseURL: ORIGIN, secret: env.AUTH_SECRET, sink: {} });
    const context = await auth.$context;
    const found = await context.internalAdapter.findUserByEmail(email);
    await context.adapter.create({
      model: "passkey",
      data: {
        userId: found?.user.id ?? "",
        name: `${id}'s key`,
        publicKey: "key",
        credentialID,
        counter: 0,
        deviceType: "singleDevice",
        backedUp: false,
        transports: "internal",
        createdAt: new Date(),
      },
    });
  });
}

/** Counts passkeys by their own id, so a row left behind by its user counts. */
async function passkeys(credentialID: string): Promise<number> {
  const stub = env.TRIAL.get(env.TRIAL.idFromName("trial"));
  return runInDurableObject(
    stub,
    (_instance, state) =>
      state.storage.sql
        .exec<{ n: number }>("SELECT count(*) AS n FROM passkey WHERE credentialID = ?", credentialID)
        .one().n,
  );
}

/** What the object would hold had the owner token been another when the owner's records were made. */
async function changeOwnerToken(): Promise<void> {
  const stub = env.TRIAL.get(env.TRIAL.idFromName("trial"));
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec("UPDATE trial_owner SET fingerprint = 'of-the-token-before'");
  });
}

async function ownerLinkUrl(): Promise<string> {
  const response = await SELF.fetch(`${ORIGIN}/trial/link`, { method: "POST", headers: { ...OWNER, origin: ORIGIN } });
  expect(response.status).toBe(200);
  const { url } = await response.json<{ url: string }>();
  return url;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("a link that works once", () => {
  it("signs in the person whose token asked for it", async () => {
    await addPerson("ada", "token-ada-1");
    const opened = await open(await linkUrl("token-ada-1"));
    expect(opened.status).toBe(302);
    expect(opened.location).toBe(`${ORIGIN}/`);
    expect(opened.cookie).toBeDefined();
    expect(await session(opened.cookie ?? "")).toMatchObject({
      user: { email: "ada@people.invalid" },
    });
  });

  it("is refused at its second use", async () => {
    await addPerson("bea", "token-bea-1");
    const url = await linkUrl("token-bea-1");
    expect((await open(url)).cookie).toBeDefined();
    const again = await open(url);
    expect(again.cookie).toBeUndefined();
    expect(again.location).toContain("error=INVALID_TOKEN");
  });

  it("works at its limit and is refused one millisecond past it", async () => {
    await addPerson("cy", "token-cy-1");
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const atLimit = await linkUrl("token-cy-1");
    const pastLimit = await linkUrl("token-cy-1");

    vi.setSystemTime(start + LINK_SECONDS * 1000);
    expect((await open(atLimit)).cookie).toBeDefined();

    vi.setSystemTime(start + LINK_SECONDS * 1000 + 1);
    const late = await open(pastLimit);
    expect(late.cookie).toBeUndefined();
    expect(late.location).toContain("error=INVALID_TOKEN");
  });

  it("is never made for a token the directory does not hold", async () => {
    expect((await link("token-nobody")).status).toBe(401);
  });

  it("is not offered by Better Auth's own route, which takes any address", async () => {
    const response = await SELF.fetch(`${ORIGIN}/api/auth/sign-in/magic-link`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email: "ada@people.invalid" }),
    });
    expect(response.status).toBe(404);
  });

  it("never makes a person: a link for an address with no user is refused on use", async () => {
    const stub = env.TRIAL.get(env.TRIAL.idFromName("trial"));
    const url = await runInDurableObject(stub, async (_instance, state) => {
      const sink: LinkSink = {};
      const auth = makeAuth({ sql: state.storage.sql, baseURL: ORIGIN, secret: env.AUTH_SECRET, sink });
      await auth.api.signInMagicLink({
        body: { email: "stranger@people.invalid", callbackURL: "/" },
        headers: new Headers({ origin: ORIGIN }),
      });
      return sink.url ?? "";
    });
    const opened = await open(url);
    expect(opened.cookie).toBeUndefined();
    expect(opened.location).toContain("error=new_user_signup_disabled");
  });
});

describe("ending a person's browser sessions", () => {
  it("ends them when the person's token is renewed", async () => {
    await addPerson("dee", "token-dee-1");
    const { cookie } = await open(await linkUrl("token-dee-1"));
    expect(await session(cookie ?? "")).not.toBeNull();

    const renewed = await renew("dee", "token-dee-2");
    expect(renewed.status).toBe(200);
    expect(await session(cookie ?? "")).toBeNull();
    expect((await link("token-dee-1")).status).toBe(401);
  });

  it("ends a link made before the renewal and used after it", async () => {
    await addPerson("gus", "token-gus-1");
    const url = await linkUrl("token-gus-1");
    expect((await renew("gus", "token-gus-2")).status).toBe(200);
    const opened = await open(url);
    expect(opened.cookie).toBeUndefined();
    expect(opened.location).toContain("error=INVALID_TOKEN");
  });

  it("ends only the renewed person's links and passkeys", async () => {
    await addPerson("hal", "token-hal-1");
    await addPerson("ivy", "token-ivy-1");
    await addPasskey("ivy", "credential-ivy");
    const other = await linkUrl("token-ivy-1");
    expect((await renew("hal", "token-hal-2")).status).toBe(200);
    expect((await open(other)).cookie).toBeDefined();
    expect(await passkeys("credential-ivy")).toBe(1);
  });

  it("deletes a passkey added before the renewal", async () => {
    await addPerson("jo", "token-jo-1");
    await addPasskey("jo", "credential-jo");
    expect(await passkeys("credential-jo")).toBe(1);
    expect((await renew("jo", "token-jo-2")).status).toBe(200);
    expect(await passkeys("credential-jo")).toBe(0);
  });

  it("adds no id that is not in lower case, and an add that fails leaves no token", async () => {
    await addPerson("max", "token-max-1");
    const upper = await SELF.fetch(`${ORIGIN}/trial/people`, {
      method: "POST",
      headers: { ...OWNER, "content-type": "application/json" },
      body: JSON.stringify({ id: "MAX", token: "token-MAX-1" }),
    });
    expect(upper.status).toBe(400);
    expect(await upper.json()).toEqual({ error: "id_not_lower_case" });
    expect((await link("token-MAX-1")).status).toBe(401);

    // Better Auth refusing the user stands in for any failure of the add.
    const stub = env.TRIAL.get(env.TRIAL.idFromName("trial"));
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(`CREATE TRIGGER refuse BEFORE INSERT ON "user" BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    });
    const failed = await SELF.fetch(`${ORIGIN}/trial/people`, {
      method: "POST",
      headers: { ...OWNER, "content-type": "application/json" },
      body: JSON.stringify({ id: "ned", token: "token-ned-1" }),
    }).catch((error: unknown) => error);
    expect(failed).not.toMatchObject({ status: 200 });
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("DROP TRIGGER refuse");
    });
    expect((await link("token-ned-1")).status).toBe(401);
  });

  it("refuses to renew or remove an id the directory does not hold", async () => {
    const renewed = await renew("nobody", "token-nobody-2");
    expect(renewed.status).toBe(404);
    expect(await renewed.json()).toEqual({ error: "person_unknown" });
    const removed = await SELF.fetch(`${ORIGIN}/trial/people/nobody`, { method: "DELETE", headers: OWNER });
    expect(removed.status).toBe(404);
    expect(await removed.json()).toEqual({ error: "person_unknown" });
  });

  it("refuses the owner's routes to a request with no owner token", async () => {
    const removed = await SELF.fetch(`${ORIGIN}/trial/people/nobody`, { method: "DELETE" });
    expect(removed.status).toBe(401);
  });

  it("admits nobody as the owner while the owner token is unset, empty or absent", () => {
    const bare = new Request(ORIGIN);
    const owner = (token: string) => new Request(ORIGIN, { headers: { authorization: `Owner ${token}` } });
    expect(ownerAdmits(bare, undefined)).toBe(false);
    expect(ownerAdmits(bare, "")).toBe(false);
    expect(ownerAdmits(owner(""), "")).toBe(false);
    expect(ownerAdmits(owner("other"), "token")).toBe(false);
    expect(ownerAdmits(owner("token"), "token")).toBe(true);
  });

  it("finishes a removal that failed partway when it is retried", async () => {
    await addPerson("kit", "token-kit-1");
    await addPasskey("kit", "credential-kit");
    const stub = env.TRIAL.get(env.TRIAL.idFromName("trial"));
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(`CREATE TRIGGER refuse BEFORE DELETE ON "user" BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    });
    const failed = await SELF.fetch(`${ORIGIN}/trial/people/kit`, { method: "DELETE", headers: OWNER }).catch(
      (error: unknown) => error,
    );
    expect(failed).not.toMatchObject({ status: 200 });
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("DROP TRIGGER refuse");
    });

    const retried = await SELF.fetch(`${ORIGIN}/trial/people/kit`, { method: "DELETE", headers: OWNER });
    expect(retried.status).toBe(200);
    expect(await passkeys("credential-kit")).toBe(0);
  });

  it("ends an unused link even when the removal fails at the user's deletion", async () => {
    await addPerson("lux", "token-lux-1");
    const unused = await linkUrl("token-lux-1");
    const stub = env.TRIAL.get(env.TRIAL.idFromName("trial"));
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `CREATE TRIGGER refuse_lux BEFORE DELETE ON "user" BEGIN SELECT RAISE(ABORT, 'refused'); END`,
      );
    });
    const failed = await SELF.fetch(`${ORIGIN}/trial/people/lux`, { method: "DELETE", headers: OWNER }).catch(
      (error: unknown) => error,
    );
    expect(failed).not.toMatchObject({ status: 200 });
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("DROP TRIGGER refuse_lux");
    });

    const opened = await open(unused);
    expect(opened.location).toContain("error=INVALID_TOKEN");
    expect(opened.cookie).toBeUndefined();
  });

  it("removes nobody for an id that differs from a person's only in case", async () => {
    await addPerson("ola", "token-ola-1");
    await addPasskey("ola", "credential-ola");

    const removed = await SELF.fetch(`${ORIGIN}/trial/people/OLA`, { method: "DELETE", headers: OWNER });
    expect(removed.status).toBe(404);
    expect(await passkeys("credential-ola")).toBe(1);
    const { cookie } = await open(await linkUrl("token-ola-1"));
    expect(await session(cookie ?? "")).not.toBeNull();
  });

  it("ends them when the person is removed from the directory", async () => {
    await addPerson("eve", "token-eve-1");
    const { cookie } = await open(await linkUrl("token-eve-1"));
    expect(await session(cookie ?? "")).not.toBeNull();

    const removed = await SELF.fetch(`${ORIGIN}/trial/people/eve`, { method: "DELETE", headers: OWNER });
    expect(removed.status).toBe(200);
    expect(await session(cookie ?? "")).toBeNull();
    expect((await link("token-eve-1")).status).toBe(401);
  });

  it("ends a removed person's unused link, which would sign in a person added again with the same id", async () => {
    await addPerson("pia", "token-pia-1");
    const unused = await linkUrl("token-pia-1");

    const removed = await SELF.fetch(`${ORIGIN}/trial/people/pia`, { method: "DELETE", headers: OWNER });
    expect(removed.status).toBe(200);
    await addPerson("pia", "token-pia-2");
    const opened = await open(unused);
    expect(opened.location).toContain("error=INVALID_TOKEN");
    expect(opened.cookie).toBeUndefined();
  });

  it("ends a link asked for while the removal runs, which would sign in a person added again with the same id", async () => {
    const asked: string[] = [];
    for (let round = 0; round < 10; round += 1) {
      const id = `quin-${round}`;
      await addPerson(id, `token-${id}-1`);
      const [removed, ...links] = await Promise.all([
        SELF.fetch(`${ORIGIN}/trial/people/${id}`, { method: "DELETE", headers: OWNER }),
        link(`token-${id}-1`),
        link(`token-${id}-1`),
        link(`token-${id}-1`),
      ]);
      expect(removed.status).toBe(200);
      for (const each of links) {
        if (each.status === 200) asked.push((await each.json<{ url: string }>()).url);
      }
      await addPerson(id, `token-${id}-2`);
    }
    const opened = await Promise.all(asked.map((url) => open(url)));
    expect(opened.filter((each) => each.cookie !== undefined)).toEqual([]);
  });

  it("leaves no user behind when an add fails at the person's row, so the id can be added again", async () => {
    const stub = env.TRIAL.get(env.TRIAL.idFromName("trial"));
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        "CREATE TRIGGER refuse_row BEFORE INSERT ON trial_people BEGIN SELECT RAISE(ABORT, 'refused'); END",
      );
    });
    const failed = await SELF.fetch(`${ORIGIN}/trial/people`, {
      method: "POST",
      headers: { ...OWNER, "content-type": "application/json" },
      body: JSON.stringify({ id: "qed", token: "token-qed-1" }),
    }).catch((error: unknown) => error);
    expect(failed).not.toMatchObject({ status: 200 });
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("DROP TRIGGER refuse_row");
    });
    await addPerson("qed", "token-qed-2");
    const opened = await open(await linkUrl("token-qed-2"));
    expect(opened.cookie).toBeDefined();
  });

  it("takes away a removed person's passkeys, which would sign them in with no session", async () => {
    await addPerson("fay", "token-fay-1");
    await addPasskey("fay", "credential-fay");
    expect(await passkeys("credential-fay")).toBe(1);

    const removed = await SELF.fetch(`${ORIGIN}/trial/people/fay`, { method: "DELETE", headers: OWNER });
    expect(removed.status).toBe(200);
    expect(await passkeys("credential-fay")).toBe(0);
  });
});

describe("the deployment owner's ways in, when the owner token changes", () => {
  it("signs the owner in with a link the owner token asks for", async () => {
    const opened = await open(await ownerLinkUrl());
    expect(await session(opened.cookie ?? "")).toMatchObject({ user: { email: OWNER_EMAIL } });
  });

  it("ends a session made under the old token", async () => {
    const { cookie } = await open(await ownerLinkUrl());
    expect(await session(cookie ?? "")).not.toBeNull();
    await changeOwnerToken();
    expect(await session(cookie ?? "")).toBeNull();
  });

  it("refuses a link made under the old token and used after the change", async () => {
    const url = await ownerLinkUrl();
    await changeOwnerToken();
    const opened = await open(url);
    expect(opened.cookie).toBeUndefined();
    expect(opened.location).toContain("error=INVALID_TOKEN");
  });

  it("deletes a passkey made under the old token, and one a session of the old token added", async () => {
    await ownerLinkUrl();
    await addPasskey("owner", "credential-owner", OWNER_EMAIL);
    const { cookie } = await open(await ownerLinkUrl());
    await addPasskey("owner", "credential-owner-from-session", OWNER_EMAIL);
    expect(await session(cookie ?? "")).not.toBeNull();
    await changeOwnerToken();
    // The check runs on a request, before the request reads any of it.
    expect(await session(cookie ?? "")).toBeNull();
    expect(await passkeys("credential-owner")).toBe(0);
    expect(await passkeys("credential-owner-from-session")).toBe(0);
  });

  it("keeps the owner signed in while the token stays the same, and leaves people's passkeys and sessions", async () => {
    await addPerson("lou", "token-lou-1");
    await addPasskey("lou", "credential-lou");
    const lou = await open(await linkUrl("token-lou-1"));
    const { cookie } = await open(await ownerLinkUrl());
    expect(await session(cookie ?? "")).not.toBeNull();
    await changeOwnerToken();
    const again = await open(await ownerLinkUrl());
    expect(await session(again.cookie ?? "")).toMatchObject({ user: { email: OWNER_EMAIL } });
    // Counted after the requests that ran the owner's deletion, so a
    // deletion that took everyone's records fails here.
    expect(await passkeys("credential-lou")).toBe(1);
    expect(await session(lou.cookie ?? "")).not.toBeNull();
  });
});
