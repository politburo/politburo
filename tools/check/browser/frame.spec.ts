import { expect, type Page, test } from "@playwright/test";

for (const javaScriptEnabled of [true, false]) {
  test.describe(`Frame with script ${javaScriptEnabled}`, () => {
    test.use({ javaScriptEnabled });
    test("the same navigation fits beside one or two panes and replaces them on a phone", async ({ page }) => {
      const requests: string[] = [];
      page.on("request", (request) => requests.push(request.url()));
      for (const path of ["/gallery/inbox/selected", "/gallery/teams?position=proofreader"]) {
        await page.setViewportSize({ width: 1366, height: 768 });
        await page.goto(path);
        const sidebar = page.locator("#sidebar");
        const inbox = path.includes("inbox");
        const pane = page.locator(inbox ? ".mail-detail" : "#position-detail");
        for (const width of [1366, 1001, 1000, 900, 761, 760, 390, 320]) {
          await page.setViewportSize({ width, height: width <= 760 ? 844 : 768 });
          if (width === 320)
            await page.evaluate(() => document.documentElement.style.setProperty("--text-size", "32px"));
          await expect(pane).toBeVisible();
          if (inbox) await expect(page.locator(".mail-list")).toBeVisible({ visible: width > 1000 });
          if (width > 760) {
            await expect(page.getByRole("link", { name: "Menu", exact: true })).toHaveCount(0);
            await expect(sidebar).toHaveCSS("width", "286px");
          } else {
            await expect(sidebar).toBeHidden();
            const before = requests.length;
            await page.getByRole("link", { name: "Menu", exact: true }).click();
            await expect(sidebar).toBeVisible();
            await expect(pane).toBeHidden();
            await page.getByRole("link", { name: "Close menu" }).click();
            await expect(pane).toBeVisible();
            await expect(page.getByRole("link", { name: "Menu", exact: true })).toBeFocused();
            expect(requests.length).toBe(before);
          }
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        }
      }
    });
  });
}

async function returnToList(page: Page) {
  await expect(page.getByRole("link", { name: "Menu", exact: true })).toHaveCount(0);
  const back = page.getByRole("link", { name: "Back to inbox" });
  await expect(back).toBeVisible();
  await page.route(
    "**/workspaces**",
    (route) => route.fulfill({ status: 303, headers: { location: "/gallery/inbox/filled" } }),
    { times: 1 },
  );
  await back.press("Enter");
  await expect(page.locator(".mail-list")).toBeVisible();
}

test("the menu has its own address and leaves mail, drafts and scroll alone", async ({ page }) => {
  await page.goto("/gallery/inbox/many");
  const list = page.locator(".mail-list");
  await list.evaluate((el) => {
    el.scrollTop = 500;
  });
  await page.getByRole("link", { name: "Menu", exact: true }).press("Enter");
  await expect(page).toHaveURL(/#sidebar$/);
  await page.goBack();
  await expect(list).toBeVisible();
  await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBe(500);
  await page.goto("/gallery/reply/write");
  const text = page.locator(".composer textarea");
  await text.fill("Save this reply");
  await returnToList(page);
  await page.getByRole("link", { name: "Menu", exact: true }).click();
  await page.getByRole("link", { name: "Close menu" }).click();
  await page.goto("/gallery/reply/write");
  for (const width of [1366, 900, 390]) {
    await page.setViewportSize({ width, height: 768 });
    await expect(text).toHaveValue("Save this reply");
  }
});

test("browser Back preserves the explicit row target or focuses the visible menu opener", async ({ page }) => {
  for (const path of ["inbox/filled", "inbox/selected", "reply/write", "teams?position=proofreader"]) {
    await page.goto(`/gallery/${path}`);
    if (path === "reply/write") await returnToList(page);
    const opener = page.getByRole("link", { name: "Menu", exact: true });
    await opener.press("Enter");
    await expect(page.locator("#sidebar")).toBeVisible();
    await page.goBack();
    if (path === "reply/write") await expect(page.locator(".mail-action:target")).toBeFocused();
    else await expect(opener).toBeFocused();
  }
});

for (const javaScriptEnabled of [true, false]) {
  test.describe(`Sidebar with script ${javaScriptEnabled}`, () => {
    test.use({ javaScriptEnabled, timezoneId: "America/Los_Angeles" });
    test("the clock, Inbox, Help and Close work on each page", async ({ page }) => {
      for (const path of ["inbox/filled", "teams?position=proofreader"]) {
        await page.goto(`/gallery/${path}`);
        await page.getByRole("link", { name: "Menu", exact: true }).click();
        const updated = page.locator("[data-updated]");
        const at = await updated.getAttribute("data-updated");
        if (!at) throw new Error("Missing view time");
        const clock = new Date(at).toLocaleTimeString("en-GB", {
          hour: "2-digit",
          minute: "2-digit",
          timeZone: javaScriptEnabled ? "America/Los_Angeles" : "UTC",
        });
        await expect(updated).toHaveText(`Updated ${clock}${javaScriptEnabled ? "" : " UTC"}`);
        await expect(page.locator(".frame-inbox svg")).toBeVisible();
        const help = page.getByLabel("Help", { exact: true });
        await expect(help).toHaveAccessibleName("Help");
        for (const control of [help, page.getByRole("link", { name: "Close menu" })]) {
          const box = await control.boundingBox();
          expect(box?.width).toBeGreaterThanOrEqual(44);
          expect(box?.height).toBeGreaterThanOrEqual(44);
        }
        await help.press("Enter");
        await expect(page.getByRole("link", { name: "Manage passkeys" })).toBeVisible();
      }
    });
  });
}

test("Menu and Close use quiet text on both pages in both themes", async ({ page }) => {
  for (const path of ["inbox/filled", "teams?position=proofreader"]) {
    await page.goto(`/gallery/${path}`);
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      const color = colorScheme === "light" ? "rgb(97, 103, 114)" : "rgb(160, 166, 177)";
      const menu = page.getByRole("link", { name: "Menu", exact: true });
      await expect(menu).toHaveCSS("color", color);
      await menu.click();
      const close = page.getByRole("link", { name: "Close menu" });
      await expect(close).toHaveCSS("color", color);
      await close.click();
    }
  }
});

test("Find keeps the list still while its module loads", async ({ page }) => {
  for (const width of [390, 1366]) {
    await page.setViewportSize({ width, height: 768 });
    const gate = Promise.withResolvers<void>();
    const requested = Promise.withResolvers<void>();
    await page.route("**/assets/*.js", async (route) => {
      requested.resolve();
      await gate.promise;
      await route.continue();
    });
    try {
      await page.goto("/gallery/teams", { waitUntil: "commit" });
      await requested.promise;
      const list = page.locator(".frame-navigation");
      await expect(list).toBeVisible();
      await expect(page.getByRole("searchbox")).toHaveCount(0);
      const first = page.locator("#workspace-history");
      await expect(page.locator("#sidebar")).toHaveCSS("display", "grid");
      const before = await first.boundingBox();
      expect(before).not.toBeNull();
      gate.resolve();
      await expect(page.getByRole("searchbox")).toBeVisible();
      await expect.poll(() => first.boundingBox()).toEqual(before);
    } finally {
      gate.resolve();
      await page.unroute("**/assets/*.js");
    }
  }
});

test.describe("Find without script", () => {
  test.use({ javaScriptEnabled: false });
  test("leaves no space for Find", async ({ page }) => {
    await page.goto("/gallery/teams");
    await expect(page.locator(".frame-tools")).toHaveCSS("display", "none");
    expect(await page.locator(".frame-tools").boundingBox()).toBeNull();
  });
});
