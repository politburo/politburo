import { expect, test } from "@playwright/test";
import { webCommand } from "./web-command.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });
const origin = "http://127.0.0.1:4174";
const authorization = "Owner browser-test-only-synthetic-owner-12345";

async function setup(path: string, body: unknown): Promise<unknown> {
  const response = await fetch(origin + path, {
    method: "POST",
    redirect: "error",
    headers: { authorization, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  return response.json();
}

async function guest() {
  const answer = await setup("/d/v1/add_person", { name: "Guest", commandId: "browser-guest" });
  if (!answer || typeof answer !== "object" || !("result" in answer)) throw new Error("Missing person");
  const result = answer.result;
  if (
    !result ||
    typeof result !== "object" ||
    !("person" in result) ||
    typeof result.person !== "string" ||
    !("token" in result) ||
    typeof result.token !== "string"
  )
    throw new Error("Missing person token");
  return { person: result.person, token: result.token };
}

for (const enabled of [true, false]) {
  test.describe(enabled ? "with script" : "without script", () => {
    test.use({ javaScriptEnabled: enabled });

    test("two simultaneous first visits can each Continue", async ({ context, page }) => {
      const tabs = [page, await context.newPage()];
      // Get both real Worker responses before delivering either cookie.
      // A slow test runner cannot turn this into two sequential previews.
      await Promise.all(
        tabs.map(async (tab) => {
          const path = await webCommand(origin, authorization.slice(6));
          const response = await fetch(origin + path).catch(() => {
            throw new Error("Preview failed");
          });
          expect(response.status).toBe(200);
          const body = await response.text();
          await tab.route(`${origin}/open-test-link`, (route) =>
            route.fulfill({
              headers: {
                "content-type": "text/html",
                "set-cookie": response.headers.get("set-cookie") ?? "",
                "referrer-policy": "strict-origin",
              },
              body,
            }),
          );
        }),
      );
      await Promise.all(tabs.map((tab) => tab.goto(`${origin}/open-test-link`)));
      for (const tab of tabs) {
        await tab.getByRole("button", { name: "Continue" }).click();
        if ((tab.viewportSize()?.width ?? 0) <= 760) await tab.locator("#menu").click();
        await tab.getByLabel("Help", { exact: true }).click();
        await expect(tab.getByText("Signed in as browser-test")).toBeVisible();
      }
    });

    test("Continue submits only to this origin and leaves a clean address", async ({ page }) => {
      await setup("/w/browser-scope/v1/apply_topology", {
        commandId: "browser-topology",
        topology: "build",
        baseVersion: 0,
        document: { topology: "build", teams: { payments: { lead: { role: "lead" } } } },
      });
      const viewer = await guest();
      const credentials = [authorization.slice(6), viewer.token];
      const exposure: Promise<boolean>[] = [];
      page.on("request", (request) => {
        exposure.push(
          request.allHeaders().then((headers) => {
            const fields = [request.url(), request.postData() ?? "", ...Object.values(headers)];
            return fields.some((field) => credentials.some((secret) => field.includes(secret)));
          }),
        );
      });
      // Keep the generated URL out of Playwright's navigation steps and errors.
      let path = await webCommand(origin, authorization.slice(6));
      await page.route(`${origin}/open-test-link`, (route) =>
        route.fulfill({ status: 302, headers: { location: path } }),
      );
      const open = async () => {
        try {
          await page.goto(`${origin}/open-test-link`);
        } catch {
          throw new Error("Could not open test sign-in page");
        }
      };
      await open();
      // Model the browser dropping the five-minute cookie while Continue is open.
      await page.context().clearCookies({ name: /^__Host-politburo-pre-/ });
      const refused = page.waitForResponse((r) => r.request().method() === "POST");
      await page.getByRole("button", { name: "Continue" }).click();
      expect((await refused).status()).toBe(403);
      await expect(page.getByRole("heading", { name: "Open a new link" })).toBeVisible();
      await expect(page.getByText("politburo web", { exact: true })).toBeVisible();
      path = await webCommand(origin, authorization.slice(6));
      await open();
      expect((await page.content()).includes(authorization.slice(6))).toBe(false);
      await page.evaluate(() => sessionStorage.setItem("draft", "pending"));
      const post = page.waitForRequest((r) => r.method() === "POST");
      await page.getByRole("button", { name: "Continue" }).click();
      const submitted = await post;
      expect(submitted.url() === `${origin}/sign-in`).toBe(true);
      expect(submitted.headers().origin === origin).toBe(true);
      expect(submitted.headers().referer === `${origin}/`).toBe(true);
      await expect.poll(() => page.url() === `${origin}/workspaces`).toBe(true);
      if ((page.viewportSize()?.width ?? 0) <= 760) await page.locator("#menu").click();
      await page.getByLabel("Help", { exact: true }).click();
      await expect(page.getByText("Signed in as browser-test")).toBeVisible();
      if ((page.viewportSize()?.width ?? 0) <= 760) await page.locator(".frame-brand a").click();
      await page.getByLabel("Filters", { exact: true }).click();
      await expect(page.getByRole("option", { name: "browser-scope" })).toHaveCount(1);
      // Access may settle between assertions. Check one DOM snapshot on each poll.
      await expect
        .poll(() =>
          page.evaluate(() => {
            const coverage = document.querySelector(".coverage");
            if (!(coverage instanceof HTMLElement)) return false;
            if (!coverage.hidden)
              return (
                coverage.getClientRects().length > 0 &&
                /Couldn’t reach|Some workspaces haven’t answered/.test(coverage.textContent ?? "")
              );
            const row = document.querySelector(".mail-row, .mail-empty");
            return (
              document.querySelector(".frame-count")?.getAttribute("title") === "Unread" &&
              !!row?.getClientRects().length
            );
          }),
        )
        .toBe(true);
      expect(await page.evaluate(() => sessionStorage.getItem("draft"))).toBeNull();
      await open();
      await page.getByRole("button", { name: "Continue" }).click();
      await expect(page.getByRole("heading", { name: "Open a new link" })).toBeVisible();
      path = await webCommand(origin, viewer.token);
      await open();
      expect((await page.content()).includes(viewer.token)).toBe(false);
      await page.evaluate(() => sessionStorage.setItem("draft", "before-switch"));
      await page.getByRole("button", { name: "Continue" }).click();
      await expect.poll(() => page.url() === `${origin}/workspaces`).toBe(true);
      if ((page.viewportSize()?.width ?? 0) <= 760) await page.locator("#menu").click();
      await page.getByLabel("Help", { exact: true }).click();
      await expect(page.getByText(`Signed in as ${viewer.person}`)).toBeVisible();
      expect(await page.evaluate(() => sessionStorage.getItem("draft"))).toBeNull();
      expect((await page.content()).includes("browser-scope")).toBe(false);
      expect((await Promise.all(exposure)).some(Boolean)).toBe(false);
    });
  });
}
