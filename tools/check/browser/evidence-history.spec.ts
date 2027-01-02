import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { checkEvidence, encodeJourney, encodeReplyStill } from "../evidence.ts";

test.use({ trace: "off", video: "off", screenshot: "off" });
test("With me from a team, an empty search, Older and a position", async ({ browser, baseURL, request }, info) => {
  test.setTimeout(180000);
  if (!baseURL) throw new Error("No gallery");
  const sources = new Map<string, string>();
  const topology = "&with=me&topology=publishing";
  const team = `${topology}&team=editorial`;
  const position = "&position=proofreader";
  for (const query of [
    "",
    "&with=me",
    topology,
    team,
    `${team}&subteams=1`,
    `${team}&history=${"e".repeat(64)}%3A9%3A6`,
    `${topology}&team=studio`,
    `${topology}&team=removed`,
    position,
    topology + position,
  ]) {
    const path = `?workspace=shop${query}`;
    const response = await request.get(`/gallery/teams${path}`, { maxRedirects: 0 });
    expect(response.status()).toBe(200);
    const html = await response.text();
    if (!html.includes("Teams · shop") || /pb1\.|set-cookie:|\/sign-in|name="token"|<form/i.test(html))
      throw new Error("Unexpected tree example");
    sources.set(path, html);
  }
  const staging = info.outputPath("staging");
  mkdirSync(staging, { recursive: true });
  const files: string[] = [];
  for (const width of [390, 320, 1366])
    for (const colorScheme of ["light", "dark"] as const) {
      const viewport = { width, height: width === 1366 ? 768 : width === 320 ? 640 : 844 };
      const record = colorScheme === "light" && width === 390;
      const context = await browser.newContext({
        viewport,
        colorScheme,
        ...(record ? { recordVideo: { dir: info.outputPath("raw"), size: viewport } } : {}),
      });
      const page = await context.newPage();
      const video = page.video();
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== baseURL || route.request().method() !== "GET") return route.abort();
        if (width === 320 && url.pathname === "/gallery.css") {
          const response = await route.fetch();
          return route.fulfill({
            response,
            body: `${await response.text()}\n:root{--text-size:32px;--text-small:26px;--heading-1:34px;--heading-2:32px}`,
          });
        }
        if (url.pathname.startsWith("/assets/") || url.pathname === "/gallery.css") return route.continue();

        const body = url.pathname === "/workspaces/tree" && sources.get(url.search);
        return body ? route.fulfill({ contentType: "text/html", body }) : route.abort();
      });
      async function still(name: string) {
        await expect(page.locator("body")).toHaveCSS(
          "font-size",
          width === 320 ? "32px" : width === 390 ? "16px" : "15px",
        );
        await page.evaluate(() => document.fonts.ready);
        await expect
          .poll(() => page.locator("#position-detail").evaluate((n) => n.scrollWidth <= n.clientWidth + 1))
          .toBe(true);
        const file = `${name}-${width}-${colorScheme}.png`;
        encodeReplyStill(await page.screenshot(), join(staging, file));
        files.push(file);
        if (record) await page.waitForTimeout(1700);
      }
      const root = `${baseURL}/workspaces/tree?workspace=shop`;
      const back = page.getByRole("link", { name: "Back to teams" });
      const pane = page.locator(".tree-history");
      try {
        await page.goto(root);
        const selected = page.locator('[id="scope-publishing/editorial"]');
        await selected.focus();
        if (width === 390) await still("start");
        await page.keyboard.press("Enter");
        await expect(pane).toContainText("Searched back to");
        await still("searched");
        await pane.getByText("Older", { exact: true }).click();
        await expect(pane).toContainText("Latest");
        if (width === 390) await still("older");
        await pane.getByText("Include subteams").click();
        await expect(pane).toContainText("editorial/printing/press");
        await still("subteams");
        if (width <= 760) {
          await back.click();
          await expect(selected).toBeFocused();
        } else {
          await expect(back).toBeHidden();
          await expect(selected).toHaveAttribute("aria-current", "page");
        }
        if (width === 390) {
          await still("return");
          const workspace = page.locator("#workspace-history");
          await workspace.focus();
          await page.keyboard.press("Enter");
          await expect(page.locator("#position-detail")).toBeFocused();
          await still("workspace");
          await page.goBack();
          await expect(workspace).toBeFocused();
          await still("workspace-return");
        }
        await page.locator("#position-proofreader").click();

        await expect(pane.getByRole("link", { name: "Position details" })).toHaveAttribute("href", /proofreader/);
        await still("position");
        if (width !== 390) continue;
        await back.click();
        await page.locator("#scope-publishing").click();
        await still("topology");
        await back.click();
        await page.locator('[id="scope-publishing/studio"]').click();
        await expect(pane).toContainText("No messages");
        await still("empty-team");
        await page.goto(`${root + topology}&team=removed`);
        await expect(page.getByRole("status")).toContainText("Conversation no longer available");
        await still("removed-team");
      } finally {
        await context.close();
      }
      if (record) {
        if (!video) throw new Error("Missing journey");
        await video.saveAs(info.outputPath("history.webm"));
        encodeJourney(info.outputPath("history.webm"), staging, "history");
      }
    }
  checkEvidence(staging, [...files, "history.webm", "history.gif"]);
  renameSync(staging, info.outputPath("shown"));
});
