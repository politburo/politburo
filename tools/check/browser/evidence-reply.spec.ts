import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, type Locator, test } from "@playwright/test";
import { checkEvidence, encodeJourney, encodeReplyStill } from "../evidence.ts";

function checkResultStyle(button: Locator) {
  return button.evaluate((el) => {
    const style = getComputedStyle(el);
    return [
      style.backgroundColor,
      style.color,
      style.border,
      style.borderRadius,
      style.padding,
      style.font,
      style.minHeight,
      style.cursor,
      style.width,
      style.height,
    ];
  });
}

test.use({ trace: "off", screenshot: "off", video: "off" });
test("send and recover a fixed reply inline without sign-in values", async ({ browser, baseURL, request }, info) => {
  test.setTimeout(150000);
  if (!baseURL) throw new Error("Missing gallery");
  const pages = new Map<string, string>();
  for (const state of [
    "reload",
    "older",
    "unavailable",
    "confirmed",
    "rejected",
    "replaced",
    "person",
    "returned",
    "thread",
    "write",
    "direct",
    "long",
    "reference",
    "pending",
    "retry",
    "refused",
    "sent",
  ]) {
    const scoped = ["write", "reference", "pending", "retry", "sent", "unavailable"].includes(state);
    const url =
      state === "thread" || state === "older"
        ? `/gallery/inbox/${state}`
        : `/gallery/reply/${scoped ? "scoped-" : ""}${state}`;
    const response = await request.get(url, { maxRedirects: 0 });
    const html = await response.text();
    if (
      response.status() !== (state === "reload" ? 409 : 200) ||
      response.headers()["set-cookie"] ||
      /https?:|\/sign-in|pb1\.|browser-test|(?:csrf|command|id)" value="[^"]|authorization:|set-cookie:/i.test(html) ||
      !(state === "reload" ? html.includes("Reload inbox") : html.includes("Signed in as viewer"))
    )
      throw new Error("Unexpected reply fixture");
    pages.set(state, html);
  }
  const staging = info.outputPath("staging");
  mkdirSync(staging);
  const files: string[] = [];
  const css = await (await request.get("/gallery.css")).text();
  for (const viewport of [
    { width: 390, height: 844 },
    { width: 1366, height: 768 },
    { width: 320, height: 640 },
  ]) {
    for (const colorScheme of ["light", "dark"] as const) {
      const narrow = viewport.width === 320;
      const record = colorScheme === "light" && viewport.width === 390;
      const context = await browser.newContext({
        baseURL,
        viewport,
        colorScheme,
        javaScriptEnabled: true,
        serviceWorkers: "block",
        forcedColors: narrow ? "active" : "none",
        ...(record ? { recordVideo: { dir: info.outputPath("raw"), size: viewport } } : {}),
      });
      let state = "write";
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      const video = page.video();
      try {
        await context.route("**/*", (route) => {
          const url = new URL(route.request().url());
          if (url.origin !== baseURL) return route.abort();
          if (url.pathname === "/gallery.css")
            return route.fulfill({
              contentType: "text/css",
              body: narrow ? `${css}\n:root{--text-size:32px;--text-small:26px}` : css,
            });
          if (url.pathname.startsWith("/assets/") && url.pathname.endsWith(".js")) return route.continue();
          if (!["/gallery/inbox/thread", "/gallery/reply/scoped-sent", "/workspaces"].includes(url.pathname))
            return route.abort();
          if (state === "sent" && route.request().method() === "POST") {
            url.searchParams.delete("reply");
            url.searchParams.set("in", "shop");
            url.searchParams.set("delivery", "one");
            url.searchParams.set("sent", "example");
            return route.fulfill({ status: 303, headers: { location: `/gallery/reply/scoped-sent${url.search}` } });
          }
          return route.fulfill({
            status: state === "reload" ? 409 : 200,
            contentType: "text/html",
            body: pages.get(state) ?? "",
          });
        });
        const capture = async (name = state, target = page) => {
          if (name !== "thread") {
            await expect(target.locator("body")).not.toContainText(/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/i, {
              useInnerText: true,
            });
          }
          expect(await target.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
          if (viewport.width === 390 || (colorScheme === "light" && (name === "write" || name === "thread"))) {
            const file = `reply-${name}-${viewport.width}-${colorScheme}.png`;
            encodeReplyStill(await target.screenshot({ fullPage: true }), join(staging, file));
            files.push(file);
          }
          if (record && target === page) await page.waitForTimeout(2350);
        };
        const open = async (name: string) => {
          state = name;
          await page.goto("/gallery/inbox/thread");
          if (name !== "thread") await expect(page.locator(".composer textarea")).toHaveAttribute("rows", "1");
          await page.locator(".mail-detail").evaluate((pane) => {
            pane.scrollTop = pane.scrollHeight;
          });
          await capture();
        };
        const next = async (label: string, destination: string) => {
          state = destination;
          await page.getByRole("button", { name: label, exact: true }).press("Enter");
          await expect(page.locator(".composer")).toHaveAttribute("data-state", destination);
          await expect(page.locator(".composer[data-focus]")).toBeVisible();
          await capture();
        };
        await open("thread");
        await open("write");
        const text = page.getByRole("textbox", { name: "Reply to app/dispatch" });
        await text.fill("Please print the cover on matte paper.");
        await page.getByRole("radio", { name: "Ask for work" }).press("Space");
        await page.getByText("Add a reference").press("Enter");
        const reference = page.getByRole("textbox", { name: "Reference (optional)" });
        await reference.fill("incomplete");
        await next("Send reply", "reference");
        await expect(reference).toBeFocused();
        await reference.fill("urn:print:17");
        await capture("direct");
        await next("Send reply", "pending");
        const inConversation = await checkResultStyle(page.getByRole("button", { name: "Check result" }));
        await next("Check result", "retry");
        await next("Retry identical reply", "sent");
        await expect(text).toHaveValue("");
        if (viewport.width === 390) {
          const receipt = new URL(page.url());
          expect(receipt.searchParams.get("sent")).toBe("example");
          expect(receipt.searchParams.get("workspace")).toBe("shop");
          expect(receipt.searchParams.get("topology")).toBe("orders");
          expect(receipt.searchParams.has("before")).toBe(true);
          state = "older";
          await page.getByRole("link", { name: "Back to inbox" }).click();
          await expect(page.locator("select[name=workspace]")).toHaveValue("shop");
          await expect(page.locator("input[name=topology]")).toHaveValue("orders");
          expect(new URL(page.url()).searchParams.has("before")).toBe(true);
          await capture();
        }
        state = "reload";
        await page.goto("/gallery/inbox/thread");
        const reload = page.getByRole("link", { name: "Reload inbox" });
        await reload.focus();
        await capture();
        state = "older";
        await reload.press("Enter");
        await expect(page.locator("select[name=workspace]")).toHaveValue("shop");
        if (record) await page.close();
        if (viewport.width === 390) {
          const extra = record ? await context.newPage() : page;
          for (const name of record ? ["long", "refused", "replaced", "person", "returned"] : ["long", "refused"]) {
            state = name;
            await extra.goto("/gallery/inbox/thread");
            if (name === "person" || name === "returned") {
              await expect(extra.locator(".composer")).toHaveCount(0);
              await expect(extra.locator(".cannot-reply")).toBeVisible();
            } else await expect(extra.locator("textarea")).toHaveAttribute("rows", "1");
            await extra.locator(".mail-detail").evaluate((pane) => {
              pane.scrollTop = pane.scrollHeight;
            });
            await capture(name, extra);
          }
          await extra.evaluate(() => sessionStorage.clear());
          state = "unavailable";
          await extra.goto("/gallery/inbox/thread");
          const checkResult = extra.getByRole("button", { name: "Check result" });
          await expect(checkResult).toBeFocused();
          expect(await checkResultStyle(checkResult)).toEqual(inConversation);
          await capture(state, extra);
          for (const result of ["confirmed", "rejected"]) {
            state = result;
            await extra.goto("/gallery/inbox/thread");
            await expect(extra.locator(".reply-result")).toBeVisible();
            await capture(state, extra);
          }
          state = "write";
          await extra.goto("/gallery/inbox/thread");
          const draft = extra.locator(".composer textarea");
          await expect(draft).toHaveAttribute("rows", "1");
          const send = extra.getByRole("button", { name: "Send reply" });
          const warning = extra.locator(".reply-warning");
          await draft.fill("Check the proof.");
          await extra.evaluate(() => {
            document.addEventListener("submit", (event) => event.preventDefault(), { once: true });
          });
          await send.press("Enter");
          await expect(warning).toContainText("Check result");
          await capture("waiting", extra);
          await extra.goto("/gallery/inbox/thread");
          await expect(draft).toHaveAttribute("rows", "1");
          await draft.fill("The proof is ready. ".repeat(3300));
          await send.press("Enter");
          await expect(warning).toContainText("64 KiB");
          await capture("oversize", extra);
          await draft.fill("Please print the cover on matte paper.");
          await extra.evaluate(() => {
            Storage.prototype.setItem = () => {
              throw new DOMException("Full", "QuotaExceededError");
            };
          });
          await send.press("Enter");
          await expect(warning).toContainText("Nothing was sent");
          await capture("storage", extra);
        }
      } finally {
        await context.close();
      }
      if (record) {
        if (!video) throw new Error("Missing recording");
        const source = info.outputPath("source.webm");
        await video.saveAs(source);
        encodeJourney(source, staging, "reply");
      }
    }
  }
  const noScript = await browser.newContext({
    baseURL,
    viewport: { width: 390, height: 844 },
    javaScriptEnabled: false,
    serviceWorkers: "block",
    colorScheme: "light",
  });
  try {
    const actions: string[] = [];
    await noScript.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== baseURL) return route.abort();
      if (url.pathname === "/gallery.css") return route.fulfill({ contentType: "text/css", body: css });
      if (url.pathname === "/workspaces" && route.request().method() === "POST") {
        const form = new URLSearchParams(route.request().postData() ?? "");
        const action = form.get("action");
        if (
          (action !== "send" && action !== "check") ||
          form.get("body") !== "Please print the cover on matte paper." ||
          form.get("kind") !== "direct" ||
          form.get("reference") !== "urn:print:17" ||
          url.searchParams.get("workspace") !== "shop" ||
          url.searchParams.get("topology") !== "orders" ||
          !url.searchParams.has("before")
        )
          return route.abort();
        actions.push(action);
        return route.fulfill({
          contentType: "text/html",
          body: pages.get(action === "send" ? "unavailable" : "confirmed") ?? "",
        });
      }
      if (url.pathname !== "/gallery/reply/write") return route.abort();
      return route.fulfill({ contentType: "text/html", body: pages.get("write") ?? "" });
    });
    const page = await noScript.newPage();
    await page.goto("/gallery/reply/write");
    await expect(page.locator("textarea")).toHaveAttribute("rows", "3");
    const file = "reply-noscript-390-light.png";
    encodeReplyStill(await page.screenshot(), join(staging, file));
    files.push(file);
    await page.locator("textarea").fill("Please print the cover on matte paper.");
    await page.getByRole("radio", { name: "Ask for work" }).check();
    await page.getByText("Add a reference").click();
    await page.getByRole("textbox", { name: "Reference (optional)" }).fill("urn:print:17");
    await page.getByRole("button", { name: "Send reply", exact: true }).click();
    const check = page.getByRole("button", { name: "Check result" });
    await expect(check).toBeVisible();
    await expect(page.locator(".thread-item,.reply-edit")).toHaveCount(0);
    const pending = "reply-overlap-390-light.png";
    encodeReplyStill(await page.screenshot(), join(staging, pending));
    files.push(pending);
    await check.click();
    await expect(page.locator(".reply-result")).toContainText("Reply sent.");
    expect(actions).toEqual(["send", "check"]);
  } finally {
    await noScript.close();
  }
  checkEvidence(staging, [...files, "reply.webm", "reply.gif"]);
  renameSync(staging, info.outputPath("shown"));
});
