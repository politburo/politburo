import { expect, test } from "@playwright/test";
import { enter, fixture, origin } from "./tree-fixture.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });

for (const enabled of [true, false]) {
  test.describe(enabled ? "with script" : "without script", () => {
    test.use({ javaScriptEnabled: enabled });
    test("writes below latest history without receiving mail or following a replacement", async ({ page }) => {
      test.setTimeout(90000);
      const workspace = `sample-${crypto.randomUUID()}`;
      const { position, replace } = await fixture(workspace);
      await enter(page);
      const latest = `${origin}/workspaces/tree?workspace=${workspace}&with=me&topology=build&position=${position}`;
      await page.goto(latest);
      const composer = page.locator("[data-tree-send]");
      const body = composer.locator("textarea");
      const send = composer.getByRole("button", { name: "Send message" });
      const unread = page.locator(".tree-history article strong").filter({ hasText: "New" });
      await expect(unread).toHaveCount(2);
      await expect(composer).toContainText("Only session 2");
      await expect(composer.getByLabel("Inform", { exact: true })).toBeChecked();
      await body.fill("Keep this draft");
      await composer.getByText("Write to the position instead").click();
      await expect(body).toHaveValue("");
      await expect(composer).toContainText("A later holder");
      await composer.getByText("Back to current session").click();
      await expect(body).toHaveValue(enabled ? "Keep this draft" : "");
      await body.fill("For session two");
      await send.click();
      await expect(composer).toContainText("Message sent.");
      await expect(unread).toHaveCount(2);
      await expect(page.locator(".thread .bubble .body").filter({ hasText: "For session two" })).toHaveCount(1);
      await page.goto(latest);
      await expect(body).toHaveValue("");
      await body.fill("Do not redirect");
      await replace();
      await send.click();
      await expect(composer).toContainText("Choose again");
      await expect(composer).toContainText("Do not redirect");
      await expect(page.locator(".thread")).not.toContainText("Do not redirect");
      await page.goto(latest);
      await expect(composer).toContainText("Only session 3");
      await expect(body).toHaveValue("");
    });
  });
}
