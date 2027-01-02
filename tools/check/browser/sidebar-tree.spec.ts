import { expect, test } from "@playwright/test";

test("Find temporarily opens matches without a request and restores folded branches", async ({ page }) => {
  await page.goto("/gallery/teams");
  const editorial = page.locator('details[data-branch="publishing/editorial"]');
  const toggle = editorial.locator(":scope > summary");
  await toggle.locator(".tree-chevron").click();
  await expect(toggle).toContainText("proofreader");
  await expect(page.locator("#position-proofreader")).toBeHidden();
  const find = page.getByRole("searchbox", { name: "Find in shop" });
  let requests = 0;
  page.on("request", () => requests++);
  await find.fill("PrOoF");
  await expect(page.locator("#position-proofreader")).toBeVisible();
  await expect(page.locator("#position-desk")).toBeHidden();
  await expect(page.locator("#position-former-proofreader")).toBeVisible();
  await find.fill("nonexistent");
  await expect(page.getByText("No matches")).toBeVisible();
  await find.press("Escape");
  await expect(find).toHaveValue("");
  await expect(page.locator("#position-proofreader")).toBeHidden();
  await expect(page.locator("#position-fig")).toBeVisible();
  await expect(page.locator("#position-former-proofreader")).toBeHidden();
  expect(requests).toBe(0);
});

test("rows open conversations separately from disclosure at both sizes", async ({ page }) => {
  await page.goto("/gallery/teams");
  for (const [width, height] of [
    [390, 44],
    [1366, 32],
  ] as const) {
    await page.setViewportSize({ width, height: 844 });
    const row = page.locator("#position-proofreader");
    await expect(row).toHaveCSS("height", `${height}px`);
    await expect(row.locator(".mail-avatar")).toHaveCSS("width", "22px");
    const name = page.locator("#position-proofreader");
    await expect(name).toHaveAttribute("href", /with=me.*position=proofreader/);
    await expect(name).toContainText("1h");
    await expect(page.locator("#position-fig")).toContainText("Lapsed");
    await expect(page.locator("#position-fig")).toHaveAccessibleName(/Not listening/);
    await expect(page.locator("#sidebar .frame-inbox")).toHaveCSS("height", `${height}px`);
  }
  await page.goto("/gallery/inbox/filled");
  const inbox = page.locator("#sidebar .frame-inbox");
  await expect(inbox).toHaveCSS("height", "32px");
  expect(
    await inbox.evaluate(
      (n) => getComputedStyle(n).color === getComputedStyle(n.closest("aside") ?? document.body).color,
    ),
  ).toBe(true);
  const find = page.getByRole("searchbox", { name: "Find a workspace" });
  await find.fill("nonexistent");
  await expect(page.locator(".mail-teams a:visible")).toHaveCount(0);
  await find.fill("");
  await expect(page.locator(".mail-teams a").first()).toBeVisible();
});

test("a live change to the workspace links keeps the active filter", async ({ page }) => {
  await page.goto("/gallery/inbox/filled");
  await page.locator("#menu").click();
  const find = page.getByRole("searchbox", { name: "Find a workspace" });
  await find.fill("shop");
  const list = page.locator(".mail-teams");
  await list.evaluate((nav) => {
    const next = document.createElement("a");
    next.textContent = "bindery";
    nav.append(next);
  });
  await expect(list.getByText("bindery")).toBeHidden();
  await find.fill("bind");
  await expect(list.getByText("bindery")).toBeVisible();
  await list.getByText("bindery").evaluate((link) => link.remove());
  await expect(page.getByText("No matches", { exact: true })).toBeVisible();
});

test("the last position and the warning fit with doubled text", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/gallery/teams");
  await page.evaluate(() => {
    for (const property of ["--text-size", "--text-small", "--heading-1", "--heading-2"])
      document.documentElement.style.setProperty(property, "32px");
  });
  const nav = page.locator(".workspace-tree nav");
  await expect(nav).toHaveCSS("font-size", "32px");
  for (const name of ["fig", "desk-9", "proofreader"]) {
    const link = page.locator(`#position-${name}`);
    await link.focus();
    await expect(link).toBeInViewport();
    expect(await nav.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  }
});

test.describe("ordinary tree links", () => {
  test.use({ javaScriptEnabled: false });
  test("keeps name, avatar and chevron usable before script", async ({ page }) => {
    await page.goto("/gallery/teams");
    await expect(page.getByRole("searchbox")).toHaveCount(0);
    const summary = page.locator('[data-branch="publishing/editorial"] > summary');
    await summary.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#position-proofreader")).toBeHidden();
    await page.keyboard.press("Enter");
    await expect(page.locator("#position-proofreader")).toHaveAttribute("href", /with=me.*position=proofreader/);
    await expect(page.locator("#position-proofreader")).toHaveAttribute(
      "href",
      "/workspaces/tree?workspace=shop&with=me&topology=publishing&position=proofreader",
    );
  });
});

test("one full-width position opens With me, with listening independent of presence", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto("/gallery/teams?with=me&topology=publishing&position=proofreader");
  const row = page.locator("#position-proofreader");
  await expect(row).toHaveAttribute("href", /with=me/);
  await expect(row).toHaveAttribute("aria-current", "page");
  await expect(row.locator(".tree-dot")).toHaveCSS("border-top-color", "rgb(189, 50, 8)");
  await expect(page.locator("#position-press .tree-dot")).toHaveCSS("border-top-color", "rgb(189, 50, 8)");
  await expect(page.locator("#position-desk .tree-dot")).toHaveCSS("background-color", "rgb(22, 163, 95)");
  await expect(page.locator("#position-former-proofreader .tree-dot")).toHaveCount(0);
  await expect(page.locator(".tree-back")).toBeHidden();
  await expect(page.locator("footer").getByRole("link", { name: "Refresh" })).toBeVisible();
  const x = async (selector: string) => page.locator(selector).evaluate((el) => el.getBoundingClientRect().left);
  expect((await x("#position-cover .mail-avatar")) - (await x("#position-desk .mail-avatar"))).toBe(14);
  expect(await x("#position-cover")).toBe(await x("#workspace-history"));
  expect(await row.evaluate((el) => el.clientWidth)).toBe(
    await page.locator("#workspace-history").evaluate((el) => el.clientWidth),
  );
});

test("Find stands out and group names align with team names at the same depth", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/gallery/teams");
  const find = page.getByRole("searchbox");
  await expect(find).toHaveCSS("background-color", "rgb(233, 234, 236)");
  for (const width of [390, 1366]) {
    await page.setViewportSize({ width, height: 844 });
    const name = page.locator('[id="scope-publishing/editorial/printing"]');
    const start = await name.evaluate(
      (el) => el.getBoundingClientRect().left + parseFloat(getComputedStyle(el).paddingLeft),
    );
    const group = page.locator(".position-group > div > span:first-child").filter({ hasText: "editors" });
    expect(await group.evaluate((el) => el.getBoundingClientRect().left)).toBe(start);
  }
});

test("position details open over With me and return focus without a request", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto("/gallery/teams?with=me&topology=publishing&position=proofreader");
  const original = page.url();
  const info = page.getByRole("link", { name: "Position details" });
  const panel = page.getByRole("dialog", { name: "Position details" });
  const close = panel.getByRole("button", { name: "Close" });
  const requests: string[] = [];
  page.on("request", (r) => requests.push(r.method()));
  await info.focus();
  await page.keyboard.press("Enter");
  await expect(panel).toBeVisible();
  await expect(close).toBeFocused();
  await expect(panel).toContainText("Not listening · last heard 1 h ago");
  await expect(panel).toContainText("2 unread for 1 h");
  await expect(panel).toContainText("It has never asked for mail.");
  await expect(panel.locator(".position-attention p")).toHaveCSS("color", "rgb(21, 23, 28)");
  await expect(panel.locator("dt")).toHaveText([
    "Role",
    "Last heard",
    "Last asked",
    "Unread",
    "Generation",
    "Position ID",
  ]);
  await expect(page).toHaveURL(/workspaces\/tree\?workspace=shop&position=proofreader$/);
  await expect(panel).toHaveCSS("position", "fixed");
  await expect.poll(() => panel.boundingBox()).toMatchObject({ x: 986, y: 0, width: 380, height: 768 });
  await panel.getByRole("heading").hover();
  await page.mouse.down();
  await page.mouse.move(950, 145, { steps: 5 });
  await page.mouse.up();
  // A drag that ends outside must leave the facts available for selection.
  await panel.getByText("Role", { exact: true }).click();
  await expect(panel).toBeVisible();
  await page.mouse.click(100, 200);
  await expect(info).toBeFocused();
  await info.click();
  await page.keyboard.press("Escape");
  await expect(info).toBeFocused();
  await expect(page).toHaveURL(original);
  await page.goForward();
  await expect(close).toBeFocused();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(panel).toHaveCSS("width", "390px");
  await expect
    .poll(async () => {
      const box = await panel.boundingBox();
      return box && box.width === 390 && box.height <= 844 * 0.86 + 1 && Math.round(box.y + box.height) === 844;
    })
    .toBe(true);
  await close.click();
  await expect(info).toBeFocused();
  await info.click();
  await page.goBack();
  await expect(info).toBeFocused();
  await expect(page).toHaveURL(original);
  expect(requests).toEqual([]);
});
