import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type WebSocketRoute } from "@playwright/test";
import { checkEvidence, encodeJourney, encodeReplyStill } from "../evidence.ts";

test.use({ trace: "off", video: "off", screenshot: "off" });
test("choose an inbox list by keyboard without script and reopen older combined mail", async ({
  browser,
  baseURL,
  request,
}, info) => {
  test.setTimeout(120000);
  if (!baseURL) throw new Error("Missing gallery");
  const samples = new Map<string, string>();
  for (const state of [
    "filled",
    "done",
    "done-empty",
    "older",
    "filtered",
    "partial",
    "many",
    "many-selected",
    "empty",
    "error",
    "discovering",
  ]) {
    const response = await request.get(`/gallery/inbox/${state}`, { maxRedirects: 0 });
    const html = await response.text();
    if (
      !response.ok() ||
      /https?:|\/sign-in|pb1\.|browser-test|(?:csrf|command)" value="[^"]|authorization:|set-cookie:/i.test(html) ||
      !html.includes("Signed in as viewer")
    )
      throw Error("Unexpected inbox example");
    samples.set(state, html);
  }
  const css = await (await request.get("/gallery.css")).text();
  const staging = info.outputPath("staging");
  mkdirSync(staging);
  const files: string[] = [];
  for (const width of [390, 900, 1366, 320])
    for (const colorScheme of ["light", "dark"] as const) {
      const record = width === 390 && colorScheme === "light";
      const viewport = { width, height: width === 390 ? 844 : width === 320 ? 640 : 768 };
      const context = await browser.newContext({
        baseURL,
        viewport,
        colorScheme,
        serviceWorkers: "block",
        javaScriptEnabled: false,
        ...(record ? { recordVideo: { dir: info.outputPath("raw"), size: viewport } } : {}),
      });
      const page = await context.newPage();
      const video = page.video();
      try {
        await page.route("**/*", (route) => {
          const req = route.request();
          const url = new URL(req.url());
          if (url.origin !== baseURL || req.method() !== "GET") return route.abort();
          if (url.pathname === "/gallery.css")
            return route.fulfill({
              contentType: "text/css",
              body:
                width === 320
                  ? `${css}\n:root{--text-size:32px;--text-small:26px;--heading-1:34px;--heading-2:32px}`
                  : css,
            });
          const key =
            url.pathname === "/workspaces"
              ? url.searchParams.get("segment") === "done"
                ? "done"
                : "filled"
              : url.pathname.slice(1);
          const body = samples.get(key);
          return body ? route.fulfill({ contentType: "text/html", body }) : route.abort();
        });
        async function still(name: string) {
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
          if (record) await page.waitForTimeout(1400);
          const file = `${width}-${name}-${colorScheme}.png`;
          encodeReplyStill(await page.screenshot(), join(staging, file));
          files.push(file);
        }
        await page.goto("/filled");
        const open = page.getByRole("link", { name: "To deal with", exact: true });
        const done = page.getByRole("link", { name: "Done", exact: true });
        const rows = page.locator(".mail-row");
        await expect(open).toHaveAttribute("aria-current", "page");
        await expect(rows).toHaveCount(2);
        await expect(rows.first().locator(".mail-avatar")).toHaveCSS("width", "36px");
        await expect(rows.first().getByRole("button")).toHaveAccessibleName(/Current session listening/);
        await expect(rows.last().getByRole("link")).toContainText("Returned");
        await expect(rows.last().locator(".mail-listener")).toHaveCount(0);
        await expect(page.getByRole("link", { name: "Sent", exact: true })).toHaveCount(0);
        await expect(page.locator(".coverage")).toBeHidden();
        await expect(rows.last()).toContainText("Returned · workspace closed");
        await expect(rows.first()).toContainText("urn:proof-17");
        if (width <= 760) await expect(page.locator("[data-phone-badge]")).toBeVisible();
        await still("filled");
        await done.focus();
        if (record) await page.waitForTimeout(1100);
        await page.keyboard.press("Enter");
        await expect(page).toHaveURL(`${baseURL}/workspaces?segment=done`);
        await expect(done).toHaveAttribute("aria-current", "page");
        await expect(rows).toHaveCount(1);
        await expect(rows.getByRole("link")).toHaveAccessibleName(/Current session not listening/);
        await expect(rows.locator(".mail-listener")).toHaveCSS("border-top-width", "3px");
        await expect(page.locator(".coverage")).toBeHidden();
        await expect(page.locator(".mail-phone-count")).toHaveCount(0);
        await expect(page.locator(".frame-count")).toHaveText("1");
        await still("done");
        await open.press("Enter");
        await expect(page).toHaveURL(`${baseURL}/workspaces?segment=open`);
        await expect(rows).toHaveCount(2);
        if (record) await page.waitForTimeout(1300);
        await page.goto("/many");
        await still("many");
        if (width === 1366) {
          await page.goto("/many-selected");
          await expect(rows).toHaveCount(40);
          await page.locator('[aria-current="true"]').scrollIntoViewIfNeeded();
          await expect(page.locator(".mail-detail")).toBeVisible();
          await still("many-selected");
        }
        if (width === 390) {
          for (const state of ["empty", "done-empty", "partial", "filtered", "older", "discovering", "error"]) {
            await page.goto(`/${state}`);
            if (state === "older") {
              await expect(page.getByText("Older mail from both views")).toBeVisible();
              await expect(page.locator("[data-retry]")).not.toHaveAttribute("href", /segment=/);
              await expect(done).toHaveAttribute("href", /segment=done&workspace=shop&topology=orders$/);
            }
            if (state === "error" || state === "discovering") {
              await expect(page.getByRole("link", { name: "Retry" })).toBeVisible();
              if (state === "error") {
                await expect(page.locator(".mail-empty")).toContainText("Couldn’t load mail");
                await expect(page.locator(".mail-phone-count")).toBeHidden();
              } else {
                await expect(page.locator(".coverage")).toContainText("Some workspaces haven’t answered");
                await expect(page.locator("[data-phone-badge]")).toHaveText("0+");
              }
            }
            if (state === "partial") {
              await expect(page.locator("[data-phone-badge]")).toHaveText("1+");
              await expect
                .poll(() => page.locator(".mail-phone-count").ariaSnapshot())
                .toBe("- status: 1 unread, and studio was not reached");
              await expect(page.locator(".coverage")).toContainText("Couldn’t reach studio");
              await expect(page.getByRole("link", { name: "Retry" })).toBeVisible();
            }
            if (state === "filtered") {
              await expect(page.locator(".mail-options[data-filtered]")).toBeVisible();
              await expect(page.locator(".coverage")).toContainText("shop / orders");
              await expect(page.getByRole("link", { name: "Clear", exact: true })).toBeVisible();
            }
            if (state === "done-empty" || state === "empty")
              await expect(page.locator(".mail-empty")).toHaveText(
                state === "empty" ? "Nothing to deal with" : "Nothing done yet",
              );
            await still(state);
          }
        }
      } finally {
        await context.close();
      }
      if (record) {
        if (!video) throw new Error("Missing recording");
        await video.saveAs(info.outputPath("journey.webm"));
        encodeJourney(info.outputPath("journey.webm"), staging, "journey");
        // The browser job expects exactly one journey.webm, from the sign-in gallery.
        for (const ext of ["webm", "gif"]) {
          const file = `inbox-lists.${ext}`;
          renameSync(join(staging, `journey.${ext}`), join(staging, file));
          files.push(file);
        }
      }
    }
  checkEvidence(staging, files);
  renameSync(staging, info.outputPath("shown"));
});

test("a live Done page refreshes listening status without moving keyboard focus", async ({
  baseURL,
  page,
  request,
}) => {
  const quiet = await (await request.get("/gallery/inbox/done")).text();
  const listening = await (await request.get("/gallery/inbox/done-listening")).text();
  let socket: WebSocketRoute | undefined;
  let fragment = quiet;
  let gone = false;
  const seen: string[] = [];
  await page.routeWebSocket("**/*", (ws) => {
    socket = ws;
  });
  await page.route("**/workspaces?*", (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== baseURL) return route.abort();
    const live = url.searchParams.get("live");
    if (!live)
      return route.fulfill({
        contentType: "text/html",
        body: quiet.replace('data-controller="inbox"', 'data-controller="inbox" data-reader="gallery"'),
      });
    seen.push(`${live}-${url.searchParams.get("segment")}`);
    if (live === "open")
      return route.fulfill({
        json: {
          coverage: "known",
          continuity: "gallery",
          form: { page: "example", revision: 0, csrf: "" },
          refresh: "/workspaces?live=refresh&segment=done",
          sockets: gone ? [] : [{ workspace: "shop", address: "/example" }],
        },
      });
    if (live !== "refresh") return route.abort();
    const parent = Number(new URLSearchParams(req.postData() ?? "").get("revision"));
    return route.fulfill({
      json: {
        parent,
        parentProof: "",
        workspace: "shop",
        form: { page: "example", revision: parent + 1, csrf: "" },
        rows: [{ workspace: "shop", delivery: "run" }],
        unread: 1,
        empty: false,
        warning: false,
        refresh: false,
        removed: false,
        fragment,
      },
    });
  });
  await page.goto("/workspaces?segment=done");
  await expect(page.locator("#status")).toHaveText("Live");
  const action = page.locator(".mail-row a");
  await expect(action).toHaveAccessibleName(/Current session not listening/);
  await action.focus();
  fragment = listening;
  socket?.send("changed");
  await expect(action).toHaveAccessibleName(/Current session listening/);
  await expect(action).toBeFocused();
  await expect(action).toHaveAttribute("href", /segment=done/);
  await expect(action.locator(".mail-listener")).toHaveAttribute("data-listening", "true");
  expect(seen).toEqual(["open-done", "refresh-done", "refresh-done"]);
  gone = true;
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  });
  await expect(page.locator(".mail-empty")).toHaveText("Nothing done yet");
  await expect(page.locator("#status")).toHaveText("Live");
  await expect(page.locator(".mail-row")).toHaveCount(0);
  expect(seen.at(-1)).toBe("open-done");
});

test("a filtered list keeps the row under the pointer through partial access and recovery", async ({
  page,
  request,
}) => {
  const many = await (await request.get("/gallery/inbox/many")).text();
  const filtered = await (await request.get("/gallery/inbox/filtered")).text();
  const html = await page.evaluate(
    ([many, filtered]) => {
      const parse = (doc: string) => new DOMParser().parseFromString(doc, "text/html");
      const doc = parse(many);
      const filter = parse(filtered).querySelector(".coverage");
      if (!filter) throw Error("Missing filter");
      doc.querySelector(".coverage")?.replaceWith(filter);
      doc.querySelector('[data-controller="inbox"]')?.setAttribute("data-reader", "gallery");
      return doc.documentElement.outerHTML;
    },
    [many, filtered] as const,
  );
  let partial = false;
  let removed = false;
  let socket: WebSocketRoute | undefined;
  await page.routeWebSocket("**/*", (ws) => {
    socket = ws;
  });
  await page.route("**/workspaces?*", (route) => {
    const req = route.request();
    const live = new URL(req.url()).searchParams.get("live");
    if (!live) return route.fulfill({ contentType: "text/html", body: html });
    if (live === "open")
      return route.fulfill({
        json: {
          coverage: partial ? "subtotal" : "known",
          continuity: "gallery",
          form: { page: "example", revision: 0, csrf: "" },
          refresh: "/workspaces?live=refresh&segment=open&workspace=shop&topology=orders",
          sockets: [{ workspace: "shop", address: "/example" }],
        },
      });
    const parent = Number(new URLSearchParams(req.postData() ?? "").get("revision"));
    return route.fulfill({
      json: {
        parent,
        parentProof: "",
        workspace: "shop",
        form: { page: "example", revision: parent + 1, csrf: "" },
        rows: removed ? [] : Array.from({ length: 40 }, (_, i) => ({ workspace: "shop", delivery: `copy-${i}` })),
        unread: removed ? 0 : 3,
        empty: removed,
        warning: partial,
        refresh: false,
        removed,
        fragment: removed ? undefined : many,
      },
    });
  });
  await page.goto("/workspaces?segment=open&workspace=shop&topology=orders");
  await expect(page.locator("#status")).toHaveText("Live");
  await page.locator(".mail-list").evaluate((el) => {
    el.scrollTop = 500;
  });
  const position = () =>
    page.evaluate(() => {
      const row = document.elementFromPoint(150, 240)?.closest(".mail-row");
      return { id: row?.querySelector(".mail-action")?.id, y: row?.getBoundingClientRect().top };
    });
  const anchor = await position();
  expect(anchor.id).toBeTruthy();
  for (partial of [true, false]) {
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    await expect(page.locator("#status")).toContainText(partial ? "Coverage incomplete" : "Live");
    await expect(page.locator(".coverage")).toContainText("shop / orders");
    await expect(page.locator(partial ? "[data-retry]" : "[data-clear]")).toBeVisible();
    const current = await position();
    expect(current.id).toBe(anchor.id);
    // Chromium scrolls in whole pixels but line boxes can have fractional heights.
    expect(Math.abs(Number(current.y) - Number(anchor.y))).toBeLessThanOrEqual(0.5);
  }
  removed = true;
  socket?.send("changed");
  await expect(page.locator(".mail-empty")).toHaveText("No matching mail");
  await expect(page.locator("[data-filter]")).toHaveText("Filtered inbox");
  await expect(page.locator('option[value="shop"], .mail-row')).toHaveCount(0);
});
