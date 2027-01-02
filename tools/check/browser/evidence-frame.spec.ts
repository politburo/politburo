import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { checkEvidence, encodeJourney, encodeReplyStill } from "../evidence.ts";

test.use({ trace: "off", video: "off", screenshot: "off" });

test("signed-in frame in both themes at each width", async ({ browser, baseURL, request }, info) => {
  test.setTimeout(150000);
  if (!baseURL) throw new Error("No gallery");
  const examples = {
    preview: "frame",
    list: "inbox/filled",
    message: "inbox/selected",
    teams: "teams",
    history: "teams?with=me&topology=publishing&position=proofreader",
    position: "teams?position=proofreader",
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
            ? url.searchParams.get("with") === "me"
              ? "history"
              : url.searchParams.has("position")
                ? "position"
                : "teams"
            : url.pathname === "/workspaces"
              ? "list"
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
        await still("list");
        if (width === 390) {
          await page.getByRole("link", { name: "Menu", exact: true }).click();
          await still("menu");
          const help = page.getByLabel("Help", { exact: true });
          await help.click();
          await expect(page.getByRole("link", { name: "Manage passkeys" })).toBeVisible();
          await still("help");
          await help.click();
        }

        await page.getByRole("link", { name: "shop", exact: true }).click();
        await expect(page.locator(".workspace-tree nav")).toBeVisible();
        await still("teams");
        await page.locator("#position-proofreader").click();
        await expect(page.locator(".tree-history")).toBeVisible();
        await still("position");
        await page.goBack();
        await expect(page.locator("#position-proofreader")).toBeFocused();
        if (record) await page.waitForTimeout(1400);
        await page.locator(".frame-inbox").click();
        await expect(page.locator(".mail-list")).toBeVisible();
        if (record) await page.waitForTimeout(1400);
        await page.goto(`${baseURL}/message`);
        await still("message");
        await page.goto(`${baseURL}/preview`);
        if (width === 390) await page.getByRole("link", { name: "Menu", exact: true }).click();
        await expect(page.getByRole("searchbox")).toBeDisabled();
        await still("preview");
      } finally {
        await context.close();
      }
      if (record) {
        if (!video) throw new Error("No journey");
        await video.saveAs(info.outputPath("frame.webm"));
        encodeJourney(info.outputPath("frame.webm"), staging, "frame");
        files.push("frame.webm", "frame.gif");
      }
    }
  }
  checkEvidence(staging, files);
  renameSync(staging, info.outputPath("shown"));
});
