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

function submit(path: string, headers: Record<string, string>) {
  return send("/sign-in", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URL(path, origin).searchParams.toString(),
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
  for (let i = 0; i < 2; i++) {
    const landing = await send(path);
    expect(landing.status).toBe(200);
    expect(landing.headers.get("set-cookie")).toBeNull();
    expect(landing.headers.get("referrer-policy")).toBe("strict-origin");
    expect(landing.headers.get("cache-control")).toContain("no-store");
    const html = await landing.text();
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
    expect((await submit(path, wrong ? { origin: wrong } : {})).status).toBe(403);
  }
  const accepted = await submit(path, { origin });
  expect(accepted.status).toBe(303);
  expect(accepted.headers.get("location")).toBe("/workspaces");
  expect(accepted.headers.get("clear-site-data")).toBe('"storage"');
  const cookie = accepted.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("Expected a session");
  const replay = await submit(path, { origin, cookie });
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

it("leaves an expired link unusable", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const path = await issue();
  vi.setSystemTime(Date.now() + 300001);
  const result = await submit(path, { origin });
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
  await send(path);
  await submit(path, { origin });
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
      headers: { origin, "content-type": "application/x-www-form-urlencoded" },
      body: `token=${token}`,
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
  const body = new URL(path, origin).searchParams.toString();
  const type = "application/x-www-form-urlencoded";
  for (const [url, content, value, status] of [
    ["/sign-in", "text/plain", body, 400],
    ["/sign-in?x=1", type, body, 400],
    ["/sign-in", type, `${body}&${body}`, 401],
    ["/sign-in", type, body.padEnd(257, "&"), 400],
    ["/sign-in", type, body.padEnd(256, "&"), 303],
  ] as const) {
    const result = await send(url, { method: "POST", headers: { origin, "content-type": content }, body: value });
    expect(result.status).toBe(status);
  }
});
