import { lstatSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type WebSocketRoute } from "@playwright/test";
import { checkEvidence, encodeJourney, encodeReplyStill } from "../evidence.ts";
import { fillWorkspace } from "./full-socket.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });
test("a visible inbox receives a new row, loses its connection and retries", async ({
  browser,
  baseURL,
  request,
}, info) => {
  test.setTimeout(360000);
  if (!baseURL) throw new Error("Missing gallery");
  async function sample(state: string) {
    const response = await request.get(`/gallery/${state}`, { maxRedirects: 0 });
    const html = await response.text();
    if (
      !response.ok() ||
      !html.includes("Signed in as viewer") ||
      /https?:|\/sign-in|pb1\.|browser-test|(?:csrf|command)" value="[^"]|authorization:|set-cookie:/i.test(html)
    )
      throw new Error("Unexpected live sample");
    return html;
  }
  const empty = await sample("inbox/live-empty");
  const filled = await sample("inbox/live-row");
  const many = await sample("inbox/many");
  const thread = await sample("reply/live-thread");
  const additional = await sample("reply/live-arrival");
  const staging = info.outputPath("staging");
  mkdirSync(staging, { recursive: true });
  const files: string[] = [];
  const phone = { width: 390, height: 844 };
  for (const viewport of [phone, { width: 320, height: 640 }, { width: 1366, height: 768 }])
    for (const colorScheme of ["light", "dark"] as const) {
      // Keep every still and one full journey within the evidence budget.
      const record = viewport === phone && colorScheme === "light";
      const context = await browser.newContext({
        baseURL,
        viewport,
        colorScheme,
        // Check both zones at double text size without changing the recorded examples.
        ...(viewport.width !== 320 ? {} : { timezoneId: colorScheme === "dark" ? "UTC" : "America/Los_Angeles" }),
        serviceWorkers: "block",
        ...(record ? { recordVideo: { dir: info.outputPath("raw"), size: viewport } } : {}),
      });
      const page = await context.newPage();
      const video = page.video();
      const both = await page.evaluate(
        ([conversation, list]) => {
          const parse = (html: string) => new DOMParser().parseFromString(html, "text/html");
          const doc = parse(conversation);
          const queue = parse(list).querySelector(".mail-list");
          if (!queue) throw new Error("Missing list");
          doc.querySelector(".mail-list")?.replaceWith(queue);
          return doc.documentElement.outerHTML;
        },
        [additional, many] as const,
      );
      let socket: WebSocketRoute | undefined;
      let live = false;
      let prior = false;
      let incomplete = false;
      let oversized = false;
      let conversation = false;
      let arrival = false;
      let scrolled = false;
      let arrived = false;
      let reopening: Promise<void> | undefined;
      let failure = false;
      let revoked = false;
      let held: Promise<void> | undefined;
      let missing = false;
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
        if (action === "open") await reopening;
        if (action === "open" && oversized) return route.fulfill({ status: 409 });
        if (action === "open")
          return route.fulfill({
            json: {
              reportsCapacity: true,
              coverage: incomplete ? "subtotal" : "known",
              continuity: "gallery",
              form: { page: "example", revision: 0, csrf: "" },
              refresh: "/workspaces?live=refresh",
              sockets: missing ? [] : [{ workspace: "shop", address: "/example" }],
            },
          });
        if (action === "refresh") {
          await held;
          if (failure) return route.fulfill({ status: 409 });
          const parent = Number(new URLSearchParams(req.postData() ?? "").get("revision"));
          return route.fulfill({
            json: {
              parent,
              parentProof: "",
              workspace: "shop",
              form: { page: "example", revision: parent + 1, csrf: "" },
              rows: scrolled
                ? Array.from({ length: 40 }, (_, i) => ({ workspace: "shop", delivery: `copy-${i}` }))
                : arrived && !revoked
                  ? [
                      ...(arrival ? [{ workspace: "shop", delivery: "cover" }] : []),
                      { workspace: "shop", delivery: "one" },
                    ]
                  : [],
              unread: scrolled ? 3 : arrived && !revoked ? (conversation && arrival ? 2 : 1) : 0,
              empty: !arrived || revoked,
              warning: incomplete,
              refresh: false,
              removed: revoked,
              fragment: scrolled
                ? conversation
                  ? both
                  : many
                : conversation
                  ? arrival
                    ? additional
                    : thread
                  : arrived && !revoked
                    ? filled
                    : empty,
            },
          });
        }
        if (req.method() === "POST") {
          conversation = true;
          if (req.postData() !== "command=&csrf=") return route.abort();
        }
        const document = conversation ? thread : prior || (arrived && !revoked) ? filled : empty;
        return route.fulfill({
          contentType: "text/html",
          body: live
            ? document.replace('data-controller="inbox"', 'data-controller="inbox" data-reader="gallery"')
            : document,
        });
      });
      async function still(name: string) {
        await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        if (viewport.width === 320) return;
        if (record) await page.waitForTimeout(1300);
        const file = `live-${viewport === phone ? "" : "desktop-"}${name}-${colorScheme}.png`;
        // Keep every full-size frame, including both sides of keyboard dismissal.
        encodeReplyStill(await page.screenshot(), join(staging, file), colorScheme);
        files.push(file);
      }
      try {
        await page.goto("/workspaces");
        if (viewport.width === 320)
          expect(
            await page.locator(".coverage").evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize)),
          ).toBeGreaterThanOrEqual(25);
        await still("before");
        prior = true;
        await page.reload();
        await still("prior-row");
        prior = false;
        live = true;
        await page.reload();
        const status = page.locator("#status");
        await expect(status).toHaveText("Live");
        await still("empty");
        arrived = true;
        socket?.send("changed");
        await expect(page.locator(".mail-row")).toHaveCount(1);
        await expect(status).toHaveText("Live");
        await still("arrival");
        scrolled = true;
        socket?.send("changed");
        const list = page.locator(".mail-list");
        await expect(list.locator(".mail-row")).toHaveCount(40);
        await list.evaluate((el) => {
          el.scrollTop = 500;
        });
        const place = () =>
          list.evaluate((el) => {
            const { left, top, width } = el.getBoundingClientRect();
            const row = document.elementFromPoint(left + width / 2, 240)?.closest(".mail-row");
            return {
              top,
              scroll: el.scrollTop,
              id: row?.querySelector(".mail-action")?.id,
              y: row?.getBoundingClientRect().top,
            };
          });
        const anchor = await place();
        expect(anchor.id).toBeTruthy();
        expect(await page.locator(".mail-panes").evaluate((el) => el.getBoundingClientRect().top)).toBe(0);
        await expect(page.locator("[data-freshness]")).toHaveText("Live");
        expect(await page.locator(".live-state").ariaSnapshot()).toContain("Live");
        await still("reading");
        failure = true;
        socket?.send("changed");
        await expect(status).toContainText("Not live");
        const retry = page.locator("[data-live-retry]");
        await retry.focus();
        expect(await place()).toEqual(anchor);
        await still("stale");
        failure = false;
        await page.keyboard.press("Enter");
        await expect(status).toHaveText("Live");
        expect(await place()).toEqual(anchor);
        await still("reconnected");
        const reconnect = Promise.withResolvers<void>();
        reopening = reconnect.promise;
        await socket?.close();
        try {
          await expect(retry).toBeVisible();
          await list.evaluate((el) => {
            el.scrollTop = el.scrollHeight;
          });
          const end = await place();
          expect(end.id).toBeTruthy();
          const finalRow = list.locator(".mail-row").last();
          await expect(finalRow).toBeInViewport({ ratio: 0.99 });
          reconnect.resolve();
          await expect(status).toHaveText("Live");
          expect(await place()).toEqual(end);
          await expect(finalRow).toBeInViewport({ ratio: 0.99 });
        } finally {
          reconnect.resolve();
        }
        await list.evaluate((el) => {
          el.scrollTop = 500;
        });
        await page.evaluate(fillWorkspace, "/example");
        await page.evaluate(() => {
          window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
          window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
        });
        await expect(status).toContainText("Workspace full");
        await retry.focus();
        expect(await place()).toEqual(anchor);
        const textBox = await status.boundingBox();
        const action = await retry.boundingBox();
        if (!textBox || !action) throw new Error("Missing capacity notice");
        expect(action.x).toBeGreaterThanOrEqual(textBox.x + textBox.width);
        await still("full");
        await page.evaluate(() => document.dispatchEvent(new Event("available")));
        await page.keyboard.press("Enter");
        await expect(status).toHaveText("Live");
        expect(await place()).toEqual(anchor);
        await still("available");
        scrolled = false;
        incomplete = true;
        await page.reload();
        await expect(status).toContainText("Coverage incomplete");
        await still("incomplete");
        incomplete = false;
        await retry.click();
        await expect(status).toHaveText("Live");
        await page.locator(".mail-row button").click();
        await expect(page.locator(".mail-detail")).toBeVisible();
        await expect(status).toHaveText("Live");
        const draft = page.locator(".composer textarea");
        await draft.fill("Please use matte paper.");
        await still("conversation");
        const leave = () =>
          page.evaluate(() => {
            window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
          });
        const resume = () =>
          page.evaluate(() => {
            window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
          });
        await leave();
        await expect(draft).toBeHidden();
        const strip = page.locator(".live-state");
        await expect(status).toContainText("Checking inbox");
        await expect(strip).toHaveCSS("clip-path", "none");
        await expect(status).toBeInViewport();
        expect((await strip.boundingBox())?.y).toBe(0);
        await still("suspended");
        const release = Promise.withResolvers<void>();
        held = release.promise;
        const refreshing = page.waitForRequest((req) => new URL(req.url()).searchParams.get("live") === "refresh");
        await resume();
        await refreshing;
        try {
          await expect(status).toHaveText("Checking inbox");
          await expect(draft).toBeFocused();
          await expect(draft).toHaveValue("Please use matte paper.");
          expect(await page.locator(".mail-panes").evaluate((el) => el.getBoundingClientRect().top)).toBe(0);
          await still("checking");
        } finally {
          held = undefined;
          release.resolve();
        }
        await expect(status).toHaveText("Live");
        await leave();
        incomplete = missing = true;
        await resume();
        await expect(status).toContainText("Selection unconfirmed");
        await expect(draft).toBeHidden();
        await still("unconfirmed");
        incomplete = missing = false;
        await retry.click();
        await expect(status).toHaveText("Live");
        await expect(draft).toHaveValue("Please use matte paper.");
        await page.getByText("Add a reference", { exact: true }).click();
        await draft.focus();
        scrolled = viewport.width === 1366;
        arrival = true;
        socket?.send("changed");
        const newer = page.locator(".mail-detail [data-newer]");
        await expect(newer).toBeVisible();
        await still("newer");
        const reference = page.locator('.composer input[name="reference"]');
        await reference.fill("urn:proof-17");
        if (scrolled) {
          await expect(list.locator(".mail-row")).toHaveCount(40);
          await list.evaluate((el) => {
            el.scrollTop = el.scrollHeight;
          });
          const end = await place();
          expect(end.id).toBeTruthy();
          await still("before-dismissal");
          await newer.press("Enter");
          await expect(newer).toBeHidden();
          expect(await place()).toEqual(end);
          await expect(list.locator(".mail-row").last()).toBeInViewport({ ratio: 0.99 });
          await still("after-dismissal");
        } else if (colorScheme === "dark") await newer.click();
        else await newer.press("Enter");
        await expect(newer).toBeHidden();
        await expect(reference).toBeVisible();
        await expect(reference).toHaveValue("urn:proof-17");
        await page.locator(".composer .reply-reference summary").click();
        await expect(page.locator(".mail-detail")).toContainText("The cover is ready");
        await expect(draft).toHaveValue("Please use matte paper.");
        const latest = page.locator(".mail-detail time").last();
        const local = await latest.evaluate((node) => {
          if (!(node instanceof HTMLTimeElement)) throw new Error("Missing message time");
          return new Intl.DateTimeFormat(undefined, {
            year: "numeric",
            month: "long",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
            timeZoneName: "short",
          }).format(new Date(node.dateTime));
        });
        await expect(latest).toHaveText(local);
        await page.locator(".mail-detail").evaluate((el) => {
          el.scrollTop = el.scrollHeight;
        });
        await still("following");
        scrolled = false;
        revoked = true;
        socket?.send("changed");
        await expect(page.locator(".mail-row")).toHaveCount(0);
        await still("removed");
        oversized = true;
        await page.evaluate(() => {
          window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
          window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
        });
        const fallback = page.getByRole("link", { name: "Reload inbox" });
        await expect(fallback).toBeVisible();
        expect((await strip.boundingBox())?.y).toBe(0);
        await fallback.focus();
        await still("fallback");
      } finally {
        await context.close();
      }
      if (record) {
        if (!video) throw new Error("Missing recording");
        const name = "live";
        await video.saveAs(info.outputPath(`${name}.webm`));
        encodeJourney(info.outputPath(`${name}.webm`), staging, name);
        files.push(`${name}.webm`, `${name}.gif`);
      }
    }
  // A failed gallery stays private. Report only the aggregate sizes for each format.
  const bytes = { png: 0, gif: 0, webm: 0 };
  for (const file of files) {
    const format = file.endsWith(".png") ? "png" : file.endsWith(".gif") ? "gif" : "webm";
    bytes[format] += lstatSync(join(staging, file)).size;
  }
  process.stdout.write(`Live evidence bytes PNG ${bytes.png} GIF ${bytes.gif} WebM ${bytes.webm}\n`);
  checkEvidence(staging, files);
  renameSync(staging, info.outputPath("shown"));
});
