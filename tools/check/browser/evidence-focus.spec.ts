import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { checkEvidence, encodeJourney, encodeReplyStill } from "../evidence.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });
test("keyboard focus survives a delayed inbox frame on a fixed example", async ({
  browser,
  baseURL,
  request,
}, info) => {
  test.setTimeout(90000);
  if (!baseURL) throw new Error("Missing gallery");
  const pages = new Map<string, string>();
  for (const state of ["write", "sent"]) {
    const response = await request.get(`/gallery/reply/${state}`, { maxRedirects: 0 });
    const html = await response.text();
    if (
      response.status() !== 200 ||
      response.headers()["set-cookie"] ||
      /https?:|\/sign-in|pb1\.|browser-test|(?:csrf|command|id)" value="[^"]|authorization:|set-cookie:/i.test(html) ||
      !html.includes("Signed in as viewer")
    )
      throw new Error("Unexpected reply fixture");
    pages.set(state, html);
  }
  const staging = info.outputPath("staging");
  mkdirSync(staging);
  const files: string[] = [];
  const css = await (await request.get("/gallery.css")).text();
  for (const viewport of [
    { width: 390, height: 844 },
    { width: 320, height: 640 },
    { width: 1366, height: 768 },
  ]) {
    for (const colorScheme of ["light", "dark"] as const) {
      const narrow = viewport.width === 320;
      const record = colorScheme === "light" && viewport.width === 390;
      const context = await browser.newContext({
        baseURL,
        viewport,
        colorScheme,
        forcedColors: narrow ? "active" : "none",
        serviceWorkers: "block",
        ...(record ? { recordVideo: { dir: info.outputPath("raw"), size: viewport } } : {}),
      });
      const page = await context.newPage();
      const video = page.video();
      let posts = 0;
      try {
        await context.route("**/*", (route) => {
          const url = new URL(route.request().url());
          if (url.origin !== baseURL) return route.abort();
          if (url.pathname === "/gallery.css")
            return route.fulfill({
              contentType: "text/css",
              body: narrow ? `${css}\n:root{--text-size:32px;--text-small:26px}` : css,
            });
          if (url.pathname.startsWith("/assets/") && url.pathname.endsWith(".js")) return route.continue();
          if (url.pathname === "/gallery/reply/write")
            return route.fulfill({ contentType: "text/html", body: pages.get("write") ?? "" });
          if (url.pathname === "/workspaces" && route.request().method() === "POST") {
            posts++;
            return route.fulfill({ contentType: "text/html", body: pages.get("sent") ?? "" });
          }
          return route.abort();
        });
        const capture = async (name: string) => {
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
          if (viewport.width !== 390 && name !== "frame") return;
          const file = `focus-${name}-${viewport.width}-${colorScheme}.png`;
          encodeReplyStill(await page.screenshot(), join(staging, file));
          files.push(file);
          if (record) await page.waitForTimeout(2100);
        };
        await page.clock.install({ time: new Date("2026-12-01T12:00:00Z") });
        await page.clock.pauseAt(new Date("2026-12-01T12:01:00Z"));
        await page.goto("/gallery/reply/write");
        const text = page.locator(".composer textarea");
        await expect(text).toHaveAttribute("rows", "1");
        await text.fill("Please print the cover on matte paper.");
        await page.getByRole("radio", { name: "Ask for work" }).press("Space");
        await page.getByText("Add a reference").press("Enter");
        await page.keyboard.press("Tab");
        const reference = page.getByRole("textbox", { name: "Reference (optional)" });
        await expect(reference).toBeFocused();
        await page.keyboard.type("urn:print:17");
        await capture("reference");
        await page.keyboard.press("Tab");
        await page.keyboard.press("Tab");
        const send = page.getByRole("button", { name: "Send reply", exact: true });
        await expect(send).toBeFocused();
        await capture("chosen");
        await page.clock.runFor(32);
        await capture("frame");
        const focused = await send.evaluate((el) => document.activeElement === el);
        expect.soft(focused).toBe(true);
        await page.keyboard.press("Enter");
        // On the old page focus was lost and Enter left the draft visible.
        // Otherwise wait for navigation before counting intercepted requests.
        if (focused) await expect(page.locator(".composer")).toHaveAttribute("data-state", "sent");
        await page.clock.runFor(32);
        await capture("enter");
        expect.soft(posts).toBe(1);
      } finally {
        await context.close();
      }
      if (record) {
        if (!video) throw new Error("Missing recording");
        const source = info.outputPath("source.webm");
        await video.saveAs(source);
        encodeJourney(source, staging, "reply");
      }
    }
  }
  checkEvidence(staging, [...files, "reply.webm", "reply.gif"]);
  renameSync(staging, info.outputPath("shown"));
});
