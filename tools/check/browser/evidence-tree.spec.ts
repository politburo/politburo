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
    "teams?with=me&topology=publishing&position=proofreader",
    "teams?position=fig",
    "teams?with=me&topology=publishing&position=fig",
    "teams?position=desk-9",
    "teams?with=me&topology=publishing&position=desk-9",
    "teams?position=former-typesetter",
    "teams?with=me&topology=publishing&position=former-typesetter",
    "teams?position=removed",
    "teams?position=outgoing",
    "teams?closed=1",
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
  for (const width of [390, 320, 1366])
    for (const colorScheme of ["light", "dark"] as const) {
      const viewport = { width, height: width === 1366 ? 768 : 844 };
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
        const id = url.searchParams.get("position");
        const state =
          url.pathname === "/workspaces/tree"
            ? id
              ? url.searchParams.has("with")
                ? `teams?with=me&topology=publishing&position=${id}`
                : `teams?position=${id}`
              : url.searchParams.has("closed")
                ? "teams?closed=1"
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
        const file = `${name}-${width}-${colorScheme}.png`;
        await expect(page.locator("body")).toHaveCSS(
          "font-size",
          width === 320 ? "32px" : width === 390 ? "16px" : "15px",
        );
        await page.evaluate(() => document.fonts.ready);
        encodeReplyStill(await page.screenshot(), join(staging, file));
        files.push(file);
        if (record) await page.waitForTimeout(1500);
      }
      try {
        if (width !== 390) {
          await page.goto(`${baseURL}/workspaces/tree?workspace=shop`);
          const nav = page.locator(".workspace-tree nav");
          await expect(nav).toBeVisible();
          await expect(page.locator("body")).toHaveCSS("font-size", width === 320 ? "32px" : "15px");
          for (const [name, id] of [
            ["current", "desk-9"],
            ["former", "former-typesetter"],
          ] as const) {
            if (name === "former") {
              await nav.locator("summary").filter({ hasText: "Retired positions" }).focus();
              await page.keyboard.press("Enter");
            }
            const row = nav.locator(`#position-${id}`);
            await row.focus();
            await page.keyboard.press("Enter");
            await page.getByRole("link", { name: "Position details", exact: true }).click();
            await expect(page.locator("#position-detail")).toBeVisible();
            await expect(nav.locator("[aria-current]")).toHaveAttribute("id", `position-${id}`);
            if (width === 1366) await expect(row).toBeInViewport();
            await still(`${name}-detail`);
            await page.goBack();
            await expect(page.locator(".tree-history")).toBeVisible();
            await page.goBack();
            await expect(row).toBeFocused();
            await still(`${name}-return`);
          }
          continue;
        }
        await page.goto(`${baseURL}/workspaces?filled`);
        await still("filled");
        await page.goto(`${baseURL}/workspaces`);
        await still("empty");
        if ((page.viewportSize()?.width ?? 0) <= 760) await page.locator("#menu").click();

        await still("teams-link");
        await page.getByRole("link", { name: "shop", exact: true }).click();
        const tree = page.locator(".workspace-tree");
        await expect(tree).toBeVisible();
        await still("tree");
        const editorial = tree.locator("summary").filter({ hasText: "editorial" }).last();
        await editorial.locator(".tree-chevron").click();
        await still("collapsed");
        await editorial.locator(".tree-chevron").click();
        await tree.locator("#position-proofreader").click();
        await page.getByRole("link", { name: "Position details", exact: true }).click();
        await expect(page.locator("#position-detail")).toContainText("Unread without a listener");
        await still("unread");
        await page.goBack();
        await expect(page.locator(".tree-history")).toBeVisible();
        await page.goBack();
        await expect(tree.locator("#position-proofreader")).toBeFocused();
        await tree.locator("#position-fig").focus();
        await still("group");
        await page.keyboard.press("Enter");
        await page.getByRole("link", { name: "Position details", exact: true }).click();
        await expect(page.locator("#position-detail")).toContainText("Listening lapsed");
        await still("lapse");
        await page.getByRole("button", { name: "Close position details" }).click();
        await expect(page.getByRole("dialog")).toBeHidden();
        await page.getByRole("link", { name: "Back to teams" }).click();
        await expect(tree.locator("#position-fig")).toBeFocused();
        // Names sort lexically, so desk-9 comes after desk-40.
        const last = tree.locator("#position-desk-9");
        await last.focus();
        await still("current");
        await page.keyboard.press("Enter");
        await page.getByRole("link", { name: "Position details", exact: true }).click();
        await expect(page.locator("#position-detail")).toContainText("desk-9");
        await still("current-detail");
        await page.goBack();
        await expect(page.locator(".tree-history")).toBeVisible();
        await page.goBack();
        await expect(last).toBeFocused();
        await expect(last).toHaveCSS("outline-style", "solid");
        const focus = await last.evaluate((row) => {
          const avatar = row.querySelector(".mail-avatar");
          if (!avatar) throw new Error("Missing position initial");
          const ring = getComputedStyle(row);
          return {
            clearance:
              avatar.getBoundingClientRect().left -
              row.getBoundingClientRect().left +
              Number.parseFloat(ring.outlineOffset),
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        expect(focus.clearance).toBeGreaterThanOrEqual(0);
        expect(focus.overflow).toBe(0);
        await still("current-return");
        const retired = tree.locator("summary").filter({ hasText: "Retired positions" });
        await retired.focus();
        await still("retired");
        await page.keyboard.press("Enter");
        await tree.locator("#position-former-typesetter").focus();
        await still("expanded");
        await page.keyboard.press("Enter");
        await page.getByRole("link", { name: "Position details", exact: true }).click();
        await expect(page.locator("#position-detail")).toContainText("Unfinished receipts");
        await still("history");
        await page.goBack();
        await expect(page.locator(".tree-history")).toBeVisible();
        await page.goBack();
        await expect(tree.locator("#position-former-typesetter")).toBeFocused();
        await still("former-return");
        await page.getByRole("link", { name: "Inbox", exact: true }).click();
        await expect(page.getByText("Nothing to deal with")).toBeVisible();
        await page.goto(`${baseURL}/workspaces/tree?workspace=shop&position=removed`);
        await still("missing");
        await page.goto(`${baseURL}/workspaces/tree?workspace=shop&position=outgoing`);
        await expect(page.locator("#position-detail")).toContainText("Drain ends by");
        await still("draining");
        await page.goto(`${baseURL}/workspaces/tree?workspace=shop&closed=1`);
        await expect(page.getByText(/Workspace closed/)).toBeVisible();
        await still("closed");
      } finally {
        await context.close();
      }
      if (record) {
        if (!video) throw new Error("Missing journey");
        await video.saveAs(info.outputPath("tree.webm"));
        encodeJourney(info.outputPath("tree.webm"), staging, "tree");
      }
    }
  checkEvidence(staging, [...files, "tree.webm", "tree.gif"]);
  renameSync(staging, info.outputPath("shown"));
});
