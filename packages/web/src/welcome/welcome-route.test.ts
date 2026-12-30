import { describe, expect, it } from "vitest";
import { webApp } from "../app/web-app.ts";

describe("the page anyone may see", () => {
  it("is served whole, as HTML, to a request with no credentials", async () => {
    const response = await webApp().request("/");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^text\/html/);
    const page = await response.text();
    expect(page.startsWith('<!doctype html><html lang="en">')).toBe(true);
    expect(page).toContain("<h1>Politburo</h1>");
    expect(page).toContain("<code>politburo web</code>");
    expect(page).toContain('href="https://github.com/politburo/politburo"');
  });
});
