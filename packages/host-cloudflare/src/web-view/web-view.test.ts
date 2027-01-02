import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { BUNDLED_ASSETS } from "./bundled-assets.ts";
import { serveWebView } from "./web-view.ts";

// The web view as a browser meets it, through the Worker's default export:
// its page, the assets that page names, and the API's own answers beside it.

const ORIGIN = "https://politburo.invalid";

function fetchFromWorker(path: string, init: RequestInit = {}): Promise<Response> {
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, init));
}

describe("the web view the Worker serves", () => {
  it("serves the page anyone may see at the root, with the headers of Browser boundaries", async () => {
    const response = await fetchFromWorker("/");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^text\/html/);
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const page = await response.text();
    expect(page).toContain(`<link rel="stylesheet" href="${BUNDLED_ASSETS.stylesheet.path}"/>`);
    expect(page).toContain(`<script type="module" src="${BUNDLED_ASSETS.turbo.path}"></script>`);
  });

  it("serves each bundled asset at its path, with its media type, to be kept for good", async () => {
    for (const asset of Object.values(BUNDLED_ASSETS)) {
      const response = await fetchFromWorker(asset.path);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(asset.type);
      expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await response.text()).toBe(asset.body);
    }
  });

  it("keeps assets carrying the owner's version out of shared caches", async () => {
    if (env.OWNER_TOKEN === undefined) throw new Error("The test configuration sets OWNER_TOKEN");
    for (const method of ["GET", "HEAD"]) {
      const response = await fetchFromWorker(BUNDLED_ASSETS.stylesheet.path, {
        method,
        headers: { authorization: `Owner ${env.OWNER_TOKEN}` },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("politburo-host-version")).toBe(env.HOST_VERSION);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      await response.arrayBuffer();
    }
  });

  it("serves each asset under its name, digest and extension", () => {
    expect(Object.values(BUNDLED_ASSETS).map((asset) => asset.path)).toEqual([
      expect.stringMatching(/^\/assets\/passkeys-[0-9a-f]{16}\.js$/),
      expect.stringMatching(/^\/assets\/stylesheet-[0-9a-f]{16}\.css$/),
      expect.stringMatching(/^\/assets\/turbo-[0-9a-f]{16}\.js$/),
      expect.stringMatching(/^\/assets\/tree-[0-9a-f]{16}\.js$/),
      expect.stringMatching(/^\/assets\/inbox-[0-9a-f]{16}\.js$/),
      expect.stringMatching(/^\/assets\/stimulus-[0-9a-f]{16}\.js$/),
    ]);
  });

  it("constructs no body for HEAD before the runtime strips it", async () => {
    const request = new Request(new URL(BUNDLED_ASSETS.turbo.path, ORIGIN), { method: "HEAD" });
    const response = await serveWebView(request);
    expect(response.status).toBe(200);
    expect(response.body).toBeNull();
  });

  it("answers HEAD of an asset with its headers and no body", async () => {
    const response = await fetchFromWorker(BUNDLED_ASSETS.turbo.path, { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(BUNDLED_ASSETS.turbo.type);
    expect(await response.text()).toBe("");
  });

  it("answers a write to an asset's path, and a path it has no route for, as the API answers an unknown route", async () => {
    for (const [path, method] of [
      [BUNDLED_ASSETS.turbo.path, "POST"],
      ["/assets/turbo.js", "GET"],
      ["/no-such-page", "GET"],
      ["/gallery/light", "GET"],
      ["/gallery/dark", "GET"],
      ["/gallery.css", "GET"],
      ["/", "POST"],
    ] as const) {
      const response = await fetchFromWorker(path, { method });
      expect({ path, method, status: response.status, body: await response.json() }).toEqual({
        path,
        method,
        status: 404,
        body: { error: { code: "route_unknown" } },
      });
    }
  });

  it("leaves the API's paths to the API, which answers them as before", async () => {
    const response = await fetchFromWorker("/w/web-view-alpha/v1/list_positions", { method: "POST", body: "{}" });
    expect(response.status).toBe(404);
    expect(response.headers.get("content-security-policy")).toBeNull();
    expect(await response.json()).toEqual({ error: { code: "route_unknown" } });
  });
});
