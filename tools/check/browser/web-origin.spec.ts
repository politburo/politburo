import { expect, test } from "@playwright/test";
import { webCommand } from "./web-command.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });
const api = "http://127.0.0.1:4175";
const web = "http://localhost:4175";

for (const enabled of [true, false]) {
  test.describe(enabled ? "with script" : "without script", () => {
    test.use({ javaScriptEnabled: enabled });
    test("the CLI opens the API link and Continue stays on the web address", async ({ page, context }) => {
      const path = await webCommand(api, "browser-test-only-synthetic-owner-12345");
      // Keep the generated query out of the navigation step and any diagnostics.
      await page.route(`${api}/open-test-link`, (route) => route.fulfill({ status: 302, headers: { location: path } }));
      try {
        await page.goto(`${api}/open-test-link`);
      } catch {
        throw new Error("Could not follow the browser link");
      }
      expect(page.url() === web + path).toBe(true);
      expect(await page.evaluate(() => document.referrer === "")).toBe(true);
      const post = page.waitForRequest((r) => r.method() === "POST");
      await page.getByRole("button", { name: "Continue" }).click();
      const submitted = await post;
      expect(submitted.url() === `${web}/sign-in`).toBe(true);
      expect(submitted.headers().origin === web).toBe(true);
      await expect.poll(() => page.url() === `${web}/workspaces`).toBe(true);
      if ((page.viewportSize()?.width ?? 0) <= 760) await page.locator("#menu").click();
      await page.getByLabel("Help", { exact: true }).click();
      await expect(page.getByText("Signed in as browser-test")).toBeVisible();
      expect((await context.cookies(api)).length).toBe(0);
      expect((await context.cookies(web)).length).toBeGreaterThan(0);
    });
  });
}
