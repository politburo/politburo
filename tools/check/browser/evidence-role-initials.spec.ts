import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { checkEvidence, encodeJourney } from "../evidence.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });

test("sender colours follow the same position through opening, Details and widening without script", async ({
  browser,
  baseURL,
  request,
}, info) => {
  test.setTimeout(120000);
  if (!baseURL) throw new Error("Missing gallery");
  const pages = new Map<string, string>();
  for (const state of ["filled", "thread", "thread-wide-unmarked"]) {
    const path = `/gallery/inbox/${state}`;
    const response = await request.get(path, { maxRedirects: 0 });
    const html = await response.text();
    if (
      response.status() !== 200 ||
      /https?:|\/sign-in|pb1\.|browser-test|(?:csrf|command)" value="[^"]|authorization:|set-cookie:/i.test(html) ||
      !html.includes("Signed in as viewer")
    )
      throw new Error("Unexpected inbox example");
    pages.set(path, html);
  }
  const css = await (await request.get("/gallery.css")).text();
  const staging = info.outputPath("staging");
  mkdirSync(staging);
  const files: string[] = [];
  const phone = { width: 390, height: 844 };
  for (const viewport of [phone, { width: 320, height: 640 }, { width: 1366, height: 768 }]) {
    for (const colorScheme of ["light", "dark"] as const) {
      const record = viewport === phone && colorScheme === "light";
      const context = await browser.newContext({
        baseURL,
        viewport,
        colorScheme,
        javaScriptEnabled: false,
        serviceWorkers: "block",
        ...(record ? { recordVideo: { dir: info.outputPath("raw"), size: phone } } : {}),
      });
      const page = await context.newPage();
      const video = page.video();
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
            if (post ? route.request().postData() !== "command=&csrf=" : url.searchParams.get("everything") !== "1")
              return route.abort();
            return route.fulfill({
              status: 303,
              headers: { location: post ? "/gallery/inbox/thread" : "/gallery/inbox/thread-wide-unmarked" },
            });
          }
          const body = pages.get(url.pathname);
          return body && route.request().method() === "GET"
            ? route.fulfill({ contentType: "text/html", body })
            : route.abort();
        });
        async function capture(state: string) {
          const name = `${state}-${viewport.width}-${colorScheme}.png`;
          files.push(name);
          await page.screenshot({ path: join(staging, name) });
          if (record) await page.waitForTimeout(2200);
        }
        await page.goto("/gallery/inbox/filled");
        const avatars = page.locator(".mail-list .mail-avatar");
        await expect(avatars).toHaveText(["D", "D"]);
        const colour = colorScheme === "light" ? "rgb(109, 67, 214)" : "rgb(191, 163, 255)";
        await expect(avatars.first()).toHaveCSS("background-color", colour);
        await expect(avatars.last()).not.toHaveAttribute("data-role-colour");
        const open = page.getByRole("button", { name: /Open and receive/ });
        await open.focus();
        if (viewport === phone) await capture("list");
        await open.press("Enter");
        const selected = page.locator("#selected-copy");
        await expect(selected.locator(".mail-avatar")).toHaveCSS("background-color", colour);
        await expect(page.locator(".thread article .mail-avatar")).toHaveText(["D", "D"]);
        if (record) await page.waitForTimeout(2000);
        const earlier = page.locator(".thread-item").filter({ hasText: "Please confirm the paper size." });
        await expect(earlier.locator("footer strong")).toHaveText("New");
        await expect(selected.locator("footer strong")).toHaveText("Received");
        const summary = selected.locator("summary");
        const offset = () =>
          summary.evaluate((el) => {
            const time = el.closest("footer")?.querySelector("strong");
            if (!time) throw new Error("Missing status time");
            return el.getBoundingClientRect().top - time.getBoundingClientRect().top;
          });
        const closedOffset = await offset();
        await summary.press("Enter");
        await expect(selected.getByText("Current sender role: dispatch")).toBeVisible();
        await expect(selected.getByText("Session generation 2")).toBeVisible();
        await expect(selected.getByText("Received as owner")).toBeVisible();
        expect(await offset()).toBeCloseTo(closedOffset, 0);
        if (viewport.width !== 320) expect(await offset()).toBeLessThanOrEqual(0);
        const gap = await summary.evaluate((el) => {
          const facts = el.nextElementSibling;
          if (!facts) throw new Error("Missing Details text");
          return facts.getBoundingClientRect().top - el.getBoundingClientRect().bottom;
        });
        expect(gap).toBeGreaterThanOrEqual(6);
        expect(gap).toBeLessThanOrEqual(8);
        expect(await selected.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        if (viewport.width === 320) await selected.getByText("Received as owner").scrollIntoViewIfNeeded();
        await capture("details");
        if (viewport !== phone) continue;
        await page.getByRole("link", { name: "Everything with me in orders" }).press("Enter");
        const initials = page.locator(".thread article .mail-avatar");
        await expect(initials).toHaveText(["D", "D", "P"]);
        await expect(initials.last()).toHaveCSS(
          "background-color",
          colorScheme === "light" ? "rgb(8, 121, 106)" : "rgb(95, 220, 192)",
        );
        await expect(earlier.locator("footer strong")).toHaveText("New");
        await expect(selected.locator("footer strong")).toHaveText("Received");
        await capture("wide");
        if (!record) {
          await page.emulateMedia({ forcedColors: "active" });
          await expect(initials.first()).toBeVisible();
          await expect(initials.first()).toHaveCSS("forced-color-adjust", "auto");
          await selected.locator("summary").press("Enter");
          await expect(selected.getByText("Current sender role: dispatch")).toBeVisible();
          await capture("forced");
        }
      } finally {
        await context.close();
      }
      if (record) {
        if (!video) throw new Error("Missing journey");
        const source = info.outputPath("source.webm");
        await video.saveAs(source);
        encodeJourney(source, staging, "journey");
        for (const ext of ["gif", "webm"]) {
          renameSync(join(staging, `journey.${ext}`), join(staging, `roles.${ext}`));
          files.push(`roles.${ext}`);
        }
      }
    }
  }
  checkEvidence(staging, files);
  renameSync(staging, info.outputPath("shown"));
});
