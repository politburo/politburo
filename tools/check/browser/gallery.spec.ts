import { expect, test } from "@playwright/test";

for (const enabled of [true, false]) {
  test.describe(enabled ? "with script" : "without script", () => {
    test.use({ javaScriptEnabled: enabled });

    test("the welcome page and both gallery themes at phone width", async ({ page }, info) => {
      const dialogs: string[] = [];
      page.on("dialog", async (dialog) => {
        dialogs.push(dialog.type());
        await dialog.dismiss();
      });
      await page.goto("/");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(
        "One team of coding agents, across labs and accounts",
      );

      // Inspect the actual document response on both visits. The theme
      // links opt out of Turbo, so even the second visit loads a page.
      for (const theme of ["light", "dark"]) {
        const path = `/gallery/${theme}`;
        const loaded = page.waitForResponse((response) => new URL(response.url()).pathname === path);
        if (theme === "light") await page.goto(path);
        else await page.getByRole("link", { name: "Dark" }).click();
        const response = await loaded;
        await page.waitForLoadState("load");
        expect(response.status()).toBe(200);
        const policy = (await response.headerValue("content-security-policy"))?.split(/;\s*/);
        expect(policy).toEqual(expect.arrayContaining(["default-src 'none'", "script-src 'self'", "style-src 'self'"]));

        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        expect(response.request().isNavigationRequest()).toBe(true);
        await expect(page.locator("html")).toHaveCSS("color-scheme", theme);
        await expect(page.locator('nav [aria-current="page"]')).toHaveAttribute("href", path);
        await expect(page.getByRole("heading", { level: 1 })).toHaveText("Component gallery");
        await expect(page.getByText("The review is complete.")).toBeVisible();
        await expect(page.locator("code")).toHaveText("pnpm check");
        expect(await page.evaluate(() => Boolean(customElements.get("turbo-frame")))).toBe(enabled);

        const bodies = page.locator(".body");
        const digits = "0123456789".repeat(6);
        const hostile = "<script>alert(1)</script>\\u202e";
        await expect(bodies.filter({ hasText: hostile })).toBeVisible();
        expect(await bodies.allTextContents()).toEqual([
          "First line\nSecond\tcolumn",
          hostile,
          digits,
          "Here are the changes.",
        ]);
        await expect(bodies.first()).toHaveCSS("white-space", "pre-wrap");
        // The page can fit while the message itself clips the text.
        const longBody = bodies.filter({ hasText: digits });
        await expect(longBody).toBeVisible();
        const size = await longBody.evaluate((body) => ({
          width: body.clientWidth,
          height: body.clientHeight,
          scrollWidth: body.scrollWidth,
          scrollHeight: body.scrollHeight,
        }));
        expect(size.scrollWidth).toBeLessThanOrEqual(size.width);
        expect(size.scrollHeight).toBeLessThanOrEqual(size.height);
        await expect(page.locator("main script")).toHaveCount(0);
        expect(dialogs).toEqual([]);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

        for (const scheme of ["http", "https"]) {
          const link = page.getByRole("link", { name: scheme.toUpperCase(), exact: true });
          await expect(link).toHaveAttribute("href", `${scheme}://example.invalid/notes`);
          await expect(link).toHaveAttribute("rel", "noopener noreferrer");
          await expect(link).toHaveAttribute("referrerpolicy", "no-referrer");
        }
        await expect(page.locator("main")).toContainText("(notes.txt)");
        await expect(page.locator('a[href="notes.txt"]')).toHaveCount(0);
        await expect(page.locator("main")).toContainText("an address that may hold a credential, not shown");
        expect(await page.content()).not.toContain("hidden@");
        await page.screenshot({ path: info.outputPath(`${theme}.png`), fullPage: true });
      }
    });
  });
}
