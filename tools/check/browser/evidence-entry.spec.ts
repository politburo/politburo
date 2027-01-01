import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { checkEvidence, checkSample, encodeJourney } from "../evidence.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });

test("passkey entry and CLI fallback with no ceremony or sign-in values", async ({
  browser,
  request,
  baseURL,
}, info) => {
  test.setTimeout(150000);
  if (!baseURL) throw new Error("Missing gallery");
  const staging = info.outputPath("staging");
  mkdirSync(staging);
  const files: string[] = [];
  const pages = new Map<string, string>();
  for (const state of ["landing", "recovery"]) {
    const path = `/gallery/sample/${state}`;
    const response = await request.get(path, { maxRedirects: 0 });
    const html = await response.text();
    checkSample(html);
    pages.set(path, html);
  }
  const css = await (await request.get("/gallery.css")).text();
  for (const viewport of [
    { width: 390, height: 844 },
    { width: 1366, height: 768 },
    { width: 320, height: 640 },
  ]) {
    for (const colorScheme of ["light", "dark"] as const) {
      const narrow = viewport.width === 320;
      const record = viewport.width === 390 && colorScheme === "light";
      const context = await browser.newContext({
        baseURL,
        viewport,
        colorScheme,
        serviceWorkers: "block",
        reducedMotion: "reduce",
        forcedColors: narrow ? "active" : "none",
        ...(record ? { recordVideo: { dir: info.outputPath("raw"), size: viewport } } : {}),
      });
      const page = await context.newPage();
      const video = page.video();
      try {
        await context.route("**/*", async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          if (url.origin !== baseURL || url.search || req.method() !== "GET") return route.abort();
          const path = url.pathname;
          if (path === "/gallery.css")
            return route.fulfill({
              contentType: "text/css",
              body: narrow ? `${css}\n:root{--text-size:32px;--text-small:26px}` : css,
            });
          if (/^\/assets\/(passkeys|stimulus|turbo)-[0-9a-f]{16}\.js$/.test(path)) return route.continue();
          if (path === "/sign-in/passkey/form") return route.fulfill({ status: 403, body: "" });
          const body = pages.get(path);
          return body ? route.fulfill({ contentType: "text/html", body }) : route.abort();
        });
        const button = page.getByRole("button", { name: "Sign in with a passkey" });
        const command = page.locator("code", { hasText: "politburo web" });
        const expectKeyboardRing = async () => {
          await expect(button).toBeFocused();
          await expect(button).toHaveCSS("outline-style", "solid");
          await expect(button).toHaveCSS("outline-width", "2px");
          await expect(button).not.toHaveCSS("outline-color", "rgba(0, 0, 0, 0)");
        };
        const capture = async (state: string) => {
          await expect(command).toBeVisible();
          await expect(button).toBeEnabled();
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
          if (!narrow) {
            const gaps = await button.evaluate((element) => {
              const group = element.parentElement;
              const before = group?.previousElementSibling?.getBoundingClientRect();
              const after = group?.nextElementSibling?.getBoundingClientRect();
              const key = element.getBoundingClientRect();
              const error = group?.querySelector("p")?.getBoundingClientRect();
              if (!before || !after || !error) throw new Error("Missing sign-in instructions");
              return [
                key.top - before.bottom,
                error.height ? error.top - key.bottom : 0,
                after.top - (error.height ? error.bottom : key.bottom),
              ];
            });
            expect(gaps).toEqual([16, state === "refused" ? 8 : 0, 24]);
            const file = `entry-${state}-${viewport.width}-${colorScheme}.png`;
            await page.screenshot({ path: join(staging, file), fullPage: true });
            files.push(file);
          }
          if (record) await page.waitForTimeout(2700);
        };
        await page.goto("/gallery/sample/landing");
        await expect(button).toBeVisible();
        await expect(button).not.toBeFocused();
        await page.keyboard.press("Tab");
        await expectKeyboardRing();
        await capture("landing");
        await page.keyboard.press("Enter");
        await expect(page.getByRole("status")).toContainText("Couldn’t sign in with a passkey");
        await expectKeyboardRing();
        await capture("refused");
        await page.goto("/gallery/sample/recovery");
        await expect(button).toBeVisible();
        await expect(page.getByRole("heading").first()).toHaveText("Open a new link");
        await capture("recovery");
      } finally {
        await context.close();
      }
      if (record) {
        if (!video) throw new Error("Missing journey");
        const source = info.outputPath("source.webm");
        await video.saveAs(source);
        encodeJourney(source, staging, "entry");
      }
    }
  }
  checkEvidence(staging, [...files, "entry.gif", "entry.webm"]);
  renameSync(staging, info.outputPath("shown"));
});
