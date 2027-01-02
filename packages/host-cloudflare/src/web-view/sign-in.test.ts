import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Secret } from "@politburo/core";
import { afterEach, expect, it, vi } from "vitest";
import { linkKey } from "../browser-sign-in/browser-sign-in.ts";
import { DIRECTORY_NAME } from "../directory-object/directory-object.ts";
import { serveSignIn } from "./sign-in.ts";

const origin = "https://example.invalid";
const owner = `Owner ${env.OWNER_TOKEN}`;
function send(path: string, init?: RequestInit) {
  return exports.default.fetch(new Request(`${origin}${path}`, { ...init, redirect: "manual" }));
}

async function issue() {
  const issued = await send("/sign-in/link", { method: "POST", headers: { authorization: owner } });
  expect(issued.status).toBe(200);
  expect(issued.headers.get("cache-control")).toContain("no-store");
  const { path } = await issued.json<{ path: string }>();
  expect(path.includes(owner.slice(6))).toBe(false);
  return path;
}

async function preview(path: string, existing = "") {
  const landing = await send(path, { headers: { cookie: existing } });
  const html = await landing.text();
  const cookies = landing.headers.getSetCookie();
  const set = cookies[0];
  if (cookies.length !== 1 || !set?.startsWith("__Host-politburo-pre-"))
    throw new Error("Expected only the pre-session cookie");
  for (const flag of ["Secure", "HttpOnly", "Path=/", "Max-Age=300", "SameSite=Lax"])
    expect(set.includes(flag)).toBe(true);
  expect(set.includes("Domain=")).toBe(false);
  const cookie = set.split(";")[0];
  const proof = /name="csrf" value="([a-f0-9]{96})"/.exec(html)?.[1];
  if (!cookie || !proof) throw new Error("Missing form proof");
  const params = new URL(path, origin).searchParams;
  params.set("csrf", proof);
  return { landing, html, cookie, body: params.toString() };
}

function submit(form: { readonly cookie: string; readonly body: string }, headers: Record<string, string>) {
  return send("/sign-in", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...headers,
      cookie: [headers.cookie, form.cookie].filter(Boolean).join("; "),
    },
    body: form.body,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("does not issue from a cookie or accept a cross-origin browser request", async () => {
  const nonempty = await send("/sign-in/link", { method: "POST", headers: { authorization: owner }, body: "{}" });
  expect(nonempty.status).toBe(400);
  for (const headers of [{ cookie: "unrelated=1" }, { authorization: "Owner bad" }, { authorization: owner, origin }]) {
    const answer = await send("/sign-in/link", { method: "POST", headers });
    expect(answer.ok).toBe(false);
  }
});

it("allows previews, checks the exact origin and consumes only on Continue", async () => {
  const path = await issue();
  const form = await preview(path);
  for (const { landing, html } of [form, await preview(path, form.cookie)]) {
    expect(landing.status).toBe(200);
    expect(landing.headers.get("referrer-policy")).toBe("strict-origin");
    expect(landing.headers.get("cache-control")).toContain("no-store");
    expect(html.includes('action="/sign-in"')).toBe(true);
    expect(html.includes(owner.slice(6))).toBe(false);
    expect(html.includes(path)).toBe(false);
  }
  if (!env.DIRECTORY) throw new Error("Missing test directory");
  const token = new URL(path, origin).searchParams.get("token");
  if (!token) throw new Error("Expected a link");
  const key = await linkKey(new Secret(token));
  await runInDurableObject(env.DIRECTORY.getByName(DIRECTORY_NAME), (_instance, state) => {
    expect(state.storage.sql.exec("SELECT count(*) AS n FROM browser_link WHERE identifier = ?", key).one().n).toBe(1);
    expect(state.storage.sql.exec("SELECT count(*) AS n FROM browser_session").one().n).toBe(0);
  });
  for (const wrong of ["null", `${origin}:444`, `${origin}.invalid`, "http://example.invalid", ""]) {
    expect((await submit(form, wrong ? { origin: wrong } : {})).status).toBe(403);
  }
  const accepted = await submit(form, { origin });
  expect(accepted.status).toBe(303);
  expect(accepted.headers.get("location")).toBe("/workspaces");
  expect(accepted.headers.get("clear-site-data")).toBe('"storage"');
  const cookie = accepted.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("Expected a session");
  const replay = await submit(form, { origin, cookie });
  expect(replay.status).toBe(401);
  const refusal = await replay.text();
  expect(refusal.includes(token)).toBe(false);
  expect(refusal.includes("Open a new link")).toBe(true);
  expect(replay.headers.get("referrer-policy")).toBe("strict-origin");
  expect(replay.headers.get("cache-control")).toContain("no-store");
  expect(Array.from(accepted.headers.values()).some((value) => value.includes(token))).toBe(false);
  expect(await accepted.text()).toBe("");
  const page = await send("/workspaces", { headers: { cookie } });
  expect(page.status).toBe(200);
  expect(await page.text()).toContain(env.OWNER_PERSON_ID);
  expect((await send("/sign-in/link", { method: "POST", headers: { cookie } })).status).toBe(401);
  expect((await send("/d/v1/list_people", { method: "POST", headers: { cookie }, body: "{}" })).ok).toBe(false);
});

it("offers recovery when the pre-session expires between preview and Continue", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const form = await preview(await issue());
  vi.setSystemTime(Date.now() + 301000);
  const result = await submit({ ...form, cookie: "" }, { origin });
  expect(result.status).toBe(403);
  expect(result.headers.has("set-cookie")).toBe(false);
  const recovery = await result.text();
  expect(recovery.includes("Open a new link")).toBe(true);
  for (const value of new URLSearchParams(form.body).values()) expect(recovery.includes(value)).toBe(false);
});

it("leaves an expired link unusable", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const path = await issue();
  vi.setSystemTime(Date.now() + 300001);
  const form = await preview(path);
  const result = await submit(form, { origin });
  expect(result.status).toBe(401);
  const token = new URL(path, origin).searchParams.get("token");
  if (!token) throw new Error("Expected a test link");
  const refusal = await result.text();
  expect(refusal.includes(token)).toBe(false);
  expect(refusal.includes("Open a new link")).toBe(true);
});

it("keeps query values, credentials and failures out of logs and error pages", async () => {
  if (!env.DIRECTORY) throw new Error("Missing test directory");
  const error = vi.spyOn(console, "error");
  const warn = vi.spyOn(console, "warn");
  const log = vi.spyOn(console, "log");
  const path = await issue();
  const token = new URL(path, origin).searchParams.get("token");
  if (!token) throw new Error("Missing test link");
  const form = await preview(path);
  await submit(form, { origin });
  const failure = new Error(`${path} ${owner}`);
  const broken = {
    ...env,
    get DIRECTORY(): never {
      throw failure;
    },
  };
  const response = await serveSignIn(
    new Request(`${origin}/sign-in/link`, { method: "POST", headers: { authorization: owner } }),
    broken,
  );
  expect(response.status).toBe(503);
  expect((await response.text()).length).toBe(0);
  const failed = await serveSignIn(
    new Request(`${origin}/sign-in`, {
      method: "POST",
      headers: { origin, cookie: form.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: form.body,
    }),
    broken,
  );
  expect(failed.status).toBe(503);
  expect((await failed.text()).length).toBe(0);
  expect(Array.from(failed.headers.values()).some((value) => value.includes(token))).toBe(false);
  expect(error.mock.calls.length + warn.mock.calls.length + log.mock.calls.length).toBe(0);
});

it("previews a link without even accessing the directory binding", async () => {
  let reads = 0;
  const unavailable = {
    ...env,
    get DIRECTORY(): never {
      reads++;
      throw new Error("Directory unavailable");
    },
  };
  const landing = await serveSignIn(new Request(`${origin}/sign-in?token=${"a".repeat(32)}`), unavailable);
  expect(reads).toBe(0);
  expect(landing.status).toBe(200);
});

it("rejects queries on issuance and malformed forms without consuming a valid link", async () => {
  const issued = await send("/sign-in/link?x=1", { method: "POST", headers: { authorization: owner } });
  expect(issued.status).toBe(400);
  const path = await issue();
  const { body, cookie } = await preview(path);
  const type = "application/x-www-form-urlencoded";
  for (const [url, content, value, status] of [
    ["/sign-in", "text/plain", body, 400],
    ["/sign-in?x=1", type, body, 400],
    ["/sign-in", type, `${body}&${new URL(path, origin).searchParams.toString()}`, 401],
    ["/sign-in", type, body.padEnd(257, "&"), 400],
    ["/sign-in", type, body.padEnd(256, "&"), 303],
  ] as const) {
    const result = await send(url, {
      method: "POST",
      headers: { origin, cookie, "content-type": content },
      body: value,
    });
    expect(result.status).toBe(status);
  }
});

it("binds each form to this browser and link while keeping both tabs usable", async () => {
  const path = await issue();
  const first = await preview(path);
  const other = await preview(path);
  const second = await preview(await issue(), first.cookie);
  expect(second.cookie === first.cookie).toBe(true);
  expect((await send("/workspaces", { headers: { cookie: first.cookie } })).status).toBe(401);
  const tokenOnly = new URL(path, origin).searchParams.toString();
  for (const bad of [
    { ...first, cookie: "" },
    { ...first, cookie: other.cookie },
    { ...first, cookie: `${first.cookie}; ${first.cookie}` },
    { ...first, body: tokenOnly },
    { ...first, body: `${first.body}&csrf=duplicate` },
    { ...first, body: `${tokenOnly}&csrf=${first.body.slice(-96, -64)}${"0".repeat(64)}` },
    { ...first, body: `${tokenOnly}&csrf=${new URLSearchParams(second.body).get("csrf")}` },
  ]) {
    expect((await submit(bad, { origin })).status).toBe(403);
  }
  const opened = await submit(first, { origin });
  expect(opened.status).toBe(303);
  const session = opened.headers.get("set-cookie")?.split(";")[0];
  if (!session) throw new Error("Expected an authenticated cookie");
  await preview(path, `${session}; ${first.cookie}`);
  expect((await send("/workspaces", { headers: { cookie: session } })).status).toBe(200);
  expect((await submit(second, { origin, cookie: session })).status).toBe(303);
  expect((await send("/workspaces", { headers: { cookie: session } })).status).toBe(401);
});

it("reuses one key after concurrent previews and trims surplus keys", async () => {
  const path = await issue();
  const forms = await Promise.all(Array.from({ length: 6 }, () => preview(path)));
  const cookie = forms.map((form) => form.cookie).join("; ");
  const refreshed = await send(path, { headers: { cookie } });
  const changes = refreshed.headers.getSetCookie();
  expect(changes.length).toBe(3);
  expect(changes[0]?.split(";")[0] === forms[0]?.cookie).toBe(true);
  expect(changes.slice(1).every((value) => value.includes("Max-Age=0"))).toBe(true);
});

it("opens a settled empty inbox and rejects a forged choice", async () => {
  const signed = await submit(await preview(await issue()), { origin });
  if (!env.DIRECTORY) throw new Error("Missing directory");
  await runInDurableObject(env.DIRECTORY.getByName(DIRECTORY_NAME), (instance) => instance.alarm());
  const cookie = signed.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("Expected a session");
  const html = await (await send("/workspaces", { headers: { cookie } })).text();
  expect(html.includes("Nothing to deal with")).toBe(true);
  expect(html.includes("0 unread")).toBe(false);
  expect(html.includes("Older workspaces")).toBe(true);
  expect(html.includes("Couldn’t load mail")).toBe(false);
  const post = (source: string) =>
    send("/workspaces", {
      method: "POST",
      headers: { cookie, origin: source, "content-type": "application/x-www-form-urlencoded" },
      body: "csrf=wrong",
    });
  expect((await post("https://wrong.invalid")).status).toBe(403);
  expect((await post(origin)).status).toBe(403);
});
