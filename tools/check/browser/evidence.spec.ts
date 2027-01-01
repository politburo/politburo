import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { checkEvidence, checkSample } from "../evidence.ts";

test.use({ trace: "off", video: "off", screenshot: "off" });

const phone = { width: 390, height: 844 };
const samples = ["expired", "continue", "partial", "confirmed"] as const;

test("sign-in evidence from fixed pages without script", async ({ browser, request, baseURL }, info) => {
  test.setTimeout(90_000);
  if (!baseURL) throw new Error("Missing gallery");
  // Read and check every document before opening a recording context. The recorder
  // can only play these pages. It has no connection to the sign-in server.
  const pages = new Map<string, string>();
  for (const sample of samples) {
    const url = `${baseURL}/gallery/sample/${sample}`;
    const response = await request.get(url, { maxRedirects: 0 });
    expect(response.status()).toBe(sample === "expired" ? 401 : 200);
    const body = await response.text();
    checkSample(body);
    pages.set(url, body);
  }
  const style = await request.get("/gallery.css", { maxRedirects: 0 });
  expect(style.status()).toBe(200);
  const css = await style.text();
  const staging = info.outputPath("staging");
  mkdirSync(staging);
  const files: string[] = [];
  for (const narrow of [false, true]) {
    const viewport = narrow ? { width: 320, height: 640 } : phone;
    for (const colorScheme of ["light", "dark"] as const) {
      const record = !narrow && colorScheme === "light";
      const context = await browser.newContext({
        baseURL,
        colorScheme,
        viewport,
        javaScriptEnabled: false,
        serviceWorkers: "block",
        ...(record ? { recordVideo: { dir: info.outputPath("raw"), size: phone } } : {}),
      });
      const page = await context.newPage();
      const video = page.video();
      try {
        await context.route("**/*", async (route) => {
          const req = route.request();
          const url = req.url();
          if (url === `${baseURL}/gallery.css`)
            return route.fulfill({
              contentType: "text/css",
              body: narrow
                ? `${css}\n:root { --text-size: 32px; --text-small: 26px; --heading-1: 34px; --heading-2: 32px; }`
                : css,
            });
          // Only blank fields from the fixed Continue form. Never send the POST.
          const submit = url === `${baseURL}/sign-in` && req.method() === "POST" && req.postData() === "token=&csrf=";
          const retry = url === `${baseURL}/workspaces?retry=1` && req.method() === "GET";
          if (submit || retry)
            return route.fulfill({
              status: 303,
              headers: { location: `/gallery/sample/${submit ? "partial" : "confirmed"}` },
            });
          const html = pages.get(url);
          if (!html || req.method() !== "GET") return route.abort();
          return route.fulfill({ contentType: "text/html", body: html });
        });
        const capture = async (state: string) => {
          await expect(page.locator("body")).toHaveCSS("font-size", narrow ? "32px" : "16px");
          expect(await page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches)).toBe(
            colorScheme === "dark",
          );
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
          const name = `${state}-${narrow ? "320-double" : "390"}-${colorScheme}.png`;
          files.push(name);
          await page.screenshot({ path: join(staging, name), fullPage: true });
          // Reading time for the video, after the assertions establish readiness.
          if (record) await page.waitForTimeout(1200);
        };
        await page.goto("/gallery/sample/expired");
        await expect(page.getByRole("heading", { name: "Open a new link" })).toBeVisible();
        await capture("expired");
        await page.goto("/gallery/sample/continue");
        const button = page.getByRole("button", { name: "Continue" });
        await expect(button).toBeVisible();
        await capture("continue");
        await page.keyboard.press("Tab");
        await expect(button).toBeFocused();
        await capture("focus");
        await button.click();
        await expect(page.getByText("Unconfirmed", { exact: true })).toBeVisible();
        await capture("partial");
        await page.getByRole("link", { name: "Retry" }).click();
        await expect(page).toHaveURL(`${baseURL}/gallery/sample/confirmed`);
        await expect(page.getByText("studio", { exact: true })).toBeVisible();
        await expect(page.getByText("Unconfirmed", { exact: true })).toHaveCount(0);
        await capture("confirmed");
      } finally {
        await context.close();
      }
      if (record) {
        if (!video) throw new Error("Missing journey");
        await video.saveAs(join(staging, "journey.webm"));
      }
    }
  }
  execFileSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-i",
      "journey.webm",
      "-filter_complex",
      "fps=4,split[a][b];[a]palettegen[p];[b][p]paletteuse=dither=none",
      "-loop",
      "0",
      "journey.gif",
    ],
    { cwd: staging },
  );
  checkEvidence(staging, [...files, "journey.webm", "journey.gif"]);
  renameSync(staging, info.outputPath("shown"));
});
