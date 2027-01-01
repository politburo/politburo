import { expect, type Page, test } from "@playwright/test";
import { webCommand } from "./web-command.ts";

// No recordings of real ceremonies, even with synthetic identities.
test.use({ trace: "off", screenshot: "off", video: "off" });
const api = "http://127.0.0.1:4175";
const web = "http://localhost:4175";

async function openSettings(page: Page) {
  const path = await webCommand(api, "browser-test-only-synthetic-owner-12345");
  await page.route(`${api}/open-test-link`, (route) => route.fulfill({ status: 302, headers: { location: path } }));
  try {
    await page.goto(`${api}/open-test-link`);
  } catch {
    throw new Error("Could not open sign-in page");
  }
  await page.getByRole("button", { name: "Continue" }).click();
  await expect.poll(() => page.url() === `${web}/workspaces`).toBe(true);
  await page.getByText("Help", { exact: true }).click();
  await page.getByRole("link", { name: "Manage passkeys" }).click();
  await expect.poll(() => page.url() === `${web}/passkeys`).toBe(true);
  await expect(page.getByRole("heading", { name: "Manage passkeys" })).toBeVisible();
}

test("registers on the web origin and removes only after confirmation without script", async ({
  browser,
  context,
  page,
}) => {
  test.setTimeout(90000);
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
    await openSettings(page);
    const name = `Laptop ${crypto.randomUUID().slice(0, 8)}`;
    await page.getByLabel("Passkey name").fill(name);
    await page.getByRole("button", { name: "Add passkey" }).click();
    await expect(page.getByText(name, { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByText(name, { exact: true })).toBeVisible();
    const without = await browser.newContext({ javaScriptEnabled: false });
    try {
      const second = await without.newPage();
      await openSettings(second);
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
