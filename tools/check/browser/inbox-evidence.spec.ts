import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { checkEvidence, checkSample } from "../evidence.ts";

test.use({ trace: "off", video: "off", screenshot: "off" });

const states = ["partial", "filled", "filtered", "selected", "returned", "empty", "error", "uncertain", "unavailable"];
const phone = { width: 390, height: 844 };

test("fixed inbox states and a keyboard journey", async ({ browser, baseURL, request }, info) => {
  test.setTimeout(120000);
  if (!baseURL) throw new Error("Missing gallery");
  const pages = new Map<string, string>();
  for (const state of [...states, "received", "before-partial", "before-confirmed", "long"]) {
    const path = state.startsWith("before-") ? `/gallery/sample/${state.slice(7)}` : `/gallery/inbox/${state}`;
    const response = await request.get(path, { maxRedirects: 0 });
    expect(response.status()).toBe(200);
    const html = await response.text();
    if (state.startsWith("before-")) checkSample(html);
    else if (
      /https?:|\/sign-in|pb1\.|browser-test|(?:csrf|command)" value="[^"]|authorization:|set-cookie:/i.test(html) ||
      !html.includes("Signed in as viewer")
    )
      throw new Error("Unexpected data on example page");
    pages.set(state, html);
  }
  const css = await (await request.get("/gallery.css")).text();
  const files: string[] = [];
  const staging = info.outputPath("staging");
  mkdirSync(staging);
  for (const viewport of [phone, { width: 320, height: 640 }, { width: 1366, height: 768 }]) {
    for (const colorScheme of ["light", "dark"] as const) {
      const record = viewport === phone && colorScheme === "light";
      const context = await browser.newContext({
        baseURL,
        viewport,
        colorScheme,
        serviceWorkers: "block",
        javaScriptEnabled: false,
        ...(record ? { recordVideo: { dir: info.outputPath("raw"), size: phone } } : {}),
      });
      let page = await context.newPage();
      let chosen = false;
      const video = page.video();
      try {
        await context.route("**/*", async (route) => {
          const url = new URL(route.request().url());
          if (url.origin !== baseURL) return route.abort();
          if (url.pathname === "/gallery.css")
            return route.fulfill({
              contentType: "text/css",
              body:
                viewport.width === 320
                  ? `${css}\n:root{--text-size:32px;--text-small:26px;--heading-1:34px;--heading-2:32px}`
                  : css,
            });
          if (url.pathname === "/workspaces") {
            const post = route.request().method() === "POST";
            if (post && route.request().postData() !== "command=&csrf=") return route.abort();
            if (post) chosen = true;
            return route.fulfill({
              status: 303,
              headers: { location: post ? "/gallery/inbox/selected" : "/gallery/inbox/filled" },
            });
          }
          const key = url.pathname.split("/").at(-1);
          const body = pages.get(chosen && key === "filled" ? "received" : (key ?? ""));
          if (!body || route.request().method() !== "GET") return route.abort();
          return route.fulfill({ contentType: "text/html", body });
        });
        async function capture(state: string) {
          await expect(page.locator("body")).toHaveCSS(
            "font-size",
            viewport.width === 320 ? "32px" : viewport.width === 390 ? "16px" : "15px",
          );
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
          if (
            state === "long" ||
            (viewport.width === 320 && !["filtered", "selected"].includes(state)) ||
            (viewport.width === 1366 && state !== "selected")
          )
            return;
          const name = `${state}-${viewport.width}${viewport.width === 320 ? "-double" : ""}-${colorScheme}.png`;
          files.push(name);
          await page.screenshot({ path: join(staging, name), fullPage: true });
          if (record && ["partial", "filled", "selected"].includes(state)) await page.waitForTimeout(2300);
        }
        await page.goto("/partial");
        await capture("partial");
        await page.getByRole("link", { name: "Retry" }).click();
        await expect(page).toHaveURL(`${baseURL}/gallery/inbox/filled`);
        await capture("filled");
        const choose = page.getByRole("button", { name: /Open and receive/ });
        await choose.focus();
        if (record) await page.waitForTimeout(1000);
        await page.keyboard.press("Enter");
        await expect(page).toHaveURL(`${baseURL}/gallery/inbox/selected`);
        await expect(page.getByRole("heading", { name: "Message", exact: true })).toBeFocused();
        await capture("selected");
        await page.goBack();
        await expect(page).toHaveURL(`${baseURL}/gallery/inbox/filled`);
        await capture("received");
        if (record) {
          await page.waitForTimeout(1700);
          // The rest are individual states, outside the recorded journey.
          await page.close();
          page = await context.newPage();
        }
        for (const state of pages.keys()) {
          if (["filled", "partial", "selected", "received"].includes(state)) continue;
          await page.goto(`/${state}`);
          await capture(state);
        }
      } finally {
        await context.close();
      }
      if (record) {
        if (!video) throw new Error("Missing recording");
        await video.saveAs(info.outputPath("journey.webm"));
        execFileSync("ffmpeg", [
          "-v",
          "error",
          "-i",
          info.outputPath("journey.webm"),
          "-vf",
          "fps=8",
          "-c:v",
          "libvpx-vp9",
          "-crf",
          "32",
          "-b:v",
          "0",
          join(staging, "journey.webm"),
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
      "journey.webm",
      "-filter_complex",
      "fps=3,scale=300:-1,split[a][b];[a]palettegen=max_colors=64[p];[b][p]paletteuse=dither=none:diff_mode=rectangle",
      "-loop",
      "0",
      "journey.gif",
    ],
    { cwd: staging },
  );
  checkEvidence(staging, [...files, "journey.gif", "journey.webm"]);
  renameSync(staging, info.outputPath("shown"));
});
