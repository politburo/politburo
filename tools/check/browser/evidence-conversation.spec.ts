import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { checkEvidence, checkSample } from "../evidence.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });
const states = [
  "filled",
  "thread",
  "thread-retry",
  "thread-marked",
  "thread-done",
  "thread-returned",
  "thread-older",
  "thread-wide",
  "thread-wide-older",
  "thread-missing",
  "thread-long",
  "wide-inbox",
];

test("With me shows the bulk action, individual retry and separate Done without script", async ({
  browser,
  request,
  baseURL,
}, info) => {
  test.setTimeout(120000);
  if (!baseURL) throw new Error("Missing gallery");
  const pages = new Map<string, string>();
  for (const state of states) {
    const response = await request.get(`/gallery/inbox/${state}`, { maxRedirects: 0 });
    const html = await response.text();
    if (
      response.status() !== 200 ||
      /https?:|\/sign-in|pb1\.|browser-test|(?:csrf|command)" value="[^"]|authorization:|set-cookie:/i.test(html) ||
      !html.includes("Signed in as viewer")
    )
      throw new Error("Unexpected conversation example");
    pages.set(state, html);
  }
  const response = await request.get("/gallery/sample/signed-out", { maxRedirects: 0 });
  expect(response.status()).toBe(401);
  const signedOut = await response.text();
  checkSample(signedOut);
  const css = await (await request.get("/gallery.css")).text();
  const files: string[] = [];
  const staging = info.outputPath("staging");
  mkdirSync(staging);
  for (const viewport of [
    { width: 390, height: 844 },
    { width: 320, height: 640 },
    { width: 1366, height: 768 },
  ]) {
    for (const colorScheme of ["light", "dark"] as const) {
      const phone = viewport.width === 390;
      const record = phone && colorScheme === "light";
      const context = await browser.newContext({
        baseURL,
        viewport,
        colorScheme,
        javaScriptEnabled: false,
        serviceWorkers: "block",
        ...(record ? { recordVideo: { dir: info.outputPath("raw"), size: viewport } } : {}),
      });
      let page = await context.newPage();
      const video = page.video();
      const steps = ["thread", "thread-retry", "thread-marked", "thread-done"];
      try {
        await context.route("**/*", (route) => {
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
            if (post && steps.length === 0)
              return route.fulfill({ status: 401, contentType: "text/html", body: signedOut });
            const state = post
              ? steps.shift()
              : url.searchParams.get("everything") === "1"
                ? url.searchParams.has("history")
                  ? "thread-wide-older"
                  : "thread-wide"
                : "wide-inbox";
            return state
              ? route.fulfill({ status: 303, headers: { location: `/gallery/inbox/${state}` } })
              : route.abort();
          }
          const body = pages.get(url.pathname.split("/").at(-1) ?? "");
          return body && route.request().method() === "GET"
            ? route.fulfill({ contentType: "text/html", body })
            : route.abort();
        });
        async function capture(state: string) {
          await expect(
            page.getByRole("heading", { name: state.startsWith("thread-wide") ? "With me" : "dispatch" }),
          ).toBeVisible();
          await expect(page.locator("body")).toHaveCSS(
            "font-size",
            viewport.width === 320 ? "32px" : phone ? "16px" : "15px",
          );
          expect(await page.locator(".mail-detail").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
          await expect(page.locator(".thread")).not.toContainText(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/i, {
            useInnerText: true,
          });
          for (const button of await page.locator(".thread button:visible").all()) {
            await expect(button).toHaveCSS("padding-left", "12px");
            await expect(button).toHaveCSS("padding-right", "12px");
            const spacing = await button.evaluate((el) => {
              const form = el.closest("form");
              const previous = form?.previousElementSibling;
              if (!previous || !form?.matches("footer > form, .thread-bar > form")) return;
              const box = el.getBoundingClientRect();
              const before = previous.getBoundingClientRect();
              const wrapped = box.top >= before.bottom;
              const bubble = form.closest("article.incoming")?.querySelector(".bubble");
              const below = bubble && wrapped ? bubble.getBoundingClientRect().top - box.bottom : undefined;
              return { below, wrapped, gap: wrapped ? box.top - before.bottom : box.left - before.right };
            });
            if (!spacing) continue;
            expect(spacing.gap).toBeGreaterThanOrEqual(8);
            expect(spacing.gap).toBeLessThanOrEqual(12);
            if (spacing.below !== undefined) expect(Math.abs(spacing.below - spacing.gap)).toBeLessThanOrEqual(1);
            if (viewport.width === 320) expect(spacing.wrapped).toBe(true);
          }
          const name = `${state}-${viewport.width}-${colorScheme}.png`;
          files.push(name);
          await page.screenshot({ path: join(staging, name) });
        }
        if (phone) {
          await page.goto("/filled");
          for (const [state, button] of [
            ["thread", /Open and receive/],
            ["thread-retry", /Mark new/],
            ["thread-marked", /Try again/],
            ["thread-done", /Mark done · Chosen/],
          ] as const) {
            const action = page.getByRole("button", { name: button });
            await action.focus();
            await expect(action).toBeFocused();
            if (record) await page.waitForTimeout(1200);
            await page.keyboard.press("Enter");
            await expect(page).toHaveURL(`${baseURL}/gallery/inbox/${state}`);
            await capture(state);
            if (record) await page.waitForTimeout(2400);
          }
          await expect(page.locator("#selected-copy strong")).toHaveText("Done with message");
          const wider = page.getByRole("link", { name: "Everything with me in orders" });
          await wider.focus();
          if (record) await page.waitForTimeout(1200);
          await wider.press("Enter");
          await expect(page.locator(".thread-item").filter({ hasText: "The print run starts at noon." })).toContainText(
            "New",
          );
          await expect(page.locator(".thread-item").last().locator(".mail-address")).toHaveText("print/press → you");
          await expect(page.locator(".thread-item").last().locator(".mail-avatar")).toHaveText("P");
          await expect(page.locator("#selected-copy strong")).toHaveText("Done with message");
          await capture("thread-wide");
          if (record) await page.waitForTimeout(2400);
          await page.getByRole("link", { name: "Older messages" }).press("Enter");
          await expect(page.getByRole("link", { name: "Latest messages" })).toBeVisible();
          await expect(page.getByText("No older messages on this page.")).toBeVisible();
          await expect(page.locator("#selected-copy")).toHaveCount(1);
          await expect(page.locator("#selected-copy strong")).toHaveText("Done with message");
          await capture("thread-wide-older");
          if (record) await page.waitForTimeout(2000);
          await page.getByRole("link", { name: "Latest messages" }).press("Enter");
          await expect(page.locator(".thread-item")).toHaveCount(4);
          await expect(page.locator("#selected-copy strong")).toHaveText("Done with message");
          if (record) await page.waitForTimeout(1600);
          await page.getByRole("link", { name: "Back to inbox" }).press("Enter");
          await expect(page.locator(".coverage")).toContainText("1 unread");
          await expect(page.getByText("The print run starts at noon.").first()).toBeVisible();
          if (record) await page.waitForTimeout(1600);
          await page.goto("/thread");
          await page.getByRole("button", { name: /Mark new/ }).focus();
          if (record) await page.waitForTimeout(1500);
          await page.keyboard.press("Enter");
          await expect(page.getByRole("region", { name: "Sign in" })).toBeVisible();
          if (record) {
            await page.waitForTimeout(2400);
            await page.close();
            page = await context.newPage();
          }
          for (const state of ["thread-returned", "thread-older", "thread-missing"]) {
            await page.goto(`/${state}`);
            await capture(state);
          }
          await page.goto("/thread-returned");
          await expect(page.locator(".thread article .mail-address")).toContainText("→ app/dispatch");
          await page.locator(".thread summary").click();
          await expect(page.locator(".thread details li")).toContainText("app/dispatch · generation 1");
          await expect(page.locator(".thread details")).toContainText("Not collected");
          await expect(page.locator(".thread strong")).toHaveText("Returned · not collected");
          await expect(page.locator(".thread article .mail-avatar")).toHaveCount(0);
          await capture("outcomes");
        } else {
          await page.goto("/thread");
          await capture("thread");
          await page.getByRole("button", { name: /Mark new/ }).focus();
          await expect(page.getByRole("button", { name: /Mark new/ })).toBeFocused();
          const wider = page.getByRole("link", { name: "Everything with me in orders" });
          await wider.focus();
          await expect(wider).toBeFocused();
          await wider.press("Enter");
          await expect(page.locator(".thread-item")).toHaveCount(4);
          await page.goto("/thread-long");
          expect(await page.locator(".mail-detail").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
          await expect(page.getByRole("article", { name: /Chosen message/ })).toBeFocused();
          await expect(page.locator("#selected-copy")).toBeInViewport();
          await page.goto("/thread-retry");
          await page.getByRole("button", { name: /Try again/ }).focus();
          if (viewport.width === 320) await capture("retry-focus");
        }
      } finally {
        await context.close();
      }
      if (record) {
        if (!video) throw new Error("Missing recording");
        await video.saveAs(info.outputPath("source.webm"));
        execFileSync("ffmpeg", [
          "-v",
          "error",
          "-i",
          info.outputPath("source.webm"),
          "-vf",
          "fps=6",
          "-c:v",
          "libvpx-vp9",
          "-crf",
          "36",
          "-b:v",
          "0",
          "-threads",
          "2",
          join(staging, "conversation.webm"),
        ]);
        execFileSync(
          "ffmpeg",
          [
            "-v",
            "error",
            "-i",
            "conversation.webm",
            "-filter_complex",
            "fps=2,scale=238:-1,split[a][b];[a]palettegen=max_colors=32[p];[b][p]paletteuse=dither=none:diff_mode=rectangle",
            "-loop",
            "0",
            "conversation.gif",
          ],
          { cwd: staging },
        );
      }
    }
  }
  checkEvidence(staging, [...files, "conversation.gif", "conversation.webm"]);
  renameSync(staging, info.outputPath("shown"));
});
