import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { checkEvidence, encodeJourney, encodeReplyStill } from "../evidence.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });
test("write a reply and a new message in the shared card", async ({ browser, request, baseURL }, info) => {
  test.setTimeout(180000);
  if (!baseURL) throw new Error("Missing gallery");
  const staging = info.outputPath("staging");
  mkdirSync(staging);
  const files: string[] = [];
  const samples = new Map<string, string>();
  for (const kind of ["reply", "message"]) {
    for (const state of ["write", "reference", "sent"]) {
      const path =
        kind === "reply"
          ? `/gallery/reply/${state}`
          : `/gallery/teams?workspace=shop&with=me&topology=publishing&position=proofreader&compose=${state}`;
      const response = await request.get(path, { maxRedirects: 0 });
      const html = await response.text();
      if (
        response.status() !== 200 ||
        response.headers()["set-cookie"] ||
        /pb1\.|set-cookie:|\/sign-in|browser-test|authorization:|(?:csrf|command)" value="[^"]|name="token"/i.test(
          html,
        ) ||
        !html.includes('data-controller="reply"')
      )
        throw new Error("Unexpected writing fixture");
      samples.set(`${kind}-${state}`, html);
    }
  }
  for (const width of [390, 900, 1366, 320])
    for (const theme of ["light", "dark", "journey"] as const) {
      const record = theme === "journey";
      if (record && width !== 390) continue;
      const viewport = { width, height: width === 390 ? 844 : width === 320 ? 640 : 768 };
      const context = await browser.newContext({
        viewport,
        colorScheme: record ? "light" : theme,
        ...(record ? { recordVideo: { dir: info.outputPath("raw"), size: viewport } } : {}),
      });
      const page = await context.newPage();
      const video = page.video();
      let kind = "reply";
      const text = "Please print the cover on matte paper.";
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== baseURL) return route.abort();
        if (route.request().method() === "POST") {
          const fields = new URLSearchParams(route.request().postData() ?? "");
          if (
            !record ||
            fields.get("action") !== "send" ||
            fields.get("body") !== text ||
            fields.get("reference") !== "urn:print:17" ||
            fields.get("kind") !== "direct"
          )
            return route.abort();
          const result = samples.get("reply-sent");
          if (!result) return route.abort();
          return route.fulfill({ contentType: "text/html", body: result });
        }
        if (width === 320 && url.pathname === "/gallery.css") {
          const response = await route.fetch();
          return route.fulfill({
            response,
            body: `${await response.text()}\n:root{--text-size:32px;--text-small:26px;--heading-1:34px;--heading-2:32px}`,
          });
        }
        if (url.pathname.startsWith("/assets/") || url.pathname === "/gallery.css") return route.continue();
        const body = samples.get(url.pathname.slice(1));
        return body ? route.fulfill({ contentType: "text/html", body }) : route.abort();
      });
      const card = page.locator("form.composer");
      const field = card.locator("textarea");
      const send = card.locator(".reply-send");
      async function show(state: string) {
        await page.goto(`${baseURL}/${kind}-${state}`);
        await expect(field).toHaveAttribute("rows", "1");
        await page.evaluate(() => document.fonts.ready);
        await card.evaluate((el) => el.scrollIntoView({ block: "end" }));
      }
      async function still(state: string) {
        if (record) {
          await page.waitForTimeout(1700);
          return;
        }
        await expect.poll(() => card.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        const name = `${kind}-${state}-${width}-${theme}.png`;
        encodeReplyStill(await page.screenshot(), join(staging, name));
        files.push(name);
      }
      try {
        for (kind of ["reply", "message"]) {
          await show("write");
          if (width === 390) await still("empty");
          await card.getByRole("radio", { name: "Ask for work" }).check();
          await card.getByText("Add a reference").press("Enter");
          const reference = card.getByLabel("Reference (optional)");
          await reference.fill("urn:print:17");
          await card.getByText("Add a reference").press("Enter");
          await field.focus();
          await page.keyboard.type(kind === "reply" ? text : "Please check the new cover.", { delay: record ? 55 : 0 });
          await page.keyboard.press("Tab");
          await expect(send).toBeFocused();
          const chip = card.locator(".reply-chip");
          await expect(chip).toHaveText("urn:print:17");
          await expect(chip).toBeVisible();
          await expect(chip).toHaveCSS("font-size", width === 320 ? "26px" : "13px");
          const align = await chip.evaluate((el) => {
            const outer = el.closest("summary")?.getBoundingClientRect();
            const inner = el.getBoundingClientRect();
            return (
              outer &&
              inner.left > outer.left &&
              Math.abs(outer.top + outer.height / 2 - inner.top - inner.height / 2) <= 1
            );
          });
          expect(align).toBe(true);
          if (width === 320) {
            const discard = card.getByRole("button", { name: "Discard draft" });
            await discard.evaluate((el) => el.scrollIntoView({ block: "center" }));
            await expect(discard).toBeInViewport({ ratio: 1 });
            await page.keyboard.press("Tab");
            await expect(discard).toBeFocused();
            await expect(discard).toBeInViewport({ ratio: 1 });
            await page.keyboard.press("Shift+Tab");
            await expect(send).toBeFocused();
            await expect(send).toBeInViewport({ ratio: 1 });
          }
          await still("filled");
          if (record) {
            await send.press("Enter");
            await expect(page.locator(".composer")).toHaveAttribute("data-state", "sent");
            await still("sent");
            break;
          }
          if (width === 390) {
            await show("reference");
            await expect(reference).toBeFocused();
            await still("error");
          }
        }
      } finally {
        await context.close();
      }
      if (record) {
        if (!video) throw new Error("Missing recording");
        const source = info.outputPath("send.webm");
        await video.saveAs(source);
        encodeJourney(source, staging, "send");
      }
    }
  checkEvidence(staging, [...files, "send.webm", "send.gif"]);
  renameSync(staging, info.outputPath("shown"));
});
