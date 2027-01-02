import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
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
  for (const state of ["filled", "done", "done-empty", "older", "filtered", "partial", "many"]) {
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
        await still("filled");
        await done.focus();
        if (record) await page.waitForTimeout(1100);
        await page.keyboard.press("Enter");
        await expect(page).toHaveURL(`${baseURL}/workspaces?segment=done`);
        await expect(done).toHaveAttribute("aria-current", "page");
        await expect(rows).toHaveCount(1);
        await expect(rows.getByRole("link")).toHaveAccessibleName(/Current session not listening/);
        await expect(rows.locator(".mail-listener")).toHaveCSS("border-top-width", "3px");
        await expect(page.locator(".coverage")).toContainText("1 unread");
        await still("done");
        await open.press("Enter");
        await expect(page).toHaveURL(`${baseURL}/workspaces?segment=open`);
        await expect(rows).toHaveCount(2);
        if (record) await page.waitForTimeout(1300);
        await page.goto("/many");
        await still("many");
        if (width === 390) {
          for (const state of ["done-empty", "partial", "filtered", "older"]) {
            await page.goto(`/${state}`);
            if (state === "older") {
              await expect(page.getByText("Older mail from both views")).toBeVisible();
              await expect(page.locator("[data-retry]")).not.toHaveAttribute("href", /segment=/);
              await expect(done).toHaveAttribute("href", /segment=done&workspace=shop&topology=orders$/);
            }
            if (state === "partial") await expect(page.locator(".coverage")).toContainText("Coverage incomplete");
            if (state === "done-empty") await expect(page.locator(".mail-empty")).toBeVisible();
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
        files.push("journey.webm", "journey.gif");
      }
    }
  checkEvidence(staging, files);
  renameSync(staging, info.outputPath("shown"));
});
