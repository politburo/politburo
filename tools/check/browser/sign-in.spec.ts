import { expect, test } from "@playwright/test";

test.use({ trace: "off", screenshot: "off", video: "off" });
const origin = "http://127.0.0.1:4174";
const authorization = "Owner browser-test-only-synthetic-owner-12345";

async function issue() {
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
  return issued.path;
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
          const path = await issue();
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
        await expect(tab.getByText("Signed in as browser-test")).toBeVisible();
      }
    });

    test("Continue submits only to this origin and leaves a clean address", async ({ page }) => {
      // Keep the generated URL out of Playwright's navigation steps and errors.
      const path = await issue();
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
