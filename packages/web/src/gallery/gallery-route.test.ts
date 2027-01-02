import { describe, expect, it } from "vitest";
import { PAGE_HEADERS } from "../app/page-headers.ts";
import { type WebHost, webApp } from "../app/web-app.ts";
import { galleryApp } from "./gallery-route.tsx";

const HOST: WebHost = {
  assetPaths: { stylesheet: "/gallery.css", turbo: "/turbo.js" },
  notFound: () => new Response("missing", { status: 404 }),
};

describe("the development gallery", () => {
  it.each(["light", "dark"])("shows every state in a %s document under the page policy", async (theme) => {
    const path = `/gallery/${theme}`;
    const response = await galleryApp(HOST).request(path);
    expect(response.status).toBe(200);
    for (const [name, value] of Object.entries(PAGE_HEADERS)) expect(response.headers.get(name)).toBe(value);
    const html = await response.text();
    expect(html).toContain(`<html lang="en" data-theme="${theme}">`);
    expect(html).toContain('content="width=device-width, initial-scale=1"');
    expect(html).toContain('href="/gallery.css"');
    expect(html).toContain('src="/turbo.js"');
    expect(html).toContain(`href="${path}" aria-current="page"`);
    expect(html).toContain("<h1>Component gallery</h1>");
    expect(html).toContain("<h2>Message body</h2>");
    expect(html).toContain("<p>The review is complete.</p>");
    expect(html).toContain("<code>pnpm check</code>");
    expect(html).toContain('class="body">First line\nSecond\tcolumn');
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;\\u202e");
    expect(html).not.toContain("<script>alert");
    for (const scheme of ["http", "https"]) expect(html).toContain(`href="${scheme}://example.invalid/`);
    expect(html).toContain("an address that may hold a credential, not shown");
    expect(html).not.toContain("hidden@");
    expect(html).toContain("(notes.txt)");
    expect(html).not.toContain('href="notes.txt"');
    expect(html).toContain('class="own-message"');
    expect((await webApp(HOST).request(path)).status).toBe(404);
  });

  it.each(["continue", "expired", "partial", "confirmed"])(
    "keeps %s local to the gallery and read-only",
    async (name) => {
      const path = `/gallery/sample/${name}`;
      const response = await galleryApp(HOST).request(path);
      expect(response.status).toBe(name === "expired" ? 401 : 200);
      expect(response.headers.has("set-cookie")).toBe(false);
      const html = await response.text();
      expect(html).not.toMatch(/value="[^"]+"/);
      if (name === "continue") expect(html).toContain('name="token" value=""');
      expect((await webApp(HOST).request(path)).status).toBe(404);
      expect((await galleryApp(HOST).request(path, { method: "POST" })).status).toBe(404);
    },
  );

  it("reserves Find for the frame preview until tree search works", async () => {
    const path = "/gallery/frame";
    const response = await galleryApp(HOST).request(path);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('id="sidebar"');
    expect(html).toContain('aria-label="Find (preview)" disabled');
    expect((await webApp(HOST).request(path)).status).toBe(404);
    expect(await (await galleryApp(HOST).request("/gallery/inbox/selected")).text()).not.toContain("Find (preview)");
  });

  it("serves fixed examples read-only", async () => {
    const app = galleryApp(HOST);
    expect((await app.request("/gallery/unknown")).status).toBe(404);
    expect((await app.request("/gallery/light", { method: "POST" })).status).toBe(404);
  });
});
