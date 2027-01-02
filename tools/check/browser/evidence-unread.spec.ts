import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type WebSocketRoute } from "@playwright/test";
import { checkEvidence, encodeJourney, encodeReplyStill } from "../evidence.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });
test("unread badge and subtotal with and without live updates", async ({ browser, baseURL, request }, info) => {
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
      throw new Error("Unexpected count sample");
    return html;
  }
  const large = await sample("count-large");
  const partial = await sample("count-partial");
  const staging = info.outputPath("staging");
  mkdirSync(staging, { recursive: true });
  const files: string[] = [];
  for (const width of [390, 900, 1366, 320])
    for (const colorScheme of ["light", "dark"] as const) {
      const viewport = { width, height: width === 390 ? 844 : width === 320 ? 640 : 768 };
      const context = await browser.newContext({
        baseURL,
        viewport,
        colorScheme,
        javaScriptEnabled: false,
        serviceWorkers: "block",
      });
      const page = await context.newPage();
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== baseURL) return route.abort();
        if (url.pathname === "/gallery.css" && width === 320) {
          const response = await route.fetch();
          return route.fulfill({
            response,
            body: `${await response.text()}\n:root{--text-size:32px;--text-small:26px;--heading-1:34px;--heading-2:32px}`,
          });
        }
        if (url.pathname === "/gallery.css" || url.pathname.startsWith("/assets/")) return route.continue();
        if (url.pathname === "/known" || url.pathname === "/subtotal")
          return route.fulfill({ contentType: "text/html", body: url.pathname === "/known" ? large : partial });
        return route.abort();
      });
      async function still(state: string) {
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        if (width === 320) return;
        const file = `${state}-${width}-${colorScheme}.png`;
        encodeReplyStill(await page.screenshot(), join(staging, file));
        files.push(file);
      }
      try {
        for (const state of ["known", "subtotal"]) {
          await page.goto(`/${state}`);
          const suffix = state === "subtotal" ? ", and studio was not reached" : "";
          const status = page.locator(width <= 760 ? ".mail-phone-count" : ".frame-inbox");
          await expect(status.locator(width <= 760 ? "[data-phone-badge]" : ".frame-count")).toHaveText("99+");
          if (width <= 760)
            await expect.poll(() => status.ariaSnapshot()).toBe(`- status: 100 or more unread${suffix}`);
          else await expect(status).toHaveAccessibleName(`Inbox 100 or more unread${suffix}`);
          expect(await status.ariaSnapshot()).not.toContain("99+");
          if (width === 320)
            expect(await status.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(25);
          await still(state);
          if (!(await page.locator(".frame-count").isVisible())) {
            await page.getByRole("link", { name: "Menu", exact: true }).click();
            await expect(page.locator(".frame-count")).toBeVisible();
            await still(`${state}-menu`);
          }
          await expect(page.locator(".frame-count")).toHaveText("99+");
          await expect(page.locator(".frame-inbox")).toHaveAccessibleName(`Inbox 100 or more unread${suffix}`);
          await page.locator(".frame-inbox").focus();
          await expect(page.locator(".frame-inbox")).toBeFocused();
        }
      } finally {
        await context.close();
      }
    }
  const viewport = { width: 390, height: 844 };
  const live = await browser.newContext({
    viewport,
    baseURL,
    colorScheme: "light",
    serviceWorkers: "block",
    recordVideo: { dir: info.outputPath("raw"), size: viewport },
  });
  const tab = await live.newPage();
  const video = tab.video();
  let socket: WebSocketRoute | undefined;
  let unread = 99;
  let warning = false;
  const row = await sample("live-row");
  await tab.routeWebSocket("**/*", (ws) => {
    socket = ws;
  });
  await tab.route("**/*", (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== baseURL) return route.abort();
    if (url.pathname.startsWith("/assets/") || url.pathname === "/gallery.css") return route.continue();
    if (url.pathname !== "/workspaces") return route.abort();
    const action = url.searchParams.get("live");
    if (action === "open")
      return route.fulfill({
        json: {
          reportsCapacity: true,
          coverage: "known",
          continuity: "gallery",
          form: { page: "example", revision: 0, csrf: "" },
          refresh: "/workspaces?live=refresh",
          sockets: [{ workspace: "shop", address: "/example" }],
        },
      });
    if (action === "refresh") {
      const parent = Number(new URLSearchParams(req.postData() ?? "").get("revision"));
      return route.fulfill({
        json: {
          parent,
          parentProof: "",
          workspace: "shop",
          form: { page: "example", revision: parent + 1, csrf: "" },
          rows: [{ workspace: "shop", delivery: "one" }],
          unread,
          empty: false,
          warning,
          refresh: false,
          removed: false,
          fragment: row,
        },
      });
    }
    return route.fulfill({
      contentType: "text/html",
      body: row.replace('data-controller="inbox"', 'data-controller="inbox" data-reader="gallery"'),
    });
  });
  try {
    await tab.goto("/workspaces");
    await expect(tab.locator("#status")).toHaveText("Live");
    const status = tab.locator(".mail-phone-count");
    for (const [value, partial] of [
      [99, false],
      [100, false],
      [100, true],
      [1, true],
      [98, false],
    ] as const) {
      unread = value;
      warning = partial;
      socket?.send("changed");
      const suffix = partial ? ", and some workspaces haven’t answered" : "";
      const label = `${value === 100 ? "100 or more" : String(value)} unread${suffix}`;
      await expect(status.locator("[data-phone-badge]")).toHaveText(
        value === 100 ? "99+" : String(value) + (partial ? "+" : ""),
      );
      // A capped count stays at 99+ while the spoken gap changes.
      await expect.poll(() => status.ariaSnapshot()).toBe(`- status: ${label}`);
      await tab.waitForTimeout(1400);
      await tab.getByRole("link", { name: "Menu", exact: true }).click();
      await expect(tab.locator(".frame-inbox")).toHaveAccessibleName(`Inbox ${label}`);
      await tab.waitForTimeout(1300);
      await tab.getByRole("link", { name: "Close menu", exact: true }).click();
    }
  } finally {
    await live.close();
  }
  if (!video) throw new Error("Missing count journey");
  await video.saveAs(info.outputPath("unread.webm"));
  encodeJourney(info.outputPath("unread.webm"), staging, "frame");
  files.push("frame.gif", "frame.webm");
  checkEvidence(staging, files);
  renameSync(staging, info.outputPath("shown"));
});
