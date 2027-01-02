import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { checkEvidence, encodeJourney, encodeReplyStill } from "../evidence.ts";

test.use({ trace: "off", video: "off", screenshot: "off" });
test("Write to one checked recipient and confirm a lost answer", async ({ browser, baseURL, request }, info) => {
  test.setTimeout(180000);
  if (!baseURL) throw new Error("No gallery");
  const sources = new Map<string, string>();
  const states = [
    "before",
    "write",
    "numbered",
    "closed",
    "waiting",
    "reference",
    "refused",
    "pending",
    "retry",
    "sent",
    "vacant",
    "inform",
    "earlier",
    "retired",
    "retired-result",
  ];
  for (const example of states) {
    const query = new URLSearchParams({
      workspace: "shop",
      with: "me",
      topology: "publishing",
      position: example.startsWith("retired") ? "former-proofreader" : "proofreader",
    });
    if (example !== "before") query.set("compose", example);
    if (example === "closed" || example === "waiting") query.set("closed", "1");
    const response = await request.get(`/gallery/teams?${query}`, { maxRedirects: 0 });
    const html = await response.text();
    if (
      response.status() !== 200 ||
      response.headers()["set-cookie"] ||
      !html.includes("Teams · shop") ||
      /pb1\.|set-cookie:|\/sign-in|browser-test|authorization:|(?:csrf|command)" value="[^"]|name="token"/i.test(html)
    )
      throw new Error("Unexpected tree send example");
    sources.set(example, html);
  }
  const staging = info.outputPath("staging");
  mkdirSync(staging, { recursive: true });
  const files: string[] = [];
  for (const width of [390, 320, 1366])
    for (const pass of ["light", "dark", "journey"] as const) {
      const record = pass === "journey";
      if (record && width !== 390) continue;
      const colorScheme = record ? "light" : pass;
      const viewport = { width, height: width === 1366 ? 768 : width === 320 ? 640 : 844 };
      const context = await browser.newContext({
        viewport,
        colorScheme,
        ...(record ? { recordVideo: { dir: info.outputPath("raw"), size: viewport } } : {}),
      });
      const page = await context.newPage();
      const video = page.video();
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== baseURL) return route.abort();
        if (url.pathname === "/workspaces/tree" && route.request().method() === "POST") {
          const fields = new URLSearchParams(route.request().postData() ?? "");
          const action = fields.get("action");
          const next =
            action === "send" ? "pending" : action === "check" ? "retry" : action === "retry" ? "sent" : undefined;
          const body = next && sources.get(next);
          if (!body || fields.get("body") !== "Please check the new cover.") return route.abort();
          return route.fulfill({ contentType: "text/html", body });
        }
        if (route.request().method() !== "GET") return route.abort();
        if (width === 320 && url.pathname === "/gallery.css") {
          const response = await route.fetch();
          return route.fulfill({
            response,
            body: `${await response.text()}\n:root{--text-size:32px;--text-small:26px;--heading-1:34px;--heading-2:32px}`,
          });
        }
        if (url.pathname.startsWith("/assets/") || url.pathname === "/gallery.css") return route.continue();

        const body = url.pathname === "/workspaces/tree" && sources.get(url.searchParams.get("example") ?? "");
        return body ? route.fulfill({ contentType: "text/html", body }) : route.abort();
      });
      async function still(name: string) {
        await expect(page.locator("body")).toHaveCSS(
          "font-size",
          width === 320 ? "32px" : width === 390 ? "16px" : "15px",
        );
        await page.evaluate(() => document.fonts.ready);
        await expect
          .poll(() => page.locator("#position-detail").evaluate((n) => n.scrollWidth <= n.clientWidth + 1))
          .toBe(true);
        if (record) return page.waitForTimeout(1900);
        // Exercise every state at double text. Save the keyboard, retry and
        // permission examples alongside the full phone set, leaving room
        // for variation in the hosted browser's image and video encoding.
        if (width === 320 && !["filled", "retry", "permission"].includes(name)) return;
        const file = `${name}-${width}-${colorScheme}.png`;
        const mask = name === "blocked" ? [composer.locator("textarea")] : [];
        encodeReplyStill(await page.screenshot({ mask }), join(staging, file));
        files.push(file);
      }
      const composer = page.locator("[data-tree-send]");
      const root = `${baseURL}/workspaces/tree?example=`;
      async function show(name: string) {
        if (name === "earlier" || name === "retired")
          await page.evaluate(() =>
            sessionStorage.setItem(
              "politburo.reply.sample.1",
              JSON.stringify({ id: "example", kind: "inform", body: "Please check the new cover.", reference: "" }),
            ),
          );
        await page.goto(root + name);
        if (name === "earlier" || name === "retired")
          await expect(composer.getByRole("button", { name: "Check result for session 1" })).toBeVisible();
        if (name.startsWith("retired")) {
          await expect(page.locator(".tree-history")).toContainText("Retired in version 3");
          await expect(composer.locator("textarea, button[value=retry], button[value=send]")).toHaveCount(0);
          await expect(composer).toContainText("Please check the new cover.");
          if (name === "retired-result") await expect(composer).toContainText("The recipient changed");
        }
        if (name === "vacant") await expect(page.locator(".tree-history")).toContainText("Nobody bound");
        if (name === "before") await expect(composer).toHaveCount(0);
        else await expect(composer).toBeVisible();
        await page.evaluate(() => document.fonts.ready);
        if (name !== "before" && name !== "write") await composer.evaluate((n) => n.scrollIntoView({ block: "end" }));
        if (name === "earlier" || name === "retired")
          await composer.locator(".earlier-send").evaluate((n) => n.scrollIntoView({ block: "start" }));
        await still(name);
      }
      try {
        await show("before");
        await show("write");
        const text = composer.locator("textarea");
        await text.focus();
        await page.keyboard.type("Please check the new cover.", { delay: record ? 65 : 0 });
        await page.keyboard.press("Tab");
        await expect(composer.getByRole("button", { name: "Send message" })).toBeFocused();
        await still("filled");
        for (const [button, state] of [
          ["Send message", "pending"],
          ["Check result", "retry"],
          ["Retry identical message", "sent"],
        ] as const) {
          await composer.getByRole("button", { name: button }).click();
          await expect(composer.locator("[data-state]")).toHaveAttribute("data-state", state);
          await expect(page.locator(".thread .body").filter({ hasText: "Please check the new cover." })).toHaveCount(
            state === "sent" ? 1 : 0,
          );
          await composer.evaluate((n) => n.scrollIntoView({ block: "end" }));
          if (width !== 1366 || state === "sent") await still(state);
        }
        for (const state of [
          "numbered",
          "closed",
          "waiting",
          "reference",
          "refused",
          "vacant",
          "inform",
          "earlier",
          "retired",
          "retired-result",
        ]) {
          if (record) break;
          if (width === 1366 && state !== "numbered") continue;
          await show(state);
          if (state === "inform") {
            await page.evaluate(() =>
              sessionStorage.setItem(
                "politburo.reply.sample-inform",
                JSON.stringify({
                  id: "",
                  kind: "direct",
                  body: "Please check the new cover.",
                  reference: "",
                }),
              ),
            );
            await page.reload();
            await expect(composer).toContainText("Ask for work is unavailable");
            await composer.evaluate((n) => n.scrollIntoView({ block: "end" }));
            await still("permission");
            // No journey recording here. Clear the synthetic value before the
            // masked still, leaving only the actual warning from the editor.
            await text.evaluate((field: HTMLTextAreaElement) => {
              field.value = `pbsi_sample.${"0".repeat(64)}`;
              field.dispatchEvent(new Event("input", { bubbles: true }));
              field.value = "";
            });
            await expect(composer).toContainText("Remove the standing invite");
            await composer.evaluate((n) => n.scrollIntoView({ block: "end" }));
            await still("blocked");
          }
        }
      } finally {
        await context.close();
      }
      if (record) {
        if (!video) throw new Error("Missing journey");
        await video.saveAs(info.outputPath("send.webm"));
        encodeJourney(info.outputPath("send.webm"), staging, "send");
      }
    }
  checkEvidence(staging, [...files, "send.webm", "send.gif"]);
  renameSync(staging, info.outputPath("shown"));
});
