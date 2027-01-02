import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { checkEvidence, encodeJourney, encodeReplyStill } from "../evidence.ts";

test.use({ trace: "off", video: "off", screenshot: "off" });
test("read both conversations and open a message's details", async ({ browser, baseURL, request }, info) => {
  test.setTimeout(150000);
  if (!baseURL) throw new Error("Missing gallery");
  const staging = info.outputPath("staging");
  mkdirSync(staging);
  const files: string[] = [];
  const examples = new Map<string, string>();
  for (const [name, path] of [
    ["inbox", "/gallery/reply/write"],
    ["position", "/gallery/teams?workspace=shop&with=me&topology=publishing&position=proofreader&compose=write"],
  ] as const) {
    const response = await request.get(path, { maxRedirects: 0 });
    const html = await response.text();
    if (
      !response.ok() ||
      response.headers()["set-cookie"] ||
      /pb1\.|set-cookie:|\/sign-in|browser-test|authorization:|(?:csrf|command)" value="[^"]|name="token"/i.test(
        html,
      ) ||
      !html.includes('data-controller="reply"')
    )
      throw new Error("Unexpected conversation sample");
    examples.set("/" + name, html);
  }
  for (const width of [390, 900, 1366, 320]) {
    const viewport = { width, height: width === 390 ? 844 : width === 320 ? 640 : 768 };
    for (const theme of ["light", "dark", "journey"] as const) {
      const record = theme === "journey";
      if (record && width !== 390) continue;
      const context = await browser.newContext({
        viewport,
        timezoneId: "America/New_York",
        locale: "en-US",
        colorScheme: record ? "light" : theme,
        ...(record ? { recordVideo: { dir: info.outputPath("raw"), size: viewport } } : {}),
      });
      const page = await context.newPage();
      await page.clock.setFixedTime(new Date("2027-01-02T18:00:00Z"));
      const video = page.video();
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== baseURL || route.request().method() !== "GET") return route.abort();
        if (width === 320 && url.pathname === "/gallery.css") {
          const response = await route.fetch();
          return route.fulfill({
            response,
            body:
              (await response.text()) + "\n:root{--text-size:32px;--text-small:26px;--heading-1:34px;--heading-2:32px}",
          });
        }
        if (url.pathname.startsWith("/assets/") || url.pathname === "/gallery.css") return route.continue();
        const body = examples.get(url.pathname);
        return body ? route.fulfill({ contentType: "text/html", body }) : route.abort();
      });
      try {
        for (const path of examples.keys()) {
          await page.goto(baseURL + path);
          await expect(page.locator(".composer textarea")).toHaveAttribute("rows", "1");
          const pane = page.locator(".mail-detail");
          await expect.poll(() => pane.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
          await expect(pane.locator("article time").first()).not.toContainText("UTC");
          if (path === "/position") await expect(pane.locator(".incoming time").first()).toHaveText("09:00");
          const back = pane.locator(".thread-bar a[aria-label^='Back to']");
          const split = await page.locator(path === "/inbox" ? ".mail-queue" : "#sidebar").isVisible();
          if (split) await expect(back).toBeHidden();
          else await expect(back.locator("svg")).toBeVisible();
          await expect(pane.locator(".thread-day:visible").first()).toHaveText(
            path === "/inbox" ? "Yesterday" : "Today",
          );
          if (path === "/position") {
            await expect(pane.locator(".reply-destination")).toContainText("Only session 1 receives this.");
            await expect(pane.locator(".reply-destination a")).toHaveText("Write to the position instead");
          } else {
            await expect(pane.locator(".thread-bar form:not([data-receipt]) button")).toContainText("✓");
          }
          if (path === "/inbox")
            await expect
              .poll(() =>
                pane.evaluate((el) => {
                  const footer = el.querySelector("#message .bubble")?.getBoundingClientRect();
                  const editor = el.querySelector(".composer")?.getBoundingClientRect();
                  return footer && editor && footer.bottom <= editor.top + 1;
                }),
              )
              .toBe(true);
          if (path === "/inbox") await expect(pane.locator("#message .bubble")).toBeInViewport();
          if (record) await page.waitForTimeout(1650);
          else {
            const name = path.slice(1) + "-" + width + "-" + theme + ".png";
            encodeReplyStill(await page.screenshot(), join(staging, name));
            files.push(name);
          }
          const summary = pane.locator("article summary").last();
          await summary.press("Enter");
          await expect(pane.locator("article details[open]")).toHaveCount(1);
          if (record) await page.waitForTimeout(1700);
        }
      } finally {
        await context.close();
      }
      if (record) {
        if (!video) throw new Error("Missing recording");
        const file = info.outputPath("history.webm");
        await video.saveAs(file);
        encodeJourney(file, staging, "history");
      }
    }
  }
  checkEvidence(staging, [...files, "history.webm", "history.gif"]);
  renameSync(staging, info.outputPath("shown"));
});
