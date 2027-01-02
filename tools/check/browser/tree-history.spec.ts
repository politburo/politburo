import { expect, test } from "@playwright/test";
import { webCommand } from "./web-command.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });
const origin = "http://127.0.0.1:4174";
const owner = "Owner browser-test-only-synthetic-owner-12345";

async function fixture(workspace: string) {
  async function call<T>(operation: string, body: Record<string, unknown>, authorization = owner) {
    const response = await fetch(`${origin}/w/${workspace}/v1/${operation}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
      body: JSON.stringify(body),
    });
    if (response.status !== 200) throw new Error(`Example ${operation} refused (${response.status})`);
    const answer: { result: T } = await response.json();
    return answer.result;
  }
  const topology = "build";
  const applied = await call<{ positions: { id: string; key: string }[] }>("apply_topology", {
    commandId: "apply",
    topology,
    baseVersion: 0,
    document: {
      topology,
      teams: {
        app: { lead: { role: "lead" }, teams: { press: { editor: { role: "lead" } } } },
      },
    },
  });
  const position = applied.positions.find((item) => item.key === "app/lead")?.id;
  if (!position) throw new Error("Missing lead");
  async function join(id: string | undefined, label: string) {
    const issued = await call<{ code: string }>("issue_enrolment_code", {
      commandId: `issue-${label}`,
      topology,
      position: id,
    });
    return call<{ token: string }>("report_in", { code: issued.code, commandId: `join-${label}` }, "");
  }
  const original = await join(position, "first");
  async function send(body: string, session = original) {
    await call(
      "send",
      {
        commandId: body.split(" ")[0],
        topology,
        kind: "inform",
        to: { kind: "person_role", role: "owner" },
        body,
        reference: "urn:sample",
      },
      `Bearer ${session.token}`,
    );
  }
  await send("First copy");
  const other = applied.positions.find((item) => item.key === "app/press/editor")?.id;
  await send("Unrelated copy", await join(other, "other"));
  const next = await join(position, "next");
  await send("Replacement copy", next);
  return {
    position,
    fill: async () => {
      for (let i = 1; i <= 50; i++) await send(`Note-${i} ${i === 50 ? "a".repeat(2048) : "proof"}`, next);
    },
    remove: async () => {
      const request = {
        topology,
        document: { topology, teams: { other: { lead: { role: "lead" } } } },
        terminate: "removed",
      };
      const plan = await call<{ hash: string }>("plan_topology", request);
      await call("apply_topology", { ...request, commandId: "remove", baseVersion: 1, planHash: plan.hash });
    },
    answer: () =>
      call("send", {
        commandId: "answer",
        topology,
        kind: "inform",
        to: { kind: "position", position },
        body: "Answer to lead",
      }),
  };
}

for (const enabled of [true, false]) {
  test.describe(enabled ? "with script" : "without script", () => {
    test.use({ javaScriptEnabled: enabled });
    test("reads personal mail at exact and nested scopes without receiving it", async ({ page }) => {
      const workspace = `sample-${crypto.randomUUID()}`;
      test.setTimeout(120000);
      const { position, answer, fill, remove } = await fixture(workspace);
      await answer();
      const path = await webCommand(origin, owner.slice(6));
      await page.route(`${origin}/open-inbox`, (route) => route.fulfill({ status: 302, headers: { location: path } }));
      await page.goto(`${origin}/open-inbox`).catch(() => {
        throw new Error("Example sign-in failed");
      });
      await page.getByRole("button", { name: "Continue" }).click();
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
      const messages = pane.locator(".bubble .body");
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
      await page.getByText("Refresh", { exact: true }).click();
      await expect(pane.getByText("Exclude subteams")).toBeVisible();
      await fits();
      await page.setViewportSize({ width: 1366, height: 768 });
      await expect(team).toHaveAttribute("aria-current", "page");
      await page.locator(`#position-${position}`).click();
      await page.locator("#position-detail").getByText("With me", { exact: true }).click();
      await expect(messages).toHaveText(["First copy", "Replacement copy", "Answer to lead"]);
      if (enabled) await expect(page.locator(`#position-${position}`)).toBeFocused();
      await page.setViewportSize({ width: 320, height: 640 });
      await expect(pane).toContainText(position);
      await expect(pane.locator("article strong").filter({ hasText: "New" })).toHaveCount(2);
      await fits();
      await page.getByText("Back to teams").click();
      if (enabled) await expect(page.locator(`#position-${position}`)).toBeFocused();
      await page.locator("#workspace-history").click();
      await expect(messages).toHaveCount(4);
      await expect(pane.locator("article strong").filter({ hasText: "New" })).toHaveCount(3);
      await expect(pane.locator("form")).toHaveCount(0);
      await page.getByText("Back to teams").click();
      await fill();
      await team.click();
      await pane.getByText("Include subteams").click();
      await expect(messages).toHaveCount(50);
      await expect(messages.first()).toHaveText("Note-1 proof");
      await fits();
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
          await page.getByText("Back to teams").click({ noWaitAfter: true });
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
      await page.getByText("Back to teams").click();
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
      await page.getByText("Refresh", { exact: true }).click();
      await expect(page.getByRole("status")).toHaveText("Conversation no longer available");
      await expect(pane).toHaveCount(0);
    });
  });
}
