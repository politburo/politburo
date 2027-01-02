import { expect, test } from "@playwright/test";
import { enter, fixture, origin } from "./tree-fixture.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "wait" });
});

for (const enabled of [true, false]) {
  test.describe(enabled ? "with script" : "without script", () => {
    test.use({ javaScriptEnabled: enabled });
    test("reads personal mail at exact and nested scopes without receiving it", async ({ page }) => {
      const workspace = `sample-${crypto.randomUUID()}`;
      test.setTimeout(120000);
      const { position, answer, fill, remove } = await fixture(workspace);
      await answer();
      await enter(page);
      await page.route(`${origin}/assets/*.css`, async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          body: `${await response.text()}\n:root{--text-size:32px;--text-small:26px;--heading-1:34px;--heading-2:32px}`,
        });
      });
      await page.setViewportSize({ width: 320, height: 640 });
      await page.goto(`${origin}/workspaces/tree?workspace=${workspace}`);
      const pane = page.locator(".tree-history");
      const messages = pane.locator(".thread .bubble .body");
      const fits = async () => {
        await expect(page.locator("body")).toHaveCSS("font-size", "32px");
        await expect
          .poll(() => page.locator("#position-detail").evaluate((n) => n.scrollWidth <= n.clientWidth + 1))
          .toBe(true);
      };
      const team = page.getByRole("link", { name: "With me · build/app", exact: true });
      await team.focus();
      await page.keyboard.press("Enter");
      await expect(messages).toHaveText(["First copy", "Replacement copy", "Answer to lead"]);
      await fits();
      await pane.getByText("Include subteams").click();
      await expect(messages).toHaveText(["First copy", "Unrelated copy", "Replacement copy", "Answer to lead"]);
      await expect(page.getByRole("link", { name: "Menu", exact: true })).toBeHidden();
      await expect(page.getByRole("link", { name: "Back to teams" })).toBeVisible();
      await page.setViewportSize({ width: 1366, height: 768 });
      await page.getByRole("link", { name: "Refresh" }).click();
      await page.setViewportSize({ width: 320, height: 640 });
      await expect(pane.getByText("Exclude subteams")).toBeVisible();
      await fits();
      await page.setViewportSize({ width: 1366, height: 768 });
      await expect(team).toHaveAttribute("aria-current", "page");
      await page.locator(`#position-${position}`).click();

      await expect(messages).toHaveText(["First copy", "Replacement copy", "Answer to lead"]);
      if (enabled) await expect(page.locator(`#position-${position}`)).toBeFocused();
      await page.setViewportSize({ width: 320, height: 640 });
      await expect(pane.getByRole("link", { name: "Position details" })).toHaveAttribute("href", new RegExp(position));
      await expect(pane.locator("article strong").filter({ hasText: "New" })).toHaveCount(2);
      await fits();
      await page.getByRole("link", { name: "Back to teams" }).click();
      if (enabled) await expect(page.locator(`#position-${position}`)).toBeFocused();
      await page.locator(`#position-${position}`).click();
      await expect(messages).toHaveText(["First copy", "Replacement copy", "Answer to lead"]);
      await page.getByRole("link", { name: "Position details", exact: true }).click();
      await expect(page.locator("#position-detail dt").first()).toHaveText("Listener");
      await page.goBack();
      await expect(messages).toHaveCount(3);
      await page.getByRole("link", { name: "Back to teams" }).click();
      await page.locator("#workspace-history").click();
      await expect(messages).toHaveCount(4);
      await expect(pane.locator("article strong").filter({ hasText: "New" })).toHaveCount(3);
      await expect(pane.locator("form")).toHaveCount(0);
      await page.getByRole("link", { name: "Back to teams" }).click();
      await fill();
      await team.click();
      await pane.getByText("Include subteams").click();
      await expect(messages).toHaveCount(50);
      await expect(messages.first()).toHaveText("Note-1 proof");
      await fits();
      const newest = messages.last();
      if (enabled) {
        await expect(newest).toBeInViewport();
        await expect(pane.locator("article time").first()).not.toContainText("UTC");
        await expect(pane.locator(".incoming .mail-avatar:visible")).toHaveCount(1);
      } else {
        await pane.getByRole("link", { name: "Jump to newest message" }).click();
        await expect(newest).toBeInViewport();
        await expect(pane.locator("article time").first()).toContainText("UTC");
      }
      const older = pane.getByText("Older", { exact: true });
      const href = await older.getAttribute("href");
      const bounds = new URL(href ?? "", origin).searchParams.get("history")?.split(":");
      expect(Number(bounds?.[1])).toBeGreaterThan(0);
      expect(Number(bounds?.[2])).toBeGreaterThan(0);
      if (enabled) {
        // A reader may follow Back before the module has had a chance
        // to transfer focus or save a return row.
        let release = () => {};
        const ready = new Promise<void>((resolve) => {
          release = resolve;
        });
        let requested = false;
        await page.route(
          "**/assets/tree-*.js",
          async (route) => {
            requested = true;
            await ready;
            await route.continue();
          },
          { times: 1 },
        );
        try {
          await older.click({ noWaitAfter: true });
          await expect.poll(() => requested).toBe(true);
          await expect(messages).toHaveCount(4);
          await expect(page.locator("#position-detail")).not.toBeFocused();
          await page.getByRole("link", { name: "Back to teams" }).click({ noWaitAfter: true });
          await expect(team).toBeFocused();
        } finally {
          release();
        }
        await team.click();
        await pane.getByText("Include subteams").click();
        await page.route(
          "**/assets/tree-*.js",
          async (route) => {
            await new Promise((resolve) => setTimeout(resolve, 2000));
            await route.continue();
          },
          { times: 1 },
        );
      }
      await older.click({ noWaitAfter: true });
      await expect(messages).toHaveText(["First copy", "Unrelated copy", "Replacement copy", "Answer to lead"]);
      await expect(pane.getByText("Exclude subteams")).toBeVisible();
      if (enabled) await expect(page.locator("#position-detail")).toBeFocused();
      await page.getByRole("link", { name: "Back to teams" }).click();
      if (enabled) {
        await expect(team).toBeFocused();
        // The URL still points to the team, but browser Back must restore
        // the workspace link used for this later navigation.
        const all = page.locator("#workspace-history");
        await all.click();
        await expect(page.locator("#position-detail")).toBeFocused();
        await page.goBack();
        await expect(all).toBeFocused();
        await team.click();
        await expect(page.locator("#position-detail")).toBeFocused();
        await page.goBack();
        await expect(team).toBeFocused();
      }
      await team.click();
      await remove();
      await expect(page.getByRole("link", { name: "Menu", exact: true })).toBeHidden();
      await expect(page.getByRole("link", { name: "Back to teams" })).toBeVisible();
      await page.setViewportSize({ width: 1366, height: 768 });
      await page.getByRole("link", { name: "Refresh" }).click();
      await page.setViewportSize({ width: 320, height: 640 });
      await expect(page.getByRole("status")).toHaveText("Conversation no longer available");
      await expect(pane).toHaveCount(0);
    });
  });
}

test("a tall position header leaves keyboard focus in view at double text", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 760 });
  await page.route("**/gallery.css", async (route) => {
    const response = await route.fetch();
    return route.fulfill({
      response,
      body: `${await response.text()}\n:root{--text-size:32px;--text-small:26px;--heading-1:34px;--heading-2:32px}`,
    });
  });
  await page.goto("/gallery/teams?workspace=shop&with=me&topology=publishing&position=desk-9");
  const actions = page.locator(".tree-history article summary");
  await expect(page.locator("body")).toHaveCSS("font-size", "32px");
  await actions.last().focus();
  await page.keyboard.press("Shift+Tab");
  await expect(actions.first()).toBeFocused();
  await expect
    .poll(() =>
      actions.first().evaluate((node) => {
        const rect = node.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return node.contains(hit);
      }),
    )
    .toBe(true);
});
