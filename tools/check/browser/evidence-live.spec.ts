import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type WebSocketRoute } from "@playwright/test";
import { checkEvidence, encodeJourney, encodeReplyStill } from "../evidence.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });
test("a visible inbox receives a new row, loses its connection and retries", async ({
  browser,
  baseURL,
  request,
}, info) => {
  test.setTimeout(180000);
  if (!baseURL) throw new Error("Missing gallery");
  async function sample(state: string) {
    const response = await request.get(`/gallery/inbox/${state}`, { maxRedirects: 0 });
    const html = await response.text();
    if (
      !response.ok() ||
      !html.includes("Signed in as viewer") ||
      /https?:|\/sign-in|pb1\.|browser-test|(?:csrf|command)" value="[^"]|authorization:|set-cookie:/i.test(html)
    )
      throw new Error("Unexpected live sample");
    return html;
  }
  const empty = await sample("empty");
  const filled = await sample("filtered");
  const staging = info.outputPath("staging");
  mkdirSync(staging, { recursive: true });
  const files: string[] = [];
  const phone = { width: 390, height: 844 };
  for (const viewport of [phone, { width: 320, height: 640 }, { width: 1366, height: 768 }])
    for (const colorScheme of ["light", "dark"] as const) {
      const record = viewport === phone;
      const context = await browser.newContext({
        baseURL,
        viewport,
        colorScheme,
        serviceWorkers: "block",
        ...(record ? { recordVideo: { dir: info.outputPath("raw"), size: phone } } : {}),
      });
      const page = await context.newPage();
      const video = page.video();
      let socket: WebSocketRoute | undefined;
      let live = false;
      let prior = false;
      let arrived = false;
      let failure = false;
      let revoked = false;
      await page.routeWebSocket("**/*", (ws) => {
        socket = ws;
      });
      await page.route("**/*", async (route) => {
        const req = route.request(),
          url = new URL(req.url());
        if (url.origin !== baseURL) return route.abort();
        if (url.pathname === "/gallery.css" && viewport.width === 320) {
          const response = await route.fetch();
          return route.fulfill({
            response,
            body: `${await response.text()}\n:root{--text-size:32px;--text-small:26px;--heading-1:34px;--heading-2:32px}`,
          });
        }
        if (url.pathname.startsWith("/assets/") || url.pathname === "/gallery.css") return route.continue();
        if (url.pathname !== "/workspaces") return route.abort();
        const action = url.searchParams.get("live");
        if (action === "open")
          return route.fulfill({
            json: {
              coverage: "known",
              continuity: "gallery",
              form: { page: "example", revision: 0, csrf: "" },
              refresh: "/workspaces?live=refresh",
              sockets: [{ workspace: "shop", address: "/example" }],
            },
          });
        if (action === "refresh") {
          if (failure) return route.fulfill({ status: 409 });
          const parent = Number(new URLSearchParams(req.postData() ?? "").get("revision"));
          return route.fulfill({
            json: {
              parent,
              parentProof: "",
              workspace: "shop",
              form: { page: "example", revision: parent + 1, csrf: "" },
              rows: arrived && !revoked ? [{ workspace: "shop", delivery: "one" }] : [],
              unread: arrived && !revoked ? 1 : 0,
              empty: !arrived || revoked,
              warning: false,
              refresh: false,
              removed: revoked,
              fragment: arrived && !revoked ? filled : empty,
            },
          });
        }
        return route.fulfill({
          contentType: "text/html",
          body: live
            ? empty.replace('data-controller="inbox"', 'data-controller="inbox" data-reader="gallery"')
            : prior
              ? filled
              : empty,
        });
      });
      async function still(name: string) {
        await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        if (viewport !== phone) return;
        if (record) await page.waitForTimeout(1650);
        const file = `live-${name}-${colorScheme}.png`;
        encodeReplyStill(await page.screenshot(), join(staging, file));
        files.push(file);
      }
      try {
        await page.goto("/workspaces");
        if (viewport.width === 320)
          expect(
            await page.locator(".coverage").evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize)),
          ).toBeGreaterThanOrEqual(25);
        await still("before");
        live = true;
        await page.reload();
        const status = page.locator("#status");
        await expect(status).toContainText("Current at");
        await still("empty");
        arrived = true;
        socket?.send("changed");
        await expect(page.locator(".mail-row")).toHaveCount(1);
        await still("arrival");
        failure = true;
        socket?.send("changed");
        await expect(status).toContainText("Not live");
        const retry = page.locator("[data-live-retry]");
        await retry.focus();
        await still("stale");
        failure = false;
        await page.keyboard.press("Enter");
        await expect(status).toContainText("Current at");
        await still("reconnected");
        revoked = true;
        socket?.send("changed");
        await expect(page.locator(".mail-row")).toHaveCount(0);
        await still("removed");
        live = false;
        prior = true;
        await page.reload();
        await still("prior-row");
      } finally {
        await context.close();
      }
      if (record) {
        if (!video) throw new Error("Missing recording");
        const name = colorScheme === "light" ? "live" : "live-dark";
        await video.saveAs(info.outputPath(`${name}.webm`));
        encodeJourney(info.outputPath(`${name}.webm`), staging, name);
      }
    }
  checkEvidence(staging, [...files, "live.webm", "live.gif", "live-dark.webm", "live-dark.gif"]);
  renameSync(staging, info.outputPath("shown"));
});
