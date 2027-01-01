import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { checkEvidence, encodeJourney } from "../evidence.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });
const phone = { width: 390, height: 844 };

test("passkey settings with blank forms and no device prompt", async ({ browser, request, baseURL }, info) => {
  test.setTimeout(150000);
  if (!baseURL) throw new Error("Missing gallery");
  const pages = new Map<string, string>();
  for (const state of ["empty", "saved"]) {
    const path = `/gallery/passkeys/${state}`;
    const response = await request.get(path, { maxRedirects: 0 });
    expect(response.status()).toBe(200);
    const html = await response.text();
    if (
      /https?:|\/sign-in|pb1\.|browser-test|value="[^"]|authorization:|set-cookie:|challenge|credentialid/i.test(
        html,
      ) ||
      !html.includes("<strong>viewer</strong>") ||
      (state === "saved" && !html.includes("<strong>Work laptop</strong>"))
    )
      throw new Error("Unexpected passkey sample");
    pages.set(path, html);
  }
  const css = await (await request.get("/gallery.css")).text();
  const files: string[] = [];
  const staging = info.outputPath("staging");
  mkdirSync(staging);
  for (const viewport of [phone, { width: 320, height: 640 }]) {
    for (const colorScheme of ["light", "dark"] as const) {
      const record = viewport === phone && colorScheme === "light";
      const context = await browser.newContext({
        baseURL,
        viewport,
        colorScheme,
        serviceWorkers: "block",
        ...(record ? { recordVideo: { dir: info.outputPath("raw"), size: phone } } : {}),
      });
      const page = await context.newPage();
      const video = page.video();
      const capture = async (state: string) => {
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
        if (viewport === phone) {
          const name = `keys-${state}-390-${colorScheme}.png`;
          files.push(name);
          await page.screenshot({ path: join(staging, name), fullPage: true });
        }
        if (record) await page.waitForTimeout(2300);
      };
      let script = true;
      try {
        await context.route("**/*", async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          if (url.origin !== baseURL || url.search) return route.abort();
          const path = url.pathname;
          if (req.method() === "POST") {
            if (path === "/passkeys/options") return route.fulfill({ status: 400, body: "" });
            if (path === "/passkeys/remove" && req.postData() === "csrf=&id=")
              return route.fulfill({ status: 303, headers: { location: "/gallery/passkeys/empty" } });
            return route.abort();
          }
          if (path === "/gallery.css")
            return route.fulfill({
              contentType: "text/css",
              body: viewport === phone ? css : `${css}\n:root{--text-size:32px;--text-small:26px;--heading-2:32px}`,
            });
          if (/^\/assets\/(passkeys|stimulus)-[0-9a-f]{16}\.js$/.test(path) && script) return route.continue();
          const body = pages.get(path);
          if (!body) return route.abort();
          return route.fulfill({ contentType: "text/html", body });
        });
        await page.goto("/gallery/passkeys/empty");
        const name = page.getByLabel("Passkey name");
        await expect(name).toBeVisible();
        await capture("empty");
        await page.keyboard.press("Tab");
        await page.keyboard.press("Tab");
        await expect(name).toBeFocused();
        await name.fill("Work laptop");
        await capture("named");
        await page.keyboard.press("Enter");
        const status = page.getByRole("status");
        await expect(status).toHaveAttribute("aria-live", "polite");
        await expect(status).toHaveAttribute("data-error", "true");
        await expect(status).toContainText("Couldn’t start registration");
        await capture("error");
        await page.goto("/gallery/passkeys/saved");
        await expect(name).toBeVisible();
        const row = page.locator("summary");
        await expect(row.locator("strong")).toHaveText("Work laptop");
        await expect(row.locator("span")).toHaveText("Remove");
        expect(
          await row.evaluate((element) => {
            const [label, action] = element.children;
            return Boolean(
              label && action && label.getBoundingClientRect().right <= action.getBoundingClientRect().left,
            );
          }),
        ).toBe(true);
        await capture("saved");
        await page.keyboard.press("Tab");
        await page.keyboard.press("Tab");
        await expect(page.locator("summary")).toBeFocused();
        await page.keyboard.press("Enter");
        await page.keyboard.press("Tab");
        await expect(page.getByRole("button", { name: "Confirm removal" })).toBeFocused();
        await capture("confirm");
        await page.keyboard.press("Enter");
        await expect(page.getByText("No passkeys yet.")).toBeVisible();
        await expect(name).toBeVisible();
        await capture("removed");
        await page.goto("/gallery/passkeys/saved#not-removed");
        await expect(page.getByRole("alert")).toBeVisible();
        await expect(name).toBeVisible();
        await capture("retry");
        script = false;
        await page.goto("/gallery/passkeys/saved");
        await page.reload();
        await expect(page.getByText(/Adding a passkey needs/)).toBeVisible();
        await capture("fallback");
      } finally {
        await context.close();
      }
      if (record) {
        if (!video) throw new Error("Missing journey");
        const source = info.outputPath("source.webm");
        await video.saveAs(source);
        encodeJourney(source, staging, "passkeys");
      }
    }
  }
  checkEvidence(staging, [...files, "passkeys.gif", "passkeys.webm"]);
  renameSync(staging, info.outputPath("shown"));
});
