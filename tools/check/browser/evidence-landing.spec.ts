import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { checkEvidence, checkSample } from "../evidence.ts";

test.use({ trace: "off", video: "off", screenshot: "off" });

test("landing and used-link recovery without script", async ({ browser, request, baseURL }, info) => {
  test.setTimeout(150000);
  if (!baseURL) throw new Error("Missing gallery");
  const staging = info.outputPath("staging");
  mkdirSync(staging);
  const files: string[] = [];
  const pages = new Map<string, string>();
  for (const sample of ["landing", "continue", "recovery"]) {
    const url = `${baseURL}/gallery/sample/${sample}`;
    const response = await request.get(url, { maxRedirects: 0 });
    expect(response.status()).toBe(sample === "recovery" ? 401 : 200);
    const html = await response.text();
    checkSample(html);
    pages.set(url, html);
  }
  const style = await request.get("/gallery.css", { maxRedirects: 0 });
  expect(style.status()).toBe(200);
  const css = await style.text();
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
        javaScriptEnabled: false,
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
          const url = req.url();
          if (url === `${baseURL}/gallery.css`)
            return route.fulfill({
              contentType: "text/css",
              body: narrow ? `${css}\n:root { --text-size:32px;--text-small:26px; }` : css,
            });
          if (url === `${baseURL}/sign-in` && req.method() === "POST" && req.postData() === "token=&csrf=")
            return route.fulfill({ status: 303, headers: { location: "/gallery/sample/recovery" } });
          const html = pages.get(url);
          if (req.method() !== "GET" || !html) return route.abort();
          return route.fulfill({ contentType: "text/html", body: html });
        });
        for (const state of ["landing", "recovery"]) {
          if (state === "recovery") {
            await page.goto("/gallery/sample/continue");
            await page.keyboard.press("Tab");
            await expect(page.getByRole("button", { name: "Continue" })).toBeFocused();
            if (record) await page.waitForTimeout(1500);
            await page.keyboard.press("Enter");
          } else await page.goto("/gallery/sample/landing");
          const card = page.getByRole("region", { name: state === "landing" ? "Sign in" : "Open a new link" });
          await expect(card).toBeVisible();
          await expect(card.locator("code")).toHaveText("politburo web");
          if (viewport.width === 390) await expect(card).toBeInViewport({ ratio: 1 });
          await expect(page.locator(".link-warning")).toHaveCount(state === "landing" ? 0 : 1);
          await expect(page.getByRole("img")).toHaveAccessibleName(
            /Plum, Lead, Claude, Laptop.*Fig, Worker, Codex, Cloud.*Lime, Worker, Claude, Cloud/,
          );
          await expect(page.locator("body")).toHaveCSS(
            "font-size",
            narrow ? "32px" : viewport.width === 390 ? "16px" : "15px",
          );
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
          await expect(page.getByRole("heading").first()).toHaveText(
            state === "landing" ? "One team of coding agents, across labs and accounts" : "Open a new link",
          );
          if (!narrow || colorScheme === "light") {
            const name = `${state}-${viewport.width}-${colorScheme}.png`;
            files.push(name);
            await page.screenshot({ path: join(staging, name), fullPage: true });
          }
          if (record) await page.waitForTimeout(2500);
          await page.keyboard.press("Tab");
          await expect(page.getByRole("link", { name: "Why use Politburo?" })).toBeFocused();
        }
      } finally {
        await context.close();
      }
      if (record) {
        if (!video) throw new Error("Missing recording");
        const source = info.outputPath("journey-source.webm");
        await video.saveAs(source);
        // Repeated still frames otherwise consume most of the evidence budget.
        execFileSync("ffmpeg", [
          "-v",
          "error",
          "-i",
          source,
          "-vf",
          "fps=8",
          "-c:v",
          "libvpx-vp9",
          "-crf",
          "24",
          "-b:v",
          "0",
          "-speed",
          "4",
          "-threads",
          "2",
          join(staging, "landing.webm"),
        ]);
      }
    }
  }
  execFileSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-i",
      "landing.webm",
      "-filter_complex",
      "fps=2,scale=320:-2:flags=lanczos,split[a][b];[a]palettegen=max_colors=96[p];[b][p]paletteuse=dither=none:diff_mode=rectangle",
      "-loop",
      "0",
      "landing.gif",
    ],
    { cwd: staging },
  );
  checkEvidence(staging, [...files, "landing.webm", "landing.gif"]);
  renameSync(staging, info.outputPath("shown"));
});
