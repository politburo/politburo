import { expect, type Locator, test } from "@playwright/test";
import { enter, fixture, origin } from "./tree-fixture.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });

async function draftCleared(composer: Locator) {
  await expect
    .poll(() =>
      composer
        .locator(".reply-result")
        .evaluate(
          (element) => sessionStorage.getItem(`politburo.reply.${element.getAttribute("data-draft")}`) === null,
        ),
    )
    .toBe(true);
}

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
      await expect(composer).toHaveAccessibleName(/^Write to build /);
      await expect(composer.getByRole("heading")).toHaveCount(0);
      await expect(composer.locator(".reply-to strong")).toHaveAttribute("data-role-colour", /^[1-8]$/);
      await expect(composer.locator(".reply-to")).toContainText("session 2");
      await expect(composer.locator(".reply-to")).toContainText("build /");
      await expect(composer.getByLabel("Inform", { exact: true })).toBeChecked();
      await body.fill("Keep this draft");
      await composer.getByText("Write to the position instead").click();
      await expect(body).toHaveValue("");
      await expect(composer).toContainText("A later holder");
      await expect(composer.locator(".reply-to")).toContainText("position");
      await composer.getByText("Back to current session").click();
      await expect(body).toHaveValue(enabled ? "Keep this draft" : "");
      await body.fill("For session two");
      await composer.getByText("Add a reference").click();
      const reference = composer.getByLabel("Reference (optional)");
      await reference.fill("cover draft");
      const command = composer.locator('form.composer input[name="command"]');
      const original = await command.inputValue();
      await send.click();
      await expect(composer).toContainText("Enter a valid reference");
      if (enabled) await expect(reference).toBeFocused();
      await expect(body).toHaveValue("For session two");
      expect((await command.inputValue()) === original).toBe(true);
      await reference.fill("urn:cover");
      await send.click();
      await expect(composer).toContainText("Message sent.");
      if (enabled) await draftCleared(composer);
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

for (const replaced of [false, true])
  for (const committed of [false, true]) {
    test(`checks a missing answer ${committed ? "after" : "before"} commit, replacement ${replaced}`, async ({
      page,
    }) => {
      const workspace = `sample-${crypto.randomUUID()}`;
      const { position, replace } = await fixture(workspace);
      await enter(page);
      const latest = `${origin}/workspaces/tree?workspace=${workspace}&with=me&topology=build&position=${position}`;
      await page.goto(latest);
      const composer = page.locator("[data-tree-send]");
      await composer.locator("textarea").fill("One cover only");
      await page.route(
        latest,
        async (route) => {
          if (route.request().method() !== "POST") return route.continue();
          if (committed) {
            const response = await route.fetch({ maxRedirects: 0 });
            expect(response.status()).toBe(303);
          }
          await route.fulfill({ status: 503, contentType: "text/plain", body: "Lost answer" });
        },
        { times: 1 },
      );
      await composer.getByRole("button", { name: "Send message" }).click();
      await expect(page.getByText("Lost answer")).toBeVisible();
      if (replaced) await replace();
      await page.goto(latest);
      if (replaced) {
        await expect(composer.locator("textarea")).toHaveValue("");
        await expect(composer).toContainText("Only session 3");
        await expect(composer).toContainText("One cover only");
        await composer.getByRole("button", { name: "Check result for session 2" }).click();
      } else {
        const check = composer.getByRole("button", { name: "Check result" });
        await expect(check).toBeFocused();
        await check.click();
      }
      const copies = page.locator(".thread .bubble .body").filter({ hasText: "One cover only" });
      await expect(copies).toHaveCount(committed ? 1 : 0);
      if (replaced && !committed) {
        await expect(composer).toContainText("No answer recorded");
        await expect(composer).toContainText("One cover only");
        await expect(composer.getByText("Retry identical message")).toHaveCount(0);
        return;
      }
      if (!committed) await composer.getByRole("button", { name: "Retry identical message" }).click();
      await expect(composer).toContainText("Message sent.");
      await expect(copies).toHaveCount(1);
      await draftCleared(composer);
      await page.goto(latest);
      await expect(composer.locator("textarea")).toHaveValue("");
      await expect(copies).toHaveCount(1);
    });
  }

test("an Inform-only editor never relabels a restored request for work as Inform", async ({ page }) => {
  await page.addInitScript(() => {
    if (sessionStorage.getItem("politburo.reply.sample-inform")) return;
    sessionStorage.setItem(
      "politburo.reply.sample-inform",
      JSON.stringify({ id: "", kind: "direct", body: "A saved request", reference: "" }),
    );
  });
  await page.goto("/gallery/teams?workspace=shop&with=me&topology=publishing&position=proofreader&compose=inform");
  const editor = page.locator("[data-tree-send]");
  await expect(editor.locator("textarea")).toHaveValue("A saved request");
  const inform = editor.getByLabel("Inform", { exact: true });
  await expect(inform).toHaveValue("inform");
  await expect(inform).not.toBeChecked();
  await expect(editor.getByLabel("Ask for work")).toHaveCount(0);
  await editor.locator("textarea").fill("Edited before choosing");
  await expect(editor).toContainText("Choose Inform");
  await page.reload();
  await expect(editor.locator("textarea")).toHaveValue("Edited before choosing");
  await expect(inform).not.toBeChecked();
  await expect(editor).toContainText("Choose Inform");
  await inform.check();
  await expect(editor).not.toContainText("Choose Inform");
  await page.reload();
  await expect(editor.locator("textarea")).toHaveValue("Edited before choosing");
  await expect(inform).toBeChecked();
  await expect(editor).not.toContainText("Choose Inform");
});

test("restoring a submitted tree page reads the latest form without repeating the POST", async ({ page }) => {
  const workspace = `sample-${crypto.randomUUID()}`;
  const { position } = await fixture(workspace);
  await enter(page);
  const latest = `${origin}/workspaces/tree?workspace=${workspace}&with=me&topology=build&position=${position}`;
  await page.goto(latest);
  const editor = page.locator("[data-tree-send]");
  await editor.locator("textarea").fill("Check after Back");
  await editor.locator("form.composer").evaluate((form) => {
    // Hold navigation after the controller marks the form as submitting.
    form.addEventListener("submit", (event) => event.preventDefault(), { once: true });
  });
  await editor.getByRole("button", { name: "Send message" }).click();
  await expect(editor).toContainText("Waiting for a response");
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await expect(editor.getByRole("button", { name: "Check result" })).toBeFocused();
  await expect(page.locator(".thread")).not.toContainText("Check after Back");
});

test("blocked text never becomes a stored draft or a pending send", async ({ page }) => {
  const workspace = `sample-${crypto.randomUUID()}`;
  const { position } = await fixture(workspace);
  await enter(page);
  await page.goto(`${origin}/workspaces/tree?workspace=${workspace}&with=me&topology=build&position=${position}`);
  const editor = page.locator("[data-tree-send]");
  const body = editor.locator("textarea");
  await body.fill("Local draft");
  await editor.getByText("Add a reference").click();
  const reference = editor.getByLabel("Reference (optional)");
  for (const field of [body, reference]) {
    await field.evaluate((input: HTMLInputElement | HTMLTextAreaElement) => {
      input.value = `pbsi_sample.${"0".repeat(64)}`;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(await page.evaluate(() => JSON.stringify(sessionStorage).includes("pbsi_sample"))).toBe(false);
    await editor.getByRole("button", { name: "Send message" }).click();
    await expect(editor).toContainText("Remove the standing invite");
    await field.fill(field === body ? "Local draft" : "");
  }
  await page.reload();
  await expect(body).toHaveValue("Local draft");
});
