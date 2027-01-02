import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { checkEvidence, encodeJourney, encodeReplyStill } from "../evidence.ts";

test.use({ trace: "off", video: "off", screenshot: "off" });
test("fixed team tree and a trip from inbox to a retired position", async ({ browser, baseURL, request }, info) => {
  test.setTimeout(180000);
  if (!baseURL) throw new Error("No gallery");
  const sources = new Map<string, string>();
  for (const state of [
    "inbox/empty",
    "inbox/filled",
    "teams",
    "teams?position=proofreader",
    "teams?position=fig",
    "teams?position=former-typesetter",
    "teams?position=removed",
  ]) {
    const response = await request.get(`/gallery/${state}`, { maxRedirects: 0 });
    expect(response.status()).toBe(200);
    const html = await response.text();
    if (
      !html.includes(state.startsWith("teams") ? "Teams · shop" : "Signed in as viewer") ||
      /pb1\.|set-cookie:|\/sign-in|name="token"/i.test(html)
    )
      throw new Error("Unexpected gallery data");
    sources.set(state, html);
  }
  const staging = info.outputPath("staging");
  mkdirSync(staging, { recursive: true });
  const files: string[] = [];
  for (const colorScheme of ["light", "dark"] as const) {
    const viewport = { width: 390, height: 844 };
    const record = colorScheme === "light";
    const context = await browser.newContext({
      viewport,
      colorScheme,
      ...(record ? { recordVideo: { dir: info.outputPath("raw"), size: viewport } } : {}),
    });
    const page = await context.newPage();
    const video = page.video();
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== baseURL || route.request().method() !== "GET") return route.abort();
      if (url.pathname.startsWith("/assets/") || url.pathname === "/gallery.css") return route.continue();
      const id = url.searchParams.get("position");
      const state =
        url.pathname === "/workspaces/tree"
          ? id
            ? `teams?position=${id}`
            : "teams"
          : url.pathname === "/workspaces"
            ? url.searchParams.has("filled")
              ? "inbox/filled"
              : "inbox/empty"
            : "";
      const body = sources.get(state);
      return body ? route.fulfill({ contentType: "text/html", body }) : route.abort();
    });
    async function still(name: string) {
      const file = `${name}-390-${colorScheme}.png`;
      await page.evaluate(() => document.fonts.ready);
      encodeReplyStill(await page.screenshot(), join(staging, file));
      files.push(file);
      if (record) await page.waitForTimeout(1500);
    }
    try {
      await page.goto(`${baseURL}/workspaces?filled`);
      await still("filled");
      await page.goto(`${baseURL}/workspaces`);
      await still("empty");
      await page.getByText("Teams", { exact: true }).click();
      await still("teams-link");
      await page.getByRole("link", { name: "shop", exact: true }).click();
      const tree = page.locator(".workspace-tree");
      await expect(tree).toBeVisible();
      await still("tree");
      const editorial = tree.locator("summary").filter({ hasText: "editorial" }).last();
      await editorial.click();
      await still("collapsed");
      await editorial.click();
      await tree.locator("#position-proofreader").click();
      await expect(page.locator("#position-detail")).toContainText("Unread without a listener");
      await still("unread");
      await page.goBack();
      await expect(tree.locator("#position-proofreader")).toBeFocused();
      await tree.locator("#position-fig").focus();
      await still("group");
      await page.keyboard.press("Enter");
      await expect(page.locator("#position-detail")).toContainText("Listening lapsed");
      await still("lapse");
      await page.getByText("Back to teams").click();
      await expect(tree.locator("#position-fig")).toBeFocused();
      const retired = tree.locator("summary").filter({ hasText: "Retired positions" });
      await retired.focus();
      await still("retired");
      await page.keyboard.press("Enter");
      await tree.locator("#position-former-typesetter").focus();
      await still("expanded");
      await page.keyboard.press("Enter");
      await expect(page.locator("#position-detail")).toContainText("Unfinished receipts");
      await still("history");
      await page.goBack();
      await expect(tree.locator("#position-former-typesetter")).toBeFocused();
      await page.getByRole("link", { name: "Inbox", exact: true }).click();
      await expect(page.getByText("No mail yet")).toBeVisible();
      await page.goto(`${baseURL}/workspaces/tree?workspace=shop&position=removed`);
      await still("missing");
    } finally {
      await context.close();
    }
    if (record) {
      if (!video) throw new Error("Missing journey");
      await video.saveAs(info.outputPath("tree.webm"));
      encodeJourney(info.outputPath("tree.webm"), staging, "journey");
    }
  }
  checkEvidence(staging, [...files, "journey.webm", "journey.gif"]);
  renameSync(staging, info.outputPath("shown"));
});
