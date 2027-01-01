import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { BUNDLED_ASSETS } from "../web-view/bundled-assets.ts";
import { worker } from "./worker.ts";

const api = "https://api.example.org";
const web = "https://app.example.org";
const split = { ...env, WEB_ORIGIN: web };
const issue = { method: "POST", headers: { authorization: `Owner ${env.OWNER_TOKEN}` } };

it("keeps link issuance and both API prefixes off the web address", async () => {
  for (const path of ["/sign-in/link", "/w/test/v1/apply_topology", "/d/v1/add_person"]) {
    const refused = await worker.fetch(new Request(web + path, issue), split);
    expect(refused.status).toBe(404);
    expect(refused.headers.has("set-cookie")).toBe(false);
    for (const bindings of [env, split]) {
      const answer = await worker.fetch(new Request(api + path, issue), bindings);
      expect(answer.status).toBe(path === "/sign-in/link" ? 200 : 415);
      expect(answer.headers.has("set-cookie")).toBe(false);
    }
  }
}, 30000);

it("sends only page reads to the configured origin and never forwards a form", async () => {
  for (const path of ["/", "/workspaces", "/sign-in?token=a%2Fb&x=1&x=2", "//other.example.org/path"]) {
    for (const method of ["GET", "HEAD", "POST", "PUT"]) {
      const answer = await worker.fetch(
        new Request(api + path, { method, headers: { host: "other.example.org" } }),
        split,
      );
      expect(answer.headers.has("set-cookie")).toBe(false);
      if (method === "GET" || method === "HEAD") {
        expect(answer.status).toBe(302);
        expect(answer.headers.get("location")).toBe(web + path);
        expect(answer.headers.get("cache-control")).toBe("private, no-store");
        expect(answer.headers.get("referrer-policy")).toBe("no-referrer");
      } else {
        expect(answer.status).toBe(404);
        expect(answer.headers.has("location")).toBe(false);
      }
    }
  }
});

it("serves pages and assets and sets host-only cookies at the web address", async () => {
  const path = `/sign-in?token=${"a".repeat(32)}`;
  for (const bindings of [env, split]) {
    for (const page of ["/", "/workspaces", BUNDLED_ASSETS.stylesheet.path, path]) {
      const answer = await worker.fetch(new Request(web + page), bindings);
      expect(answer.status).toBe(page === "/workspaces" ? 401 : 200);
      expect(answer.headers.has("set-cookie")).toBe(page === path);
      expect(answer.headers.get("set-cookie") ?? "").not.toMatch(/domain=/i);
    }
  }
  expect((await worker.fetch(new Request(api + BUNDLED_ASSETS.stylesheet.path), split)).status).toBe(404);
  const form = new Request(`${web}/sign-in`, { method: "POST", headers: { origin: api } });
  expect((await worker.fetch(form, split)).status).toBe(403);
});

it("reports malformed settings on the first request without logging their value", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const value of [
      "",
      "http://app.example.org",
      "https://user@app.example.org",
      `${web}/path`,
      `${web}?`,
      `${web}#`,
      "bad-setting",
    ]) {
      expect((await worker.fetch(new Request(`${api}/`), { ...env, WEB_ORIGIN: value })).status).toBe(500);
    }
    expect(JSON.stringify(log.mock.calls)).toContain("WEB_ORIGIN");
    expect(JSON.stringify(log.mock.calls)).not.toContain("bad-setting");
  } finally {
    log.mockRestore();
  }
});
