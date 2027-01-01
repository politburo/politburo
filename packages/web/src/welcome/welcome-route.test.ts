import { describe, expect, it } from "vitest";
import { CONTENT_SECURITY_POLICY } from "../app/page-headers.ts";
import { type WebHost, webApp } from "../app/web-app.ts";

const HOST: WebHost = {
  assetPaths: { stylesheet: "/assets/stylesheet-test.css", turbo: "/assets/turbo-test.js" },
  notFound: () => new Response("the host's own", { status: 404 }),
};

describe("the page anyone may see", () => {
  it("is served whole, as HTML, to a request with no credentials", async () => {
    const response = await webApp(HOST).request("/");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^text\/html/);
    const page = await response.text();
    expect(page.startsWith('<!doctype html><html lang="en">')).toBe(true);
    expect(page).toContain("<h1>One team of coding agents, <span>across labs and accounts</span></h1>");
    expect(page).toContain("<code>politburo web</code>");
    expect(page).toContain('href="https://github.com/politburo/politburo"');
  });

  it("names the stylesheet and Turbo where the host serves them", async () => {
    const page = await (await webApp(HOST).request("/")).text();
    expect(page).toContain('<link rel="stylesheet" href="/assets/stylesheet-test.css"/>');
    expect(page).toContain('<script type="module" src="/assets/turbo-test.js"></script>');
  });

  it("carries the headers of Browser boundaries", async () => {
    const response = await webApp(HOST).request("/");
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-security-policy": CONTENT_SECURITY_POLICY,
      "cache-control": "private, no-store",
      "referrer-policy": "strict-origin",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
    });
  });

  it("has a policy that denies all but the deployment's own", () => {
    expect(CONTENT_SECURITY_POLICY.split("; ")).toEqual([
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self'",
      "font-src 'self'",
      "img-src 'self'",
      "connect-src 'self'",
      "form-action 'self'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
      "object-src 'none'",
    ]);
  });

  it("leaves a path it has no route for to the host", async () => {
    const response = await webApp(HOST).request("/no-such-page");
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("the host's own");
  });

  it("adds the page headers to an immutable host response without losing its redirect", async () => {
    const location = "https://example.invalid/";
    const app = webApp({ ...HOST, notFound: () => Response.redirect(location, 307) });
    const response = await app.request("/no-such-page");
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(location);
    expect(response.headers.get("content-security-policy")).toBe(CONTENT_SECURITY_POLICY);
  });

  it("answers no write to the page", async () => {
    const response = await webApp(HOST).request("/", { method: "POST" });
    expect(response.status).toBe(404);
  });
});
