import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { checkEvidence, encodeJourney, encodeReplyStill } from "../evidence.ts";

test.use({ trace: "off", video: "off", screenshot: "off" });

test("open a folded branch, find a position, read With me and return from details", async ({
  browser,
  baseURL,
  request,
}, info) => {
  test.setTimeout(150000);
  if (!baseURL) throw new Error("No gallery");
  const examples = {
    history: "teams?with=me&topology=publishing&position=proofreader",
    list: "inbox/filled",
    missing: "teams?position=removed",
    teams: "teams",
    position: "teams?position=proofreader",
    lapse: "teams?position=fig",
  };
  const pages = new Map<string, string>();
  for (const [name, path] of Object.entries(examples)) {
    const response = await request.get(`/gallery/${path}`, { maxRedirects: 0 });
    expect(response.status()).toBe(200);
    const html = await response.text();
    if (
      !html.includes(path.startsWith("teams") ? "Teams · shop" : "Signed in as viewer") ||
      /pb1\.|browser-test|authorization:|set-cookie:|\/sign-in|name="(?:token|csrf|command)" value="[^"]|https?:/i.test(
        html,
      )
    )
      throw new Error("Unexpected frame example");
    pages.set(name, html);
  }
  const staging = info.outputPath("staging");
  mkdirSync(staging, { recursive: true });
  const files: string[] = [];
  for (const width of [390, 900, 1366]) {
    for (const colorScheme of ["light", "dark"] as const) {
      const viewport = { width, height: width === 390 ? 844 : 768 };
      const record = width === 390 && colorScheme === "light";
      const context = await browser.newContext({
        viewport,
        colorScheme,
        serviceWorkers: "block",
        ...(record ? { recordVideo: { dir: info.outputPath("raw"), size: viewport } } : {}),
      });
      const page = await context.newPage();
      const video = page.video();
      await page.route("**/*", (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== baseURL || route.request().method() !== "GET") return route.abort();
        if (url.pathname === "/gallery.css" || url.pathname.startsWith("/assets/")) return route.continue();
        const name =
          url.pathname === "/workspaces/tree"
            ? url.searchParams.has("with")
              ? "history"
              : url.searchParams.has("position")
                ? "position"
                : "teams"
            : url.pathname.slice(1);
        const body = pages.get(name);
        return body ? route.fulfill({ contentType: "text/html", body }) : route.abort();
      });
      async function still(name: string) {
        const file = `${name}-${width}-${colorScheme}.png`;
        await page.evaluate(() => document.fonts.ready);
        encodeReplyStill(await page.screenshot(), join(staging, file));
        files.push(file);
        if (record) await page.waitForTimeout(1700);
      }
      try {
        await page.goto(`${baseURL}/list`);
        if (width === 390) await page.locator("#menu").click();
        await still("workspaces");
        await page.getByRole("link", { name: "shop", exact: true }).click();
        await expect(page.locator(".workspace-tree nav")).toBeVisible();
        await page.waitForLoadState("load");
        await still("teams");
        const branch = page.locator('[data-branch="publishing/editorial"] > summary');
        await branch.focus();
        await page.keyboard.press("Enter");
        await expect(page.locator("#position-proofreader")).toBeHidden();
        await still("folded");
        const find = page.getByRole("searchbox", { name: "Find in shop" });
        await find.fill("proof");
        await expect(page.locator("#position-proofreader")).toBeVisible();
        await still("find");
        await find.fill("nonexistent");
        await still("empty");
        await find.press("Escape");
        await expect(page.locator("#position-proofreader")).toBeHidden();
        await branch.focus();
        await page.keyboard.press("Enter");
        await page.locator("#position-proofreader").click();
        await expect(page.locator(".tree-history")).toBeVisible();
        await still("conversation");
        await page.getByRole("link", { name: "Position details", exact: true }).click();
        await expect(page.getByRole("dialog", { name: "Position details" })).toBeVisible();
        await expect(page.locator("#position-detail dt").first()).toBeVisible();
        await still("information");
        await page.reload();
        await expect(page.locator("#position-detail > article h2")).toHaveText("proofreader");
        await still("reload");
        await page.goBack();
        await expect(page.locator(".tree-history")).toBeVisible();
        await expect(page.locator("#position-detail > article")).toHaveCount(0);
        await still("restored");
        if (width === 390) await page.getByRole("link", { name: "Back to teams" }).click();
        if (record) await page.waitForTimeout(1700);
        if (width === 390) {
          await page.goto(`${baseURL}/lapse`);
          await still("lapse");
          await page.goto(`${baseURL}/missing`);
          await still("missing");
        }
      } finally {
        await context.close();
      }
      if (record) {
        if (!video) throw new Error("No journey");
        await video.saveAs(info.outputPath("sidebar.webm"));
        encodeJourney(info.outputPath("sidebar.webm"), staging, "sidebar");
        files.push("sidebar.webm", "sidebar.gif");
      }
    }
  }
  checkEvidence(staging, files);
  renameSync(staging, info.outputPath("shown"));
});
