import { expect, test } from "@playwright/test";
import { webCommand } from "./web-command.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });
const origin = "http://127.0.0.1:4174";
const owner = "Owner browser-test-only-synthetic-owner-12345";

for (const enabled of [true, false])
  test.describe(enabled ? "enhanced tree" : "plain tree", () => {
    test.use({ javaScriptEnabled: enabled, viewport: { width: 320, height: 760 } });
    test("opens the last current and retired positions and returns to the same team", async ({ page }) => {
      test.setTimeout(120000);
      const workspace = `tree-${crypto.randomUUID()}`;
      const topology = "build";
      async function call<T>(op: string, body: object, authorization = owner) {
        const response = await fetch(`${origin}/w/${workspace}/v1/${op}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "politburo-charter": "reads",
            ...(authorization ? { authorization } : {}),
          },
          body: JSON.stringify(body),
        });
        if (!response.ok) throw new Error(`Fixture ${op} failed (${response.status})`);
        const answer: { result: T } = await response.json();
        return answer.result;
      }
      const longest = "a".repeat(64);
      const teams = {
        design: { teams: { printing: { [longest]: { role: "worker", count: 40 } } } },
        review: { editors: { role: "worker", up_to: 4 } },
      };
      const applied = await call<{ positions: { key: string; id: string }[] }>("apply_topology", {
        commandId: "first",
        baseVersion: 0,
        topology,
        document: { topology, teams: { ...teams, archive: { retiring: { role: "worker" } } } },
      });
      const position = applied.positions.find((p) => p.key === "archive/retiring")?.id;
      if (!position) throw new Error("Missing example");
      const issued = await call<{ code: string }>("issue_enrolment_code", { commandId: "issue", topology, position });
      await call("report_in", { commandId: "join", code: issued.code }, "");
      const request = { topology, document: { topology, teams }, terminate: "removed" };
      const plan = await call<{ hash: string }>("plan_topology", request);
      await call("apply_topology", { ...request, commandId: "remove", baseVersion: 1, planHash: plan.hash });
      const path = await webCommand(origin, owner.slice(6));
      await page.route(`${origin}/open-inbox`, (route) => route.fulfill({ status: 302, headers: { location: path } }));
      await page.goto(`${origin}/open-inbox`).catch(() => {
        throw new Error("Could not sign in");
      });
      await page.getByRole("button", { name: "Continue" }).click();
      await page.route("**/assets/*.css", async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          body: `${await response.text()}\n:root{--text-size:32px;--text-small:26px;--heading-1:34px;--heading-2:32px}`,
        });
      });
      const styled = () => expect(page.locator("body")).toHaveCSS("font-size", "32px");
      await page.goto(`${origin}/workspaces?workspace=${workspace}`);
      await styled();
      await page.getByRole("link", { name: "Menu", exact: true }).click();
      await page.getByRole("link", { name: workspace, exact: true }).click();
      const list = page.locator(".workspace-tree nav");
      await expect(list).toBeVisible();
      await page.getByRole("link", { name: "Close menu" }).click();
      await expect(page).toHaveURL(`${origin}/workspaces?workspace=${workspace}`);
      await expect(page.locator(".mail-list")).toBeVisible();
      await page.getByRole("link", { name: "Menu", exact: true }).click();
      // Hold the first module until a plain link has already taken us away.
      async function holdModule() {
        const requested = Promise.withResolvers<void>();
        const gate = Promise.withResolvers<void>();
        await page.route(
          "**/assets/*.js",
          async (route) => {
            requested.resolve();
            await gate.promise;
            await route.continue();
          },
          { times: 1 },
        );
        return { requested: requested.promise, release: gate.resolve };
      }
      const first = enabled && (await holdModule());
      await page.getByRole("link", { name: workspace, exact: true }).click();
      await expect(list).toBeVisible();
      await styled();
      await expect(list.getByText("Group · editors")).toBeVisible();
      await expect(list.getByText(/0 of 4 occupied/)).toBeVisible();
      const links = list.locator(".position-link");
      await expect(links).toHaveCount(41);
      const retired = list.locator("summary").filter({ hasText: "Retired positions (1)" });
      const fits = async () => {
        await styled();
        await expect
          .poll(() =>
            page
              .locator(".workspace-tree, .workspace-tree nav, #position-detail")
              .evaluateAll((nodes) => nodes.length === 3 && nodes.every((n) => n.scrollWidth <= n.clientWidth + 1)),
          )
          .toBe(true);
      };
      await fits();
      if (first) {
        const openEarly = async (held: Awaited<ReturnType<typeof holdModule>>) => {
          await held.requested;
          const early = links.nth(39);
          await early.focus();
          await page.keyboard.press("Enter");
          await expect(page.locator("#position-detail")).toBeVisible();
          held.release();
          await page.goBack();
          await expect(early).toBeFocused();
        };
        await openEarly(first);
        // A previous enhanced visit left a different row in this history entry.
        await links.nth(20).click();
        await expect(page.locator("#position-detail")).toBeVisible();
        await page.waitForLoadState("load");
        const second = await holdModule();
        await page.goBack({ waitUntil: "commit" });
        await openEarly(second);
      }
      for (const i of [39, 40]) {
        // Plain links work immediately. Remembering the row for Back needs the tree module.
        if (enabled) await page.waitForLoadState("load");
        if (i === 40) await retired.click();
        const row = links.nth(i);
        await row.focus();
        const id = await row.getAttribute("id");
        await page.keyboard.press("Enter");
        if (enabled) await page.waitForURL((url) => url.searchParams.get("with") === "me");
        await page.getByRole("link", { name: "Position details", exact: true }).click();
        const panel = page.getByRole("dialog", { name: "Position details" });
        if (enabled) {
          await expect(panel).toBeVisible();
          await expect(panel).toContainText(i === 40 ? "Retired in version 2" : longest);
          expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
          if (i === 40) {
            const held = await holdModule();
            try {
              await page.reload({ waitUntil: "commit" });
              await held.requested;
              await expect(page.locator("#position-detail > article h2")).toBeVisible();
              await page.goBack({ waitUntil: "commit" });
              await expect(page).toHaveURL(/with=me/);
            } finally {
              held.release();
            }
            await expect(page.locator(".tree-history")).toBeVisible();
            await expect(page.locator("#position-detail > article")).toHaveCount(0);
            // The returning history can paint before the module handles the details link.
            await page.waitForLoadState("load");
            await page.getByRole("link", { name: "Position details", exact: true }).click();
            await expect(panel).toBeVisible();
          }
          await page.reload();
        }
        await expect(panel).toHaveCount(0);
        const detail = page.locator("#position-detail");
        await expect(detail).toBeVisible();
        await expect(detail).toContainText(i === 40 ? "Retired in version 2" : longest);
        if (i === 39) {
          await expect(detail.locator(".position-meta")).toHaveText("build / design/printing");
          expect((await detail.textContent())?.split(longest)).toHaveLength(2);
        }
        await expect(detail.locator("dt").nth(0)).toHaveText("Role");
        await expect(detail.locator("dt").nth(1)).toHaveText("Last heard");
        await fits();
        await page.setViewportSize({ width: 1366, height: 768 });
        await expect(list).toBeVisible();
        await expect(list.locator("[aria-current]")).toHaveAttribute("id", id ?? "");
        if (enabled) await expect(row).toBeInViewport();
        await list.getByText("Skip to details").focus();
        await page.keyboard.press("Enter");
        await expect(detail).toBeFocused();
        await page.goBack();
        await fits();
        await page.setViewportSize({ width: 320, height: 760 });
        await expect(detail).toBeVisible();
        await page.goBack();
        await expect(page.locator(".tree-history")).toBeVisible();
        await page.goBack();
        await fits();
        await expect(list).toBeVisible();
        if (enabled) await expect(row).toBeFocused();
      }
      if (enabled) {
        const current = links.nth(39);
        const team = list.locator('details[data-branch="build/design/printing"]');
        await current.focus();
        await team.evaluate((node) => node.removeAttribute("open"));
        await expect(team.locator("summary")).toBeFocused();
        await page.keyboard.press("Enter");
        await current.click();
        await fits();
        await expect(page.locator("#position-detail")).toBeVisible();
        await page.setViewportSize({ width: 1366, height: 768 });
        await page.waitForLoadState("load");
        await team.locator("summary .tree-chevron").click();
        await expect(current).toBeHidden();
        await page.setViewportSize({ width: 320, height: 760 });
        await expect(page.getByRole("link", { name: "Menu", exact: true })).toBeHidden();
        await expect(page.getByRole("link", { name: "Back to teams" })).toBeVisible();
        await page.setViewportSize({ width: 1366, height: 768 });
        await page.getByRole("link", { name: "Refresh" }).click();
        await expect(current).toBeFocused();
        await page.setViewportSize({ width: 320, height: 760 });
        await page.reload();
        await fits();
        await expect(page.locator("#position-detail")).toBeFocused();
        await page.setViewportSize({ width: 1366, height: 768 });
        await expect(current).toHaveAttribute("aria-current", "page");
        await expect(current).toBeInViewport();
        await page.setViewportSize({ width: 320, height: 760 });
        const changed = {
          ...request,
          document: {
            topology,
            teams: { ...teams, design: { teams: { printing: { replacement: { role: "worker" } } } } },
          },
        };
        const next = await call<{ hash: string }>("plan_topology", changed);
        await call("apply_topology", { ...changed, commandId: "replace", baseVersion: 2, planHash: next.hash });
        await expect(page.getByRole("link", { name: "Menu", exact: true })).toBeHidden();
        await expect(page.getByRole("link", { name: "Back to teams" })).toBeVisible();
        await page.setViewportSize({ width: 1366, height: 768 });
        await page.getByRole("link", { name: "Refresh" }).click();
        await fits();
        await expect(page.getByText("Position no longer available")).toBeVisible();
        await expect(list.locator("[aria-current]")).toHaveCount(0);
        await expect(team.locator("summary")).toBeFocused();
      }
      await page.getByRole("link", { name: "Inbox", exact: true }).click();
      await styled();
      await expect(page.getByRole("heading", { name: "Inbox", exact: true })).toBeVisible();
    });
  });
