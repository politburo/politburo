import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { checkEvidence, encodeJourney, encodeReplyStill } from "../evidence.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });
test("reply corrections survive a delayed script and a pending attempt", async ({
  browser,
  baseURL,
  request,
}, info) => {
  test.setTimeout(120000);
  if (!baseURL) throw new Error("Missing gallery");
  const pages = new Map<string, string>();
  for (const state of ["reference", "sent"]) {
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
      let release = () => {};
      let scripts: Promise<void>;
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
          if (url.pathname.startsWith("/assets/") && url.pathname.endsWith(".js"))
            return scripts.then(() => route.continue());
          if (url.pathname === "/gallery/reply/reference")
            return route.fulfill({ contentType: "text/html", body: pages.get("reference") ?? "" });
          if (url.pathname === "/workspaces" && route.request().method() === "POST") {
            posts++;
            const sent = pages
              .get("sent")
              ?.replace('data-draft="sent"', 'data-draft="reference"')
              .replace('data-previous=""', 'data-previous="pending"');
            return route.fulfill({ contentType: "text/html", body: sent ?? "" });
          }
          return route.abort();
        });
        const capture = async (name: string) => {
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
          if (viewport.width !== 390 && name !== "restored") return;
          const file = `startup-${name}-${viewport.width}-${colorScheme}.png`;
          encodeReplyStill(await page.screenshot(), join(staging, file));
          files.push(file);
          if (record) await page.waitForTimeout(2100);
        };
        const form = page.locator(".composer");
        const body = form.locator("textarea");
        const reference = form.locator('[name="reference"]');
        for (const id of ["", "pending", "full"]) {
          scripts = new Promise<void>((resolve) => {
            release = resolve;
          });
          await page.goto("/gallery/reply/reference", { waitUntil: "commit" });
          await expect(body).toHaveAttribute("rows", "3");
          await form.evaluate((el, id) => {
            el.dataset.previous = "same";
            sessionStorage.setItem(
              "politburo.reply.reference",
              JSON.stringify({
                id,
                body: id ? "Please print the cover on matte paper." : "Use matte paper.",
                reference: id ? "urn:print:17" : "urn:old",
                kind: id ? "direct" : "inform",
              }),
            );
          }, id);
          if (id) await body.fill("Use the corrected cover.");
          await reference.focus();
          await reference.press("Control+a");
          await page.keyboard.type("urn:corrected");
          await expect(reference).toHaveValue("urn:corrected");
          if (id === "full") {
            await form.locator('[value="inform"]').check();
            await page.evaluate(() => {
              Storage.prototype.setItem = () => {
                throw new DOMException("Full", "QuotaExceededError");
              };
            });
          } else await capture(id ? "new" : "typed");
          release();
          await expect(body).toHaveAttribute("rows", "1");
          if (!id) {
            await expect(reference).toBeFocused();
            await expect(reference).toHaveValue("urn:corrected");
            await expect(body).toHaveValue("Use matte paper.");
            await capture("restored");
          } else {
            const check = page.getByRole("button", { name: "Check result" });
            await expect(check).toBeFocused();
            if (id === "full") {
              await expect(form.locator(".reply-warning")).toContainText("Use the corrected cover.");
              await expect(form.locator(".reply-warning")).toContainText("urn:corrected");
              await capture("full");
              let entered = () => {},
                finish = () => {};
              const held = new Promise<void>((resolve) => {
                entered = resolve;
              });
              const stopped = new Promise<void>((resolve) => {
                finish = resolve;
              });
              await page.route("**/workspaces?reply=1&segment=open", async (route) => {
                entered();
                await stopped;
                await route.abort();
              });
              const client = await context.newCDPSession(page);
              try {
                await check.press("Enter", { noWaitAfter: true });
                await held;
                await client.send("Page.stopLoading");
                await expect(form.locator(".reply-warning")).toContainText("reopen this conversation");
                await capture("stopped");
              } finally {
                finish();
              }
              continue;
            }
            await capture("pending");
            await check.press("Enter");
            await expect(form).toHaveAttribute("data-state", "sent");
            await expect(body).toHaveValue("Use the corrected cover.");
            await expect(reference).toHaveValue("urn:corrected");
            await capture("settled");
          }
        }
        expect(posts).toBe(1);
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
