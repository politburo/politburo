import { mkdirSync, writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { webCommand } from "./web-command.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });
const origin = "http://127.0.0.1:4174";
const owner = "Owner browser-test-only-synthetic-owner-12345";

async function fixture(workspace: string, mode: "single" | "exchange" = "single") {
  async function call<T>(operation: string, body: Record<string, unknown>, authorization = owner) {
    const response = await fetch(`${origin}/w/${workspace}/v1/${operation}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
      body: JSON.stringify(body),
    });
    if (response.status !== 200) throw new Error(`Example ${operation} refused (${response.status})`);
    const answer: { result: T } = await response.json();
    return answer.result;
  }
  const topology = "build";
  const applied = await call<{ positions: { id: string; key: string }[] }>("apply_topology", {
    commandId: "apply",
    topology,
    baseVersion: 0,
    document: {
      topology,
      teams: {
        app: { lead: { role: "lead" } },
        ...(mode === "exchange" ? { press: { editor: { role: "lead" } } } : {}),
      },
    },
  });
  const position = applied.positions.find((item) => item.key === "app/lead")?.id;
  if (!position) throw new Error("Missing lead");
  async function join(id: string | undefined, label: string) {
    const issued = await call<{ code: string }>("issue_enrolment_code", {
      commandId: `issue-${label}`,
      topology,
      position: id,
    });
    return call<{ token: string }>("report_in", { code: issued.code, commandId: `join-${label}` }, "");
  }
  const original = await join(position, "first");
  async function send(body: string, session = original) {
    await call(
      "send",
      {
        commandId: body.split(" ")[0],
        topology,
        kind: "inform",
        to: { kind: "person_role", role: "owner" },
        body,
        reference: "urn:sample",
      },
      `Bearer ${session.token}`,
    );
  }
  await send("First copy");
  if (mode === "exchange") {
    const other = applied.positions.find((item) => item.key === "press/editor")?.id;
    await send("Unrelated copy", await join(other, "other"));
    await send("Replacement copy", await join(position, "next"));
  } else await send("Second copy");
  return {
    send,
    position,
    answer: () =>
      call("send", {
        commandId: "answer",
        topology,
        kind: "inform",
        to: { kind: "position", position },
        body: "Answer to lead",
      }),
    close: () => call("close_workspace", { commandId: "close" }),
  };
}

for (const enabled of [true, false]) {
  test.describe(enabled ? "with script" : "without script", () => {
    test.use({ javaScriptEnabled: enabled });
    test("only choosing one row records a receipt across GET, prefetch, resize and Back", async ({ page }) => {
      const workspace = `sample-${crypto.randomUUID()}`;
      await fixture(workspace);
      const path = await webCommand(origin, owner.slice(6));
      await page.route(`${origin}/open-inbox`, (route) => route.fulfill({ status: 302, headers: { location: path } }));
      await page.goto(`${origin}/open-inbox`).catch(() => {
        throw new Error("Example sign-in failed");
      });
      await page.getByRole("button", { name: "Continue" }).click();
      await page.getByLabel("Filters", { exact: true }).click();
      await page.getByRole("combobox", { name: "Workspace" }).selectOption(workspace);
      await page.getByRole("button", { name: "Filter" }).click();
      await expect(page.locator(".frame-count")).toHaveText(/^2\+?$/);
      const list = page.url();
      const open = page.getByRole("button", { name: /Open and receive/ }).first();
      const action = await open.locator("..").getAttribute("action");
      if (!action) throw new Error("Missing action");
      const preview = await page.request.get(origin + action, { headers: { Purpose: "prefetch" } });
      expect(preview.status()).toBe(200);
      await page.reload();
      await page.setViewportSize({ width: 1366, height: 768 });
      await expect(page.getByRole("heading", { name: "With me", exact: true })).toHaveCount(0);
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.locator(".frame-count")).toHaveText(/^2\+?$/);
      await page.waitForLoadState("load");
      await open.focus();
      await page.keyboard.press("Enter");
      const detail = page.getByRole("article", { name: /Chosen message/ });
      await expect(detail).toBeFocused();
      await expect(page.locator(".mail-detail")).toContainText("Second copy");
      await expect(page.locator(".mail-detail")).toContainText("Received");
      await page.goBack();
      await expect(page).toHaveURL(list);
      await expect(page.locator(".frame-count")).toHaveText(/^1\+?$/);
      await expect(page.getByRole("button", { name: /Open and receive/ })).toHaveCount(1);
      if (enabled) await expect(page.getByRole("button", { name: /Open ·/ })).toBeFocused();
      // The only legacy boundary belongs to a workspace outside the checked list.
      await page.goto(`${origin}/workspaces?workspace=${workspace}&before=absent:${"a".repeat(64)}:100:10`);
      await expect(page.getByText("Older mail from both views")).toBeVisible();
      await expect(page.locator("[data-retry]")).toHaveAttribute("href", /combined=1/);
      await expect(page.locator(".mail-list")).not.toContainText("absent");
      await open.press("Enter");
      await expect(page.locator(".mail-detail")).toContainText("Received");
      expect(new URL(page.url()).searchParams.get("combined")).toBe("1");
      await page.locator(".mail-back").click();
      await expect(page.getByText("Older mail from both views")).toBeVisible();
      await expect(page.getByRole("button", { name: /Open and receive/ })).toHaveCount(0);
      await page.getByRole("link", { name: "To deal with", exact: true }).click();
      await expect(page).toHaveURL(`${origin}/workspaces?segment=open&workspace=${workspace}`);
    });
    test("inline reply keeps a single attempt through correction, recovery and a double tap", async ({
      page,
    }, info) => {
      const workspace = `inline-${crypto.randomUUID()}`;
      await fixture(workspace);
      const path = await webCommand(origin, owner.slice(6));
      await page.route(`${origin}/open-inbox`, (route) => route.fulfill({ status: 302, headers: { location: path } }));
      await page.goto(`${origin}/open-inbox`).catch(() => {
        throw new Error("Example sign-in failed");
      });
      await page.getByRole("button", { name: "Continue" }).click();
      await page.waitForURL(`${origin}/workspaces`);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${origin}/workspaces?workspace=${workspace}`);
      await page
        .getByRole("button", { name: /Open and receive/ })
        .first()
        .click();
      const exchange = page.url();
      const write = page.getByRole("textbox", { name: "Reply to app/lead" });
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const send = button("Send reply");
      await expect(write).toHaveAttribute("rows", enabled ? "1" : "3");
      await expect(write).toHaveCSS("resize", enabled ? "none" : "vertical");
      await expect(page.locator("#selected-copy details")).toContainText("Position ID");
      await expect(page.locator(".composer")).not.toContainText("Position ID");
      await expect(page.getByRole("radio", { name: "Inform" })).toBeChecked();
      const directive = page.getByRole("radio", { name: "Ask for work" });
      await directive.press("Space");
      await write.fill("On it.\nReady to print.");
      await page.getByText("Add a reference").press("Enter");
      const reference = page.getByRole("textbox", { name: "Reference (optional)" });
      await reference.fill("incomplete");
      if (enabled) {
        const discard = await button("Discard draft").boundingBox();
        const submit = await send.boundingBox();
        if (!discard || !submit) throw new Error("Missing controls");
        expect(discard.x + discard.width).toBeLessThan(submit.x);
      }
      await send.press("Enter");
      await expect(reference).toHaveAttribute("aria-invalid", "true");
      if (enabled) await expect(reference).toBeFocused();
      await expect(directive).toBeChecked();
      await expect(write).toHaveValue("On it.\nReady to print.");
      await reference.fill("urn:print:17");
      if (enabled) {
        await expect(page.locator("#reference-error")).toHaveCount(0);
        await write.fill("Correction before discard");
        await page.reload();
        await expect(write).toHaveValue("Correction before discard");
        await expect(reference).toHaveValue("urn:print:17");
        await button("Discard draft").click();
        await page.reload();
        await expect(write).toHaveValue("");
        await expect(reference).toHaveValue("");
        await expect(reference).not.toHaveAttribute("aria-invalid");
        await expect(page.locator("#reference-error")).toHaveCount(0);
        await expect(page.getByRole("radio", { name: "Inform" })).toBeChecked();
        // A different attempt on the same delivery still shows its own error.
        await directive.press("Space");
        await write.fill("On it.\nReady to print.");
        await reference.fill("different");
        await send.press("Enter");
        await expect(reference).toHaveAttribute("aria-invalid", "true");
        await expect(reference).toHaveValue("different");
        // The server renders this error before the controller restores the
        // draft. Edit only once the new document can save the correction.
        await expect(write).toHaveAttribute("rows", "1");
        await reference.fill("urn:print:17");
      }
      let posts = 0;
      page.on("request", (request) => {
        if (request.method() === "POST" && new URL(request.url()).searchParams.has("reply")) posts++;
      });
      const drop = async (commit: boolean) => {
        const started = performance.now();
        const events: { step: string; status: number; ms: number }[] = [];
        const note = (
          step: "submit" | "post1" | "post2" | "get1" | "get2" | "fulfilled" | "handler" | "failed",
          status = 0,
        ) => {
          events.push({ step, status, ms: Math.round(performance.now() - started) });
          mkdirSync(info.outputDir, { recursive: true });
          writeFileSync(info.outputPath("reply-timings.json"), JSON.stringify(events));
        };
        if (commit) note("submit");
        await page.route(
          `${origin}/workspaces?reply=1&segment=open&workspace=${workspace}`,
          async (route) => {
            try {
              if (commit) {
                note("handler");
                await Promise.all(
                  ([1, 2] as const).map(async (index) => {
                    try {
                      const result = await route.fetch({ maxRedirects: 0 });
                      note(index === 1 ? "post1" : "post2", result.status());
                      const location = result.headers().location;
                      if (result.status() !== 303 || !location) return;
                      const url = new URL(location, origin);
                      if (
                        url.origin !== origin ||
                        url.pathname !== "/workspaces" ||
                        url.searchParams.get("workspace") !== workspace ||
                        !url.searchParams.has("sent")
                      )
                        return;
                      const receipt = await page.request.get(url.href, { maxRedirects: 0 });
                      note(index === 1 ? "get1" : "get2", receipt.status());
                      if (receipt.status() === 409) {
                        const html = await receipt.text();
                        if (!html.includes("Reload inbox") || html.includes("Second answer.")) note("failed");
                      }
                    } catch {
                      note("failed");
                    }
                  }),
                );
              }
            } finally {
              await route.fulfill({ contentType: "text/html", body: "Connection lost" });
              if (commit) note("fulfilled");
            }
          },
          { times: 1 },
        );
        await send.press("Enter");
        await expect(page.getByText("Connection lost"), "The simulated disconnect did not reach the page.")
          .toBeVisible()
          .catch(async () => {
            const elapsed = Math.round(performance.now() - started);
            const focus = await page
              .evaluate(() => {
                const active = document.activeElement;
                // Row ids can carry delivery details. Only report fixed page ids.
                return {
                  tag: active?.tagName ?? "",
                  id: active?.matches("#message, #inbox, #selected-copy, #thread-title") ? active.id : "",
                };
              })
              .catch(() => ({ tag: "", id: "" }));
            throw new Error(
              `Disconnect missing after ${elapsed} ms. Focus: ${JSON.stringify(focus)}. Reply events: ${JSON.stringify(events)}`,
            );
          });
        if (commit) {
          const statuses = (prefix: string) =>
            events
              .filter((e) => e.step.startsWith(prefix))
              .map((e) => e.status)
              .sort();
          const timings = JSON.stringify(events);
          expect(
            events.some((e) => e.step === "failed"),
            timings,
          ).toBe(false);
          expect(statuses("post"), timings).toEqual([303, 303]);
          expect(
            [
              [200, 200],
              [200, 409],
            ],
            timings,
          ).toContainEqual(statuses("get"));
        }
        await page.goto(commit ? `${exchange}&sent=missing` : exchange);
        if (commit) await expect(page.getByText(/Result unconfirmed/)).toBeVisible();
        await expect(write).toHaveCount(0);
        await expect(page.locator(".reply-pending")).toContainText("Send unconfirmed");
        await expect(button("Check result")).toBeFocused();
        await page.keyboard.press("Enter");
      };
      if (enabled) {
        await reference.fill("bad");
        await drop(false);
        await expect(reference).toHaveAttribute("aria-invalid", "true");
        await expect(reference).toBeFocused();
        await expect(reference).toHaveValue("bad");
        await reference.fill("urn:print:17");
        await drop(false);
        await expect(page.locator(".reply-pending")).toContainText("Ready to print.");
        await button("Retry identical reply").press("Enter");
      } else await send.press("Enter");
      await page.waitForURL((url) => url.searchParams.has("sent"));
      const receipt = new URL(page.url());
      expect(receipt.searchParams.get("workspace")).toBe(workspace);
      expect(decodeURIComponent(receipt.href)).not.toMatch(/Ready|print/);
      const sentPosts = posts;
      await page.reload();
      expect(posts).toBe(sentPosts);
      await expect(page.locator(".thread-item").filter({ hasText: "Ready to print." })).toHaveCount(1);
      await expect(write).toHaveValue("");
      if (enabled) {
        await expect(write).toBeFocused();
        await write.fill("A newer draft");
        await page.reload();
        await expect(write).toHaveValue("A newer draft");
        await button("Discard draft").click();
        expect(posts).toBe(sentPosts);
      }
      await page
        .locator(".thread-bar")
        .getByRole("button", { name: /Mark done/ })
        .click();
      await expect(page.locator("#selected-copy")).toContainText("Done with message");
      // Done loads a new document. This scripted loss case depends on the
      // controller saving the attempt before the native form navigation.
      if (enabled) await expect(write).toHaveAttribute("rows", "1");
      await write.fill("Second answer.");
      if (enabled) await drop(true);
      else {
        await send.press("Enter");
        await expect(page.locator(".thread-item").last()).toContainText("Second answer.");
        await page.reload();
      }
      await expect(page.locator(".thread-item").filter({ hasText: "Second answer." })).toHaveCount(1);
      await expect(write).toHaveValue("");
      if (enabled) {
        await write.fill("Temporary");
        await button("Discard draft").click();
        await page.goto(exchange);
        await expect(write).toHaveValue("");
        await page.addInitScript(() =>
          Object.defineProperty(window, "sessionStorage", {
            get() {
              throw new Error("Unavailable");
            },
          }),
        );
        await page.reload();
        await expect(page.locator(".reply-warning")).toContainText("Copy your message");
      }
    });
    test("conversation names the position on both sides without exposing its id", async ({ page }) => {
      const workspace = `names-${crypto.randomUUID()}`;
      const { position, answer } = await fixture(workspace);
      await answer();
      const path = await webCommand(origin, owner.slice(6));
      await page.route(`${origin}/open-inbox`, (route) => route.fulfill({ status: 302, headers: { location: path } }));
      await page.goto(`${origin}/open-inbox`).catch(() => {
        throw new Error("Example sign-in failed");
      });
      await page.getByRole("button", { name: "Continue" }).click();
      await page.waitForURL(`${origin}/workspaces`);
      await page.goto(`${origin}/workspaces?workspace=${workspace}`);
      await page
        .getByRole("button", { name: /Open and receive/ })
        .first()
        .click();
      const thread = page.locator(".thread");
      await expect(thread.locator(".thread-item")).toHaveCount(3);
      expect((await page.locator("body").allInnerTexts()).some((text) => text.includes(position))).toBe(false);
      await expect(thread.locator("article .mail-address")).toHaveText([
        "app/lead → you",
        "app/lead → you",
        "→ app/lead",
      ]);
      await expect(thread.locator("article .mail-avatar")).toHaveText(["L", "L"]);
      await expect(thread.locator("details").first()).toContainText("Session generation 1");
    });
    test("the recorded position spans generations and widening keeps other mail New", async ({ page }) => {
      const workspace = `exchange-${crypto.randomUUID()}`;
      await fixture(workspace, "exchange");
      const path = await webCommand(origin, owner.slice(6));
      await page.route(`${origin}/open-inbox`, (route) => route.fulfill({ status: 302, headers: { location: path } }));
      await page.goto(`${origin}/open-inbox`).catch(() => {
        throw new Error("Example sign-in failed");
      });
      await page.getByRole("button", { name: "Continue" }).click();
      await page.waitForURL(`${origin}/workspaces`);
      await page.goto(`${origin}/workspaces?workspace=${workspace}`);
      await page
        .getByRole("button", { name: /Open and receive/ })
        .first()
        .press("Enter");
      const detail = page.locator(".mail-detail");
      await expect(detail.getByRole("heading", { name: "lead", exact: true })).toBeVisible();
      await expect(detail.locator(".thread-item")).toHaveCount(2);
      await expect(detail).not.toContainText("Unrelated copy");
      await expect(detail.locator(".thread-item details").first()).toContainText("Session generation 1");
      await expect(detail.locator(".thread-item details").last()).toContainText("Session generation 2");
      await detail.getByRole("button", { name: "Mark new messages received" }).click();
      await expect(detail.getByRole("status")).toContainText("1 message marked received");
      // Let the inbox controller finish restoring focus before moving it to the link.
      await page.waitForLoadState("load");
      if (enabled) await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
      const wider = detail.getByRole("link", { name: "Everything with me in build" });
      await wider.focus();
      await expect(wider).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(detail.getByRole("heading", { name: "With me" })).toBeVisible();
      await expect(detail.locator(".thread-item")).toHaveCount(3);
      await expect(detail.locator(".thread-item").filter({ hasText: "Unrelated copy" })).toContainText("New");
      await page.goBack();
      await expect(detail).not.toContainText("Unrelated copy");
    });
    test("another tab receives first, later mail stays New and Done is separate", async ({ page, context }) => {
      const workspace = `sample-${crypto.randomUUID()}`;
      const { send, close } = await fixture(workspace);
      await send("Third copy");
      const path = await webCommand(origin, owner.slice(6));
      await page.route(`${origin}/open-inbox`, (route) => route.fulfill({ status: 302, headers: { location: path } }));
      await page.goto(`${origin}/open-inbox`).catch(() => {
        throw new Error("Example sign-in failed");
      });
      await page.getByRole("button", { name: "Continue" }).click();
      await page.waitForURL(`${origin}/workspaces`);
      const list = `${origin}/workspaces?workspace=${workspace}`;
      await page.goto(list);
      await page
        .getByRole("button", { name: /Open and receive/ })
        .first()
        .click();
      await expect(page.getByRole("article", { name: /Chosen message/ })).toBeFocused();
      const detail = page.locator(".mail-detail");
      await expect(detail.locator(".thread-item")).toHaveCount(3);
      await expect(detail.getByRole("button", { name: /Mark done|Done with this message/ })).toHaveCount(1);
      const other = await context.newPage();
      await other.goto(list);
      await other
        .getByRole("button", { name: /Open and receive/ })
        .first()
        .click();
      await expect(other.locator("#selected-copy")).toContainText("Second copy");
      await other.close();
      await send("Later copy");
      await close();
      await detail.getByRole("button", { name: "Mark new messages received" }).press("Enter");
      await expect(detail.getByRole("status")).toContainText("2 messages marked received.");
      await expect(detail.locator(".thread-scope")).toContainText("Closed");
      await expect(detail.locator(".thread-item").last()).toContainText("Later copy");
      await expect(detail.locator(".thread-item").last()).toContainText("New");
      await expect(detail.getByRole("button", { name: /Mark done|Done with this message/ })).toHaveCount(1);
      await expect(detail.locator("details button")).toHaveCount(2);
      await detail.locator("summary").first().click();
      await expect(detail.getByRole("button", { name: /Mark done|Done with this message/ })).toHaveCount(2);
      await detail
        .locator(".thread-bar")
        .getByRole("button", { name: /Mark done/ })
        .click();
      await expect(detail.getByRole("status")).toContainText("Marked done");
      await expect(detail.locator("#selected-copy strong")).toHaveText("Done with message");
      await page.reload();
      await expect(detail.locator(".thread-item").last()).toContainText("New");
      await detail.getByRole("link", { name: "Back to inbox" }).click();
      await expect(page.getByRole("button", { name: /Open and receive/ })).toHaveCount(1);
    });
  });
}

test("repeated Retry fetches fresh answers and keeps the visible row on recovery", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 165 });
  const filling = await (await request.get("/gallery/inbox/recovering")).text();
  const filled = await (await request.get("/gallery/inbox/recovered")).text();
  let reads = 0;
  await page.route("**/workspaces?*", (route) => {
    reads++;
    return route.fulfill({ contentType: "text/html", body: reads < 3 ? filling : filled });
  });
  await page.goto("/gallery/inbox/partial");
  for (let i = 1; i <= 2; i++) {
    await page.locator(".mail-list").evaluate((list) => list.scrollTo(0, 0));
    const first = page.locator(".mail-row .mail-action").first();
    const action = page.locator(`#${await first.getAttribute("id")}`);
    const top = () => action.evaluate((el) => Math.round(el.getBoundingClientRect().top));
    const start = await top();
    await page.getByRole("link", { name: "Retry" }).click();
    await expect.poll(() => reads).toBe(i);
    await expect(page.locator(".mail-row")).toHaveCount(2);
    await expect(action).toBeFocused();
    await expect.poll(top).toBe(start);
  }
  await page.getByRole("link", { name: "Retry" }).click();
  await expect(page.locator(".coverage")).toBeHidden();
  await expect(page.locator(".mail-row")).toHaveCount(2);
  expect(reads).toBe(3);
});

for (const width of [390, 1366])
  for (const lost of [false, true]) {
    test(`keyboard Back from a scrolled lower row at ${width}px restores ${lost ? "the heading after lost access" : "row focus and scroll"}`, async ({
      page,
      request,
    }) => {
      await page.setViewportSize({ width, height: 640 });
      const sample = async (name: string) => (await request.get(`/gallery/inbox/${name}`)).text();
      const [filled, error] = await Promise.all([sample("many"), sample("error")]);
      const list = `/workspaces?topology=orders&before=shop:${"a".repeat(64)}:1798795900000:9`;
      let opened = false;
      await page.route("**/workspaces?*", (route) => {
        if (route.request().method() === "POST") {
          opened = true;
          return route.fulfill({ status: 303, headers: { location: "/gallery/inbox/many-selected" } });
        }
        return route.fulfill({ contentType: "text/html", body: opened && lost ? error : filled });
      });
      await page.goto(list);
      const row = page
        .locator(".mail-row")
        .nth(32)
        .getByRole("button", { name: /Open ·/ });
      await row.focus();
      const offset = await page.evaluate(() => document.querySelector(".mail-list")?.scrollTop ?? 0);
      expect(offset).toBeGreaterThan(0);
      await page.keyboard.press("Enter");
      await expect(page.locator("#message")).toBeFocused();
      if (width > 1000) await expect(page.locator('[aria-current="true"]')).toBeInViewport();
      await page.goBack();
      await expect(page).toHaveURL((url) => url.pathname + url.search === list);
      if (lost) {
        await expect(page.locator("#inbox")).toBeFocused();
        await expect(page.locator(".mail-row")).toHaveCount(0);
      } else {
        await expect(row).toBeFocused();
        await expect.poll(() => page.evaluate(() => document.querySelector(".mail-list")?.scrollTop ?? 0)).toBe(offset);
      }
    });
  }

test("40 rows show local times and switch panes without selecting", async ({ browser, baseURL }) => {
  if (!baseURL) throw new Error("Missing gallery");
  const context = await browser.newContext({
    baseURL,
    timezoneId: "America/Los_Angeles",
    viewport: { width: 1366, height: 768 },
  });
  try {
    const page = await context.newPage();
    await page.clock.setFixedTime(new Date("2027-01-01T11:00:00Z"));
    await page.goto("/gallery/inbox/many");
    const rows = page.locator(".mail-row");
    await expect(rows).toHaveCount(40);
    await expect(rows.first().locator("time")).toHaveText("01:30");
    await expect(rows.first().getByRole("button")).toHaveAccessibleDescription(
      "01:30 Check the cover before printing. urn:proof-17 · The proof is ready.",
    );
    await expect(rows.nth(2).locator("time")).toHaveText("Yesterday 23:30");
    await expect(rows.last().locator("time")).toContainText("2026");
    await expect(page.locator(".no-selection")).toBeVisible();
    await page.setViewportSize({ width: 1000, height: 768 });
    await expect(page.locator(".no-selection")).toBeHidden();
    await expect(page.locator("#message")).toHaveCount(0);
    await page.goto("/gallery/inbox/selected");
    await expect(page.locator("#message")).toBeFocused();
    await expect(page.locator("#message")).toHaveCSS("outline-style", "none");
    await page.setViewportSize({ width: 1001, height: 768 });
    await expect(page.locator(".mail-list")).toBeVisible();
    await page.route("**/gallery.css", async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, body: `${await response.text()}\n:root{--text-size:32px}` });
    });
    await page.reload();
    await expect(page.locator(".mail-list")).toBeHidden();
  } finally {
    await context.close();
  }
});

test("Back from a second wide selection restores the row and list scroll", async ({ page }) => {
  let treeReads = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/workspaces/tree") treeReads++;
  });
  await page.setViewportSize({ width: 1366, height: 640 });
  await page.route("**/workspaces?*", (route) =>
    route.fulfill({ status: 303, headers: { location: "/gallery/inbox/selected" } }),
  );
  await page.goto("/gallery/inbox/many-selected");
  await expect(page.locator("#message")).toBeFocused();
  const row = page.locator(".mail-row").nth(6).getByRole("button");
  await row.focus();
  const scroll = () => page.locator(".mail-list").evaluate((list) => list.scrollTop);
  const offset = await scroll();
  expect(offset).toBeGreaterThan(0);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/gallery\/inbox\/selected$/);
  await expect(page.locator("#message")).toBeFocused();
  await page.goBack();
  await expect(page).toHaveURL(/\/gallery\/inbox\/many-selected$/);
  await expect(row).toBeFocused();
  await expect.poll(scroll).toBe(offset);
  expect(treeReads).toBe(0);
});

test("forced colors keep the New marker visible against the row", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  await page.goto("/gallery/inbox/many");
  const dot = page.locator(".new-dot").first();
  await expect(dot).toBeVisible();
  await expect(dot).toHaveCSS("border-top-style", "solid");
  await expect(dot).toHaveCSS("border-top-width", "4px");
  const colors = await dot.evaluate((node) => {
    const row = node.closest(".mail-row");
    if (!row) throw new Error("Missing row");
    return [
      getComputedStyle(node).borderTopColor,
      getComputedStyle(row).backgroundColor,
      getComputedStyle(node).backgroundColor,
    ];
  });
  expect(colors[0]).not.toBe(colors[1]);
  expect(colors[0]).not.toBe(colors[2]);
});

test("With me opens at the chosen message below a long exchange", async ({ page }) => {
  await page.goto("/gallery/inbox/thread-long");
  const chosen = page.getByRole("article", { name: /Chosen message/ });
  await expect(chosen).toBeFocused();
  await expect(chosen).toBeInViewport();
  await expect(page.getByRole("link", { name: "Selected message" })).toHaveCount(0);
  await expect(chosen.locator("details")).toContainText("Session generation 2");
  await expect(chosen.locator(".mail-address")).not.toContainText("generation");
});

test("opening a long later reply leaves the chosen article visible below the header", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/gallery/inbox/thread-wide", async (route) => {
    const response = await route.fetch();
    const body = (await response.text()).replaceAll("The print run starts at noon.", "later ".repeat(450));
    await route.fulfill({ response, body });
  });
  await page.goto("/gallery/inbox/thread-wide");
  const selected = page.locator("#message");
  await expect(page.locator(".thread-item").last()).toContainText("later later");
  await expect(selected).toBeFocused();
  await expect
    .poll(() =>
      selected.evaluate((node) => {
        const box = node.getBoundingClientRect();
        const bar = document.querySelector(".thread-bar")?.getBoundingClientRect();
        const editor = document.querySelector(".composer")?.getBoundingClientRect();
        return box.top >= Math.max(0, bar?.bottom ?? 0) && box.bottom <= (editor?.top ?? innerHeight);
      }),
    )
    .toBe(true);
});

test.describe("delayed inbox frame", () => {
  test.beforeEach(async ({ page }) => {
    await page.clock.install({ time: new Date("2026-12-01T12:00:00Z") });
    await page.clock.pauseAt(new Date("2026-12-01T12:01:00Z"));
  });
  test("Enter sends once after focus moves to Send", async ({ page }) => {
    const actions: string[] = [];
    await page.route("**/workspaces?reply=1&segment=open", async (route) => {
      actions.push(new URLSearchParams(route.request().postData() ?? "").get("action") ?? "");
      await route.fulfill({ contentType: "text/html", body: "Submitted" });
    });
    await page.goto("/gallery/reply/write");
    const text = page.locator(".composer textarea");
    await expect(text).toHaveAttribute("rows", "1");
    await text.fill("Use matte paper.");
    await page.keyboard.press("Tab");
    const send = page.getByRole("button", { name: "Send reply", exact: true });
    await expect(send).toBeFocused();
    await page.clock.runFor(32);
    const focused = await send.evaluate((el) => document.activeElement === el);
    await page.keyboard.press("Enter");
    await expect.poll(() => ({ focused, actions })).toEqual({ focused: true, actions: ["send"] });
    await expect(page.getByText("Submitted")).toBeVisible();
  });
  test("reference field keeps focus", async ({ page }) => {
    await page.goto("/gallery/reply/write");
    const summary = page.getByText("Add a reference");
    await summary.press("Enter");
    await page.keyboard.press("Tab");
    const reference = page.locator("input[name=reference]");
    await expect(reference).toBeFocused();
    await page.clock.runFor(32);
    await expect(reference).toBeFocused();
  });
  test("the untouched conversation still focuses its heading", async ({ page }) => {
    await page.goto("/gallery/reply/write");
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    await page.clock.runFor(32);
    await expect(page.locator("#message")).toBeFocused();
  });
  for (const [choice, savedIndex, targetIndex] of [
    ["none", 18, 18],
    ["nearby", 18, 19],
    ["first", 18, 0],
    ["below", 1, 18],
    ["filter", 18, null],
  ] as const) {
    test(`keeps focus visible when restoring a saved row, choice: ${choice}`, async ({ page }) => {
      await page.goto("/gallery/inbox/many");
      const rows = page.locator(".mail-row .mail-action");
      const saved = rows.nth(savedIndex);
      await saved.evaluate((el) => history.replaceState({ inboxFocus: el.id, inboxTop: 156 }, ""));
      const filter = page.locator("input[name=topology]");
      const target = targetIndex === null ? filter : rows.nth(targetIndex);
      if (choice === "filter") {
        await page.getByLabel("Filters", { exact: true }).press("Enter");
        await filter.fill("orders");
      } else if (choice !== "none") await target.focus();
      await page.clock.runFor(32);
      await expect(target).toBeFocused();
      await expect(target).toBeInViewport({ ratio: 1 });
      if (choice === "none" || choice === "nearby") {
        expect(Math.abs((await saved.evaluate((el) => el.getBoundingClientRect().top)) - 156)).toBeLessThan(2);
      } else {
        await page.route("**/workspaces**", (route) => route.fulfill({ contentType: "text/html", body: "Opened" }));
        await page.keyboard.press("Enter");
        await expect(page.getByText("Opened")).toBeVisible();
        const params = new URL(page.url()).searchParams;
        if (choice === "filter") expect(params.get("topology")).toBe("orders");
        else expect(params.get("delivery")).toBe(`copy-${targetIndex}`);
      }
    });
  }
});

test("reply focus restoration respects a keyboard move to Retry before the next frame", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-12-01T12:00:00Z") });
  await page.clock.pauseAt(new Date("2026-12-01T12:01:00Z"));
  await page.goto("/gallery/reply/retry");
  await expect(page.locator(".composer")).toHaveAttribute("data-focus", "yes");
  const check = page.getByRole("button", { name: "Check result" });
  const retry = page.getByRole("button", { name: "Retry identical reply" });
  await check.focus();
  await page.keyboard.press("Tab");
  await expect(retry).toBeFocused();
  await page.clock.runFor(32);
  await expect(retry).toBeFocused();
  const actions: (string | null)[] = [];
  await page.route("**/workspaces?reply=1&segment=open", async (route) => {
    actions.push(new URLSearchParams(route.request().postData() ?? "").get("action"));
    await route.fulfill({ body: "Submitted" });
  });
  await page.keyboard.press("Enter");
  await page.waitForURL("**/workspaces?reply=1&segment=open");
  expect(actions).toEqual(["retry"]);
});

test("a failed attempt save stops submission and leaves the draft editable", async ({ page }) => {
  await page.goto("/gallery/reply/write");
  const field = page.locator(".composer textarea");
  await field.fill("Keep this draft");
  await page.locator(".composer").evaluate((form) => form.setAttribute("data-id", "example"));
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("Full", "QuotaExceededError");
    };
  });
  await page.route("**/workspaces?reply=1&segment=open", (route) => route.fulfill({ body: "Unexpected POST" }));
  await page.getByRole("button", { name: "Send reply" }).press("Enter");
  await expect(page.locator(".reply-warning")).toContainText("Nothing was sent");
  await expect(field).toBeEditable();
  await expect(field).toHaveValue("Keep this draft");
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem("politburo.reply.write") ?? "null").id)).toBe("");
});

test("an oversized paste stays editable without an uncheckable attempt", async ({ page }) => {
  await page.goto("/gallery/reply/write");
  const field = page.locator(".composer textarea");
  await field.fill("字".repeat(60000));
  await page.route("**/workspaces?reply=1&segment=open", (route) => route.fulfill({ body: "Unexpected POST" }));
  await page.getByRole("button", { name: "Send reply" }).press("Enter");
  await expect(page.locator(".reply-warning")).toContainText("64 KiB");
  await expect(field).toBeEditable();
  const limit = `${"字".repeat(21845)}x`;
  await field.fill(`${limit}x`);
  await page.getByRole("button", { name: "Send reply" }).press("Enter");
  await expect(page.locator(".reply-warning")).toContainText("64 KiB");
  await field.fill(limit);
  await expect(page.locator(".reply-warning")).toBeEmpty();
  await page.getByText("Add a reference").press("Enter");
  const reference = page.getByRole("textbox", { name: "Reference (optional)" });
  await reference.fill("x".repeat(2049));
  await page.getByText("Add a reference").press("Enter");
  await page.getByRole("button", { name: "Send reply" }).press("Enter");
  await expect(reference).toBeFocused();
  await expect(page.locator(".reply-warning")).toContainText("2,048");
  await reference.fill(`urn:${"x".repeat(2044)}`);
  await page.getByRole("button", { name: "Send reply" }).press("Enter");
  await page.waitForURL("**/workspaces?reply=1&segment=open");
});

test("a delayed send cannot lose its pending snapshot to editing or discard", async ({ page }) => {
  await page.goto("/gallery/reply/write");
  await page.locator(".composer").evaluate((form) => form.setAttribute("data-id", "example"));
  const field = page.locator(".composer textarea");
  await field.fill("Exact text");
  let release = () => {};
  const delay = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/workspaces?reply=1&segment=open", async (route) => {
    await delay;
    await route.fulfill({ contentType: "text/html", body: "Connection lost" });
  });
  const posted = page.waitForRequest("**/workspaces?reply=1&segment=open");
  await page.getByRole("button", { name: "Send reply" }).press("Enter", { noWaitAfter: true });
  await posted;
  try {
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.type("changed");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Space");
  } finally {
    release();
  }
  await expect(page.getByText("Connection lost")).toBeVisible();
  await page.goto("/gallery/reply/write");
  await expect(page.locator(".reply-pending")).toBeVisible();
  await expect(page.locator(".reply-pending .body")).toHaveText("Exact text");
  await expect(page.locator('[name="attempt"]')).toHaveValue("example");
});

test("stopping a held reply explains how to check the original attempt", async ({ page }) => {
  await page.goto("/gallery/reply/write");
  await page.locator(".composer").evaluate((form) => form.setAttribute("data-id", "original"));
  await page.locator(".composer textarea").fill("Check the proof");
  const actions: (string | null)[] = [];
  let release = () => {};
  const delay = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/workspaces?reply=1&segment=open", async (route) => {
    actions.push(new URLSearchParams(route.request().postData() ?? "").get("action"));
    await delay;
    await route.abort();
  });
  await page.evaluate(() =>
    document.addEventListener("submit", () => setTimeout(() => window.stop(), 100), { once: true }),
  );
  const posted = page.waitForRequest("**/workspaces?reply=1&segment=open");
  await page.getByRole("button", { name: "Send reply" }).press("Enter", { noWaitAfter: true });
  await posted;
  try {
    await expect(page.locator('.reply-warning[aria-live="polite"]')).toBeVisible();
    await expect(page.locator(".reply-warning")).toContainText("Check result");
    await expect(page.getByRole("button", { name: "Send reply" })).toHaveCount(0);
  } finally {
    release();
  }
  await page.goto("/gallery/reply/write");
  await expect(page.getByRole("button", { name: "Check result" })).toBeFocused();
  await expect(page.locator(".reply-pending .body")).toHaveText("Check the proof");
  await expect(page.locator('[name="attempt"]')).toHaveValue("original");
  expect(actions).toEqual(["send"]);
});

test("discard and reload clear stale reference errors while keeping newer corrections", async ({ page }) => {
  await page.goto("/gallery/reply/reference");
  const field = page.locator(".composer textarea");
  const reference = page.getByRole("textbox", { name: "Reference (optional)" });
  await expect(reference).toBeFocused();
  await page.getByRole("button", { name: "Discard draft" }).click();
  await expect.soft(reference).not.toHaveAttribute("aria-invalid");
  await expect.soft(reference).not.toHaveAttribute("aria-describedby");
  await expect.soft(page.locator("#reference-error")).toHaveCount(0);
  await field.fill("New wording");
  await reference.fill("urn:corrected");
  await page.reload();
  await expect(field).toHaveValue("New wording");
  await expect(reference).toHaveValue("urn:corrected");
  await expect(page.locator("#reference-error")).toHaveCount(0);
});

for (const javaScriptEnabled of [true, false]) {
  test.describe("unavailable reply refresh", () => {
    test.use({ javaScriptEnabled });
    test(`Back and Retry stay on the refused Older filter with script ${javaScriptEnabled}`, async ({ page }) => {
      await page.goto("/gallery/inbox/revoked");
      await expect(page.locator(".mail-row,option[value]:not([value=''])")).toHaveCount(0);
      await expect(page.locator(".frame-count")).toBeHidden();
      await expect(page.locator(".coverage")).toContainText("orders");
      await expect(page.locator(".coverage")).not.toContainText("shop");
      await expect(page.locator(".mail-help")).not.toContainText("Older workspaces");
      for (const selector of [".mail-back", "[data-retry]"]) {
        const href = await page.locator(selector).getAttribute("href");
        const params = new URL(href ?? "", page.url()).searchParams;
        expect(params.get("workspace")).toBe("shop");
        expect(params.get("topology")).toBe("orders");
        expect(params.getAll("before")).toEqual([expect.stringMatching(/^shop:/)]);
        expect(params.has("retry")).toBe(selector === "[data-retry]");
      }
    });
    test(`two Older cursors survive an overlapping reply with script ${javaScriptEnabled}`, async ({ page }) => {
      await page.goto("/gallery/reply/combined-unavailable");
      const check = page.getByRole("button", { name: "Check result" });
      if (javaScriptEnabled) await expect(check).toBeFocused();
      await expect(page.locator(".mail-row,.thread-item,.reply-edit,option[value]:not([value=''])")).toHaveCount(0);
      const back = await page.locator(".mail-back").getAttribute("href");
      const scope = new URL(back ?? "", page.url()).searchParams;
      expect(scope.has("workspace")).toBe(false);
      expect(scope.get("topology")).toBe("orders");
      expect(scope.getAll("before")).toHaveLength(2);
      await page.route("**/workspaces?reply=1&**", (route) => route.fulfill({ body: "Checked" }));
      const posted = page.waitForRequest("**/workspaces?reply=1&**");
      await check.press("Enter");
      const request = await posted;
      expect(new URL(request.url()).searchParams.getAll("before")).toEqual(scope.getAll("before"));
      expect(new URLSearchParams(request.postData() ?? "").get("action")).toBe("check");
    });
    test(`only the attempted reply can be checked with script ${javaScriptEnabled}`, async ({ page }) => {
      await page.goto("/gallery/reply/unavailable");
      await expect(page.locator(".reply-pending")).toContainText("Please print the cover");
      await expect(page.locator(".thread-item")).toHaveCount(0);
      await expect(page.locator(".reply-edit")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Retry identical reply" })).toHaveCount(0);
      const check = page.getByRole("button", { name: "Check result" });
      if (javaScriptEnabled) await expect(check).toBeFocused();
      const posted = page.waitForRequest("**/workspaces?reply=1&segment=open");
      await page.route("**/workspaces?reply=1&segment=open", (route) => route.fulfill({ body: "Checked" }));
      await check.press("Enter");
      const form = new URLSearchParams((await posted).postData() ?? "");
      expect(form.get("action")).toBe("check");
      expect(form.get("body")).toBe("Please print the cover on matte paper.");
    });
  });
}

test("checking an older pending reply preserves a newer draft or attempt", async ({ page }) => {
  const sample = async (state: string) => {
    const html = await (await page.request.get(`/gallery/reply/${state}`)).text();
    return html
      .replace(/data-draft="[^"]*"/, 'data-draft="write"')
      .replace('data-id=""', 'data-id="older"')
      .replace('data-previous=""', 'data-previous="older"');
  };
  const pending = await sample("pending");
  await page.route("**/gallery/reply/pending", (route) => route.fulfill({ contentType: "text/html", body: pending }));
  for (const id of ["", "newer"]) {
    for (const outcome of ["confirmed", "rejected"]) {
      await page.goto("/gallery/reply/write");
      const newer = { body: "A later answer", kind: "direct", reference: "urn:later", id };
      await page.evaluate((saved) => sessionStorage.setItem("politburo.reply.write", JSON.stringify(saved)), newer);
      await page.goto("/gallery/reply/pending");
      const check = page.getByRole("button", { name: "Check result" });
      await expect(check).toBeFocused();
      const read = () => page.evaluate(() => JSON.parse(sessionStorage.getItem("politburo.reply.write") ?? "null"));
      expect(await read()).toEqual(newer);
      const result = await sample(outcome);
      await page.route(
        "**/workspaces?reply=1&segment=open",
        (route) => route.fulfill({ contentType: "text/html", body: result }),
        {
          times: 1,
        },
      );
      await check.press("Enter");
      await expect(page.locator(".reply-result")).toContainText("Please print the cover");
      expect(await read()).toEqual(newer);
      await page.goto("/gallery/reply/write");
      if (id) await expect(page.locator(".reply-pending .body")).toHaveText(newer.body);
      else await expect(page.locator(".composer textarea")).toHaveValue(newer.body);
    }
  }
});

for (const javaScriptEnabled of [true, false]) {
  test.describe("confirmed result without a conversation", () => {
    test.use({ javaScriptEnabled });
    test(`show the exact outcome read-only with script ${javaScriptEnabled}`, async ({ page }) => {
      for (const state of ["confirmed", "rejected"]) {
        await page.goto(`/gallery/reply/${state}`);
        const result = page.locator(".reply-result");
        await expect(result).toContainText("Please print the cover on matte paper.");
        await expect(result).toContainText(state === "confirmed" ? "Reply sent." : "permission to send");
        await expect(page.locator(".thread-item,form.composer,.reply-edit")).toHaveCount(0);
      }
    });
  });
}

for (const javaScriptEnabled of [true, false]) {
  test.describe("inbox keyboard journey", () => {
    test.use({ javaScriptEnabled });
    test(`retry, receive and return with script ${javaScriptEnabled}`, async ({ page }) => {
      let posts = 0;
      await page.route("**/workspaces**", (route) => {
        const post = route.request().method() === "POST";
        if (post) posts++;
        const state = post ? "selected" : posts ? "received" : "filled";
        return route.fulfill({ status: 303, headers: { location: `/gallery/inbox/${state}` } });
      });
      await page.goto("/gallery/inbox/partial");
      await expect(page.locator(".coverage")).toContainText("Couldn’t reach studio");
      await page.getByRole("link", { name: "Retry" }).press("Enter");
      await expect(page.locator(".frame-count")).toHaveText("1");
      await expect(page.locator(".coverage")).toBeHidden();
      await page.getByRole("button", { name: /Open and receive/ }).press("Enter");
      await expect(page.locator(".mail-detail")).toContainText("Received");
      await page.getByRole("link", { name: "Back to inbox" }).press("Enter");
      await expect(page.locator(".frame-count")).toBeHidden();
      await expect(page.locator(".coverage")).toBeHidden();
      expect(posts).toBe(1);
    });
  });
}
