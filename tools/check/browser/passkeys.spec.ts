import { expect, type Page, test } from "@playwright/test";
import { webCommand } from "./web-command.ts";

// No recordings of real ceremonies, even with synthetic identities.
test.use({ trace: "off", screenshot: "off", video: "off" });
const api = "http://127.0.0.1:4175";
const web = "http://localhost:4175";

const owner = "browser-test-only-synthetic-owner-12345";

async function openSettings(page: Page, token = owner) {
  const path = await webCommand(api, token);
  await page.route(`${api}/open-test-link`, (route) => route.fulfill({ status: 302, headers: { location: path } }));
  try {
    await page.goto(`${api}/open-test-link`);
  } catch {
    throw new Error("Could not open sign-in page");
  }
  await page.getByRole("button", { name: "Continue" }).click();
  await expect.poll(() => page.url() === `${web}/workspaces`).toBe(true);
  if ((page.viewportSize()?.width ?? 0) <= 760) await page.locator("#menu").click();
  await page.getByLabel("Help", { exact: true }).click();
  await page.getByRole("link", { name: "Manage passkeys" }).click();
  await expect.poll(() => page.url() === `${web}/passkeys`).toBe(true);
  await expect(page.getByRole("heading", { name: "Manage passkeys" })).toBeVisible();
}

async function identity(person: boolean) {
  if (!person) return { token: owner, person: "browser-test" };
  const response = await fetch(`${api}/d/v1/add_person`, {
    method: "POST",
    headers: { authorization: `Owner ${owner}`, "content-type": "application/json" },
    body: JSON.stringify({ name: "Reader", commandId: "browser-passkey-reader" }),
  });
  if (!response.ok) throw new Error("Could not create reader");
  const answer: unknown = await response.json();
  if (!answer || typeof answer !== "object" || !("result" in answer)) throw new Error("Missing reader");
  const { result } = answer;
  if (
    !result ||
    typeof result !== "object" ||
    !("person" in result) ||
    typeof result.person !== "string" ||
    !("token" in result) ||
    typeof result.token !== "string"
  )
    throw new Error("Missing reader details");
  return { person: result.person, token: result.token };
}

for (const person of [false, true]) {
  test(`${person ? "person" : "owner"} registers, signs in, removes without script and recovers through a CLI link`, async ({
    browser,
    context,
    page,
  }) => {
    test.setTimeout(90000);
    const account = await identity(person);
    const cdp = await context.newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    try {
      await openSettings(page, account.token);
      const name = `Laptop ${crypto.randomUUID().slice(0, 8)}`;
      await page.getByLabel("Passkey name").fill(name);
      await page.getByRole("button", { name: "Add passkey" }).click();
      await expect(page.getByText(name, { exact: true })).toBeVisible();
      await page.reload();
      await expect(page.getByText(name, { exact: true })).toBeVisible();
      // Exercise both a fresh start and replacing a different signed-in account.
      if (person) await openSettings(page);
      else await context.clearCookies();
      await page.goto(person ? `${web}/sign-in` : web);
      const enter = page.getByRole("button", { name: "Sign in with a passkey" });
      await expect(enter).toBeVisible();
      await page.evaluate(() => sessionStorage.setItem("draft", "unsent"));
      await page.evaluate(() => {
        const original = navigator.credentials.get;
        navigator.credentials.get = async () => {
          navigator.credentials.get = original;
          throw new DOMException("Cancelled", "NotAllowedError");
        };
      });
      await enter.click();
      await expect(page.getByRole("status")).toContainText("Couldn’t sign in");
      expect(await page.evaluate(() => sessionStorage.getItem("draft"))).toBe("unsent");
      await enter.click();
      await expect.poll(() => page.url() === `${web}/workspaces`).toBe(true);
      expect(await page.evaluate(() => sessionStorage.getItem("draft"))).toBeNull();
      if ((page.viewportSize()?.width ?? 0) <= 760) await page.locator("#menu").click();
      await page.getByLabel("Help", { exact: true }).click();
      await expect(page.getByText(`Signed in as ${account.person}`)).toBeVisible();
      await page.getByRole("link", { name: "Manage passkeys" }).click();
      await expect(page.getByText(name, { exact: true })).toBeVisible();
      const without = await browser.newContext({ javaScriptEnabled: false });
      try {
        const second = await without.newPage();
        await second.goto(web);
        await expect(second.getByRole("button", { name: "Sign in with a passkey" })).toHaveCount(0);
        await expect(second.locator("code", { hasText: "politburo web" })).toBeVisible();
        await openSettings(second, account.token);
        await expect(second.getByText("Adding a passkey needs JavaScript", { exact: false })).toBeVisible();
        await expect(second.getByRole("button", { name: "Add passkey" })).toHaveCount(0);
        await second.getByText(name, { exact: true }).click();
        await expect(second.getByRole("button", { name: "Confirm removal" })).toBeVisible();
        await page.reload();
        await expect(page.getByText(name, { exact: true })).toBeVisible();
        await second.getByRole("button", { name: "Confirm removal" }).click();
        await expect(second.getByText(name, { exact: true })).toHaveCount(0);
        await second.getByRole("link", { name: "Inbox" }).click();
        await expect.poll(() => second.url() === `${web}/workspaces`).toBe(true);
        await context.clearCookies();
        await page.goto(`${web}/sign-in`);
        await enter.click();
        await expect(page.getByRole("status")).toContainText("Couldn’t sign in");
        await expect(enter).toBeEnabled();
        await expect(page.locator("code", { hasText: "politburo web" })).toBeVisible();
        await openSettings(page, account.token);
        await expect(page.getByText(name, { exact: true })).toHaveCount(0);
      } finally {
        await without.close();
      }
    } finally {
      if (!page.isClosed()) {
        await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId });
        await cdp.send("WebAuthn.disable");
        await cdp.detach();
      }
    }
  });
}
