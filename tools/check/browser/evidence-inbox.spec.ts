import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { checkEvidence, encodeReplyStill } from "../evidence.ts";

test.use({ trace: "off", video: "off", screenshot: "off" });

const states = [
  "partial",
  "filled",
  "filtered",
  "older",
  "many",
  "many-selected",
  "selected",
  "returned",
  "empty",
  "error",
  "reader",
  "revoked",
  "discovering",
  "uncertain",
  "unavailable",
];
const phone = { width: 390, height: 844 };

test("fixed inbox states and a keyboard journey", async ({ browser, baseURL, request }, info) => {
  test.setTimeout(120000);
  if (!baseURL) throw new Error("Missing gallery");
  const pages = new Map<string, string>();
  for (const state of [...states, "received", "long"]) {
    const path = `/gallery/inbox/${state}`;
    const response = await request.get(path, { maxRedirects: 0 });
    expect(response.status()).toBe(200);
    const html = await response.text();
    if (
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
            if (url.searchParams.has("before")) {
              if (post || url.searchParams.get("workspace") !== "shop" || url.searchParams.get("topology") !== "orders")
                return route.abort();
              return route.fulfill({ status: 303, headers: { location: "/gallery/inbox/older" } });
            }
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
          if (state === "filled") {
            const returned = page.getByRole("link", { name: /^Open · To dispatch · studio/ });
            await expect(returned).toHaveAccessibleDescription(/UTC Please hold the print run until tomorrow\./);
            const incoming = page.getByRole("button", { name: /Open and receive/ });
            await expect(incoming).toHaveAccessibleName(/Opening this New message records receipt/);
            await expect(incoming).toHaveAccessibleDescription(/UTC The proof is ready\./);
            await expect(returned.locator(".mail-sender")).toHaveText("To dispatch");
            await expect(returned.locator(".mail-avatar")).toHaveText("D");
            await expect(returned.locator("button, a")).toHaveCount(0);
          }
          if (state === "returned") {
            await expect(page.locator(".mail-detail article header")).toContainText("You → app/dispatch");
            await expect(page.locator(".mail-detail .mail-avatar")).toHaveText("Y");
          }
          if (state === "many") await expect(page.locator("time").first()).toContainText("UTC");
          if (state === "many") await expect(page.locator(".mail-row")).toHaveCount(40);
          if (state === "empty") await expect(page.locator(".coverage")).toContainText("0 unread · Known workspaces");
          if (state === "partial") {
            await expect(page.locator(".coverage")).toContainText("1 unread subtotal · Coverage incomplete");
            await expect(page.locator(".coverage")).toContainText("Unconfirmed · studio");
          }
          if (state === "discovering") {
            await expect(page.locator(".coverage")).toContainText("0 unread subtotal · Coverage incomplete");
            await expect(page.locator("body")).not.toContainText("studio");
          }
          if (state === "revoked") {
            await expect(page.locator(".mail-detail")).toContainText("This message is unavailable.");
            await expect(page.locator(".mail-back")).toHaveAttribute("href", /before=shop/);
          }
          if (state === "error") await expect(page.locator(".coverage")).not.toContainText("unread");
          if (state === "filtered") await expect(page.getByRole("link", { name: "Older" })).toBeVisible();
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
          if (
            state === "long" ||
            (viewport.width === 320 && !["filtered", "selected"].includes(state)) ||
            (viewport.width === 1366 && !["filled", "selected", "many", "many-selected"].includes(state))
          )
            return;
          const name = `${state}-${viewport.width}${viewport.width === 320 ? "-double" : ""}-${colorScheme}.png`;
          files.push(name);
          encodeReplyStill(await page.screenshot({ fullPage: true }), join(staging, name));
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
          if (state === "older") {
            await page.getByRole("link", { name: "Older" }).click();
            await expect(page).toHaveURL(`${baseURL}/gallery/inbox/older`);
            await expect(page.locator(".coverage")).toContainText("2 unread · Known workspaces");
          } else await page.goto(`/${state}`);
          if (state === "many-selected" && viewport.width === 1366)
            await page.locator('[aria-current="true"]').scrollIntoViewIfNeeded();
          if (state === "reader") {
            if ((page.viewportSize()?.width ?? 0) <= 760) await page.locator("#menu").click();
            await page.getByLabel("Help", { exact: true }).click();
            await expect(page.locator(".mail-help")).not.toContainText("Older workspaces");
          }
          await capture(state);
          if (state === "many" && viewport === phone) {
            await page.emulateMedia({ forcedColors: "active" });
            await capture("forced");
            await page.emulateMedia({ forcedColors: "none" });
          }
          if (state === "returned") {
            await page.locator(".mail-detail summary").click();
            await capture("details");
          }
          if (state === "empty") {
            if ((page.viewportSize()?.width ?? 0) <= 760) await page.locator("#menu").click();
            await page.getByLabel("Help", { exact: true }).click();
            await expect(page.locator(".mail-help")).toContainText("Older workspaces");
            await capture("help");
          }
        }
      } finally {
        await context.close();
      }
      if (record) {
        if (!video) throw new Error("Missing recording");
        await video.saveAs(info.outputPath("inbox.webm"));
        execFileSync("ffmpeg", [
          "-v",
          "error",
          "-i",
          info.outputPath("inbox.webm"),
          "-vf",
          "fps=6",
          "-c:v",
          "libvpx-vp9",
          "-crf",
          "36",
          "-b:v",
          "0",
          join(staging, "inbox.webm"),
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
      "inbox.webm",
      "-filter_complex",
      "fps=2,scale=270:-1,split[a][b];[a]palettegen=max_colors=32[p];[b][p]paletteuse=dither=none:diff_mode=rectangle",
      "-loop",
      "0",
      "inbox.gif",
    ],
    { cwd: staging },
  );
  checkEvidence(staging, [...files, "inbox.gif", "inbox.webm"]);
  renameSync(staging, info.outputPath("shown"));
});
