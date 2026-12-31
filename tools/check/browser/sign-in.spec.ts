import { expect, test } from "@playwright/test";

test.use({ trace: "off", screenshot: "off", video: "off" });
const origin = "http://127.0.0.1:4174";
const authorization = "Owner browser-test-only-synthetic-owner-12345";

for (const enabled of [true, false]) {
  test.describe(enabled ? "with script" : "without script", () => {
    test.use({ javaScriptEnabled: enabled });

    test("Continue submits only to this origin and leaves a clean address", async ({ page }) => {
      // Keep the generated URL out of Playwright's navigation steps and errors.
      const response = await fetch(`${origin}/sign-in/link`, { method: "POST", headers: { authorization } });
      expect(response.status).toBe(200);
      const issued: unknown = await response.json();
      if (
        !issued ||
        typeof issued !== "object" ||
        !("path" in issued) ||
        typeof issued.path !== "string" ||
        !issued.path.startsWith("/sign-in?token=")
      )
        throw new Error("Missing test link");
      const path = issued.path;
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
      expect((await page.content()).includes(authorization.slice(6))).toBe(false);
      await page.evaluate(() => sessionStorage.setItem("draft", "pending"));
      const post = page.waitForRequest((r) => r.method() === "POST");
      await page.getByRole("button", { name: "Continue" }).click();
      const submitted = await post;
      expect(submitted.url() === `${origin}/sign-in`).toBe(true);
      expect(submitted.headers().origin === origin).toBe(true);
      expect(submitted.headers().referer === `${origin}/`).toBe(true);
      await page.waitForURL(`${origin}/workspaces`);
      await expect(page.getByText("Signed in as browser-test")).toBeVisible();
      expect(await page.evaluate(() => sessionStorage.getItem("draft"))).toBeNull();
      await open();
      await page.getByRole("button", { name: "Continue" }).click();
      await expect(page.getByRole("heading", { name: "Open a new link" })).toBeVisible();
    });
  });
}
