import { expect, type Page, type Response, test } from "@playwright/test";
import { webCommand } from "./web-command.ts";

const origin = "http://127.0.0.1:4174";
const owner = "browser-test-only-synthetic-owner-12345";
test.use({ trace: "off", screenshot: "off", video: "off" });

async function workspace(name: string) {
  async function call<T>(operation: string, body: object, authorization = `Owner ${owner}`): Promise<T> {
    const response = await fetch(`${origin}/w/${name}/v1/${operation}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization },
      body: JSON.stringify(body),
      redirect: "error",
    });
    if (!response.ok) throw new Error(`Local ${operation} failed (${response.status})`);
    const result: { result: T } = await response.json();
    return result.result;
  }
  const topology = "build";
  const apply = await call<{ positions: { id: string }[] }>("apply_topology", {
    commandId: "create",
    topology,
    baseVersion: 0,
    document: { topology, teams: { app: { lead: { role: "lead" } } } },
  });
  const position = apply.positions[0]?.id;
  if (!position) throw new Error("Local position missing");
  const { code } = await call<{ code: string }>("issue_enrolment_code", { commandId: "issue", topology, position });
  const session = await call<{ token: string }>("report_in", { commandId: "join", code });
  return (body: string, reference?: string) =>
    call(
      "send",
      {
        commandId: body.split("\n")[0],
        topology,
        to: { kind: "person_role", role: "owner" },
        kind: "inform",
        body,
        reference,
      },
      `Bearer ${session.token}`,
    );
}

async function signIn(page: Page) {
  const path = await webCommand(origin, owner);
  await page.route(`${origin}/local-open`, (route) => route.fulfill({ status: 302, headers: { location: path } }), {
    times: 1,
  });
  await page.goto(`${origin}/local-open`).catch(() => {
    throw new Error("Local sign-in failed");
  });
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page).toHaveURL(`${origin}/workspaces`);
}

for (const enabled of [true, false]) {
  test.describe(enabled ? "live preview" : "plain preview", () => {
    test.use({ javaScriptEnabled: enabled });
    test("withholds a reference with a username from the whole row", async ({ page }) => {
      const name = `live-${crypto.randomUUID()}`;
      const send = await workspace(name);
      await signIn(page);
      await page.goto(`${origin}/workspaces?workspace=${name}`);
      if (enabled) await expect(page.locator("#status")).toHaveText(/Live|Coverage incomplete/);
      await send("Example\nStill visible", "https://sample-person@example.invalid/");
      if (!enabled) await page.reload();
      const row = page.locator(".mail-row");
      const action = row.getByRole("button");
      await expect(row.locator(".mail-second")).toHaveText("Still visible");
      await expect(action).toHaveAccessibleDescription(/Still visible/);
      await expect(action).not.toHaveAccessibleName(/sample-person/);
      await expect(action).not.toHaveAccessibleDescription(/sample-person/);
      expect(await row.evaluate((node) => node.outerHTML.includes("sample-person"))).toBe(false);
      await action.click();
      await expect(page.locator(".mail-detail")).toContainText("an address that may hold a credential, not shown");
    });
  });
}

test("an ordinary inbox follows a local delivery without opening the message", async ({ page }) => {
  const name = `live-${crypto.randomUUID()}`;
  const send = await workspace(name);
  const sockets: string[] = [];
  let updates = 0;
  page.on("websocket", (socket) => sockets.push(new URL(socket.url()).pathname));
  page.on("request", (request) => {
    if (new URL(request.url()).searchParams.get("live") === "refresh") updates++;
  });
  await signIn(page);
  await page.goto(`${origin}/workspaces?workspace=${name}`, { waitUntil: "commit" });
  const baseline = updates;
  const started = sockets.length;
  await expect.poll(() => updates - baseline, { timeout: 15000 }).toBe(1);
  await expect(page.locator("#status")).toHaveText(/Live|Coverage incomplete/);
  expect(sockets.slice(started)).toEqual(["/workspaces"]);
  await send("after-connection");
  await expect(page.getByText("after-connection", { exact: true })).toHaveCount(1);
  expect(updates - baseline).toBe(2);
  const row = page.locator(".mail-row");
  await expect(row).toHaveAttribute("data-new", "yes");
  await row.getByRole("button").click();
  await expect(page.locator(".mail-row")).toHaveAttribute("data-new", "no");
  const draft = page.locator(".composer textarea");
  await draft.fill("keep this draft");
  await send("another-delivery");
  await expect(page.locator(".mail-detail").getByText("another-delivery", { exact: true })).toBeVisible();
  await expect(draft).toHaveValue("keep this draft");
  await expect(draft).toBeFocused();
  await expect(page.locator('.mail-row[data-new="yes"]')).toHaveCount(1);
});

test.describe("ordinary inbox without script", () => {
  test.use({ javaScriptEnabled: false });
  test("remains navigable without opening a socket", async ({ page }) => {
    let sockets = 0;
    page.on("websocket", () => sockets++);
    await signIn(page);
    await page.reload();
    await expect(page.getByLabel("Filters", { exact: true })).toBeVisible();
    expect(sockets).toBe(0);
  });
});

for (const click of [true, false])
  test(`a pending thread cannot overwrite a newer delivery after a disclosure, click ${click}`, async ({ page }) => {
    const name = `live-${crypto.randomUUID()}`;
    const send = await workspace(name);
    await send("first");
    await signIn(page);
    await page.goto(`${origin}/workspaces?workspace=${name}`);
    await page.locator(".mail-row button").click();
    const detail = page.locator(".mail-detail");
    const toggle = detail.getByText("Add a reference", { exact: true });
    await expect(page.locator("#status")).toHaveText(/Live|Coverage incomplete/);
    await toggle.click();
    const reference = detail.locator('input[name="reference"]');
    await reference.fill("urn:example");
    await detail.locator("textarea").fill("keep");
    await send("second");
    const more = page.getByText("New messages", { exact: true });
    await expect(more).toBeVisible();
    if (click) {
      await more.press("Enter");
      await expect(more).toBeHidden();
      await expect(detail.getByText("second", { exact: true })).toBeVisible();
      await expect(reference).toBeVisible();
      await expect(reference).toHaveValue("urn:example");
      await expect(detail.locator("textarea")).toHaveValue("keep");
      await expect(detail.locator(".thread-item article").last()).toBeFocused();
    }
    await detail.locator(".reply-reference summary").click();
    await detail.locator("textarea").fill("keep");
    await send("third");
    await expect(detail.getByText("third", { exact: true })).toBeVisible();
    if (await more.isVisible()) await more.click();
    await expect(detail.getByText("third", { exact: true })).toBeVisible();
    await expect(detail.locator("textarea")).toHaveValue("keep");
  });

test("an oversized open on Back offers ordinary checked navigation", async ({ page }) => {
  const name = `live-${crypto.randomUUID()}`;
  const send = await workspace(name);
  await send("protected");
  await signIn(page);
  await page.goto(`${origin}/workspaces?workspace=${name}`);
  await expect(page.locator("#status")).toHaveText(/Live|Coverage incomplete/);
  await page.route("**/workspaces?*live=open*", (route) => route.fulfill({ status: 409 }));
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  });
  const reload = page.getByRole("link", { name: "Reload inbox" });
  await expect(reload).toBeVisible();
  await expect(page.getByText("protected", { exact: true })).toBeHidden();
  await reload.click();
  await expect(page.getByText("protected", { exact: true })).toBeVisible();
});

for (const scenario of ["confirmed panes", "partial access", "complete removal", "selected first", "held upgrade"]) {
  test(`return while refresh is held: ${scenario}`, async ({ page, request }) => {
    const sample = await request.get("/gallery/reply/live-thread");
    expect(sample.ok()).toBe(true);
    const html = (await sample.text()).replace(
      'data-controller="inbox"',
      'data-controller="inbox" data-reader="example"',
    );
    let returning = false;
    const posts: string[] = [];
    await page.routeWebSocket("**/*", () => {});
    await page.route("**/workspaces?*", async (route) => {
      const req = route.request();
      const action = new URL(req.url()).searchParams.get("live");
      if (!action) return route.fulfill({ contentType: "text/html", body: html });
      if (action === "open") {
        const partial = returning && scenario === "partial access";
        const names = !returning
          ? ["shop"]
          : partial || scenario === "complete removal"
            ? ["visible"]
            : scenario === "held upgrade"
              ? ["visible", "shop"]
              : ["a", "b", "c", "d", "shop"];
        return route.fulfill({
          json: {
            coverage: partial ? "subtotal" : "known",
            continuity: "example",
            form: { page: "example", revision: 0, csrf: "" },
            refresh: "/workspaces?live=refresh",
            sockets: names.map((workspace) => ({ workspace, address: `/socket/${workspace}` })),
          },
        });
      }
      if (returning) {
        posts.push(new URLSearchParams(req.postData() ?? "").get("workspace") ?? "");
        return;
      }
      return route.fulfill({
        json: {
          workspace: "shop",
          parent: 0,
          parentProof: "",
          form: { page: "example", revision: 1, csrf: "" },
          rows: [{ workspace: "shop", delivery: "one" }],
          fragment: html,
          unread: 1,
        },
      });
    });
    await page.goto("/workspaces?in=shop&delivery=one");
    await expect(page.locator("#status")).toHaveText("Live");
    const draft = page.locator(".composer textarea");
    await draft.fill("Still writing");
    await expect(page.locator(".frame-count")).toHaveText("1");
    await expect(page.locator("[data-freshness]")).toHaveText("Live");
    await expect(page.locator(".mail-teams a")).toHaveText(["shop"]);
    await page.locator(".mail-row").evaluate((row) => {
      const copy = row.cloneNode(true);
      if (!(copy instanceof HTMLElement)) throw new Error("Missing row");
      const form = copy.querySelector("form");
      if (!form) throw new Error("Missing row action");
      form.action = "/workspaces?in=refused&delivery=two";
      row.after(copy);
    });
    if (scenario === "held upgrade") {
      await page.clock.install();
      await page.evaluate(() => {
        class Delayed {
          onopen?: () => void;
          constructor(url: string) {
            if (new URL(url).pathname === "/socket/shop") document.title = "Holding selection";
            else queueMicrotask(() => this.onopen?.());
          }
          close() {
            document.title = "Closed selection";
          }
        }
        Object.defineProperty(window, "WebSocket", { value: Delayed });
      });
    }
    returning = true;
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    if (scenario === "held upgrade") {
      await expect(page).toHaveTitle("Holding selection");
      await page.clock.fastForward(15000);
      await expect(page.locator("[data-live-retry]")).toBeVisible({ timeout: 1500 });
      await expect.poll(() => posts).toEqual(["visible"]);
      await expect(page).toHaveTitle("Closed selection");
      return;
    }
    await expect.poll(() => posts.length).toBe(1);
    if (scenario === "selected first") {
      expect(posts).toEqual(["shop"]);
      return;
    }
    await expect(page.locator("#status")).toContainText("Checking inbox");
    await expect(page.locator(".mail-panes")).toBeVisible({ timeout: 1000 });
    await expect(page.locator('.mail-row form[action*="refused"]')).toHaveCount(0);
    if (scenario === "partial access" || scenario === "complete removal") {
      await expect(page.locator(".mail-teams a")).toHaveText(["visible"]);
      await expect(page.locator(".frame-count")).toHaveAttribute("hidden", "");
      const coverage = page.locator(".coverage");
      await expect(coverage).not.toContainText(/1 unread|Known workspaces|shop|refused/, { timeout: 1000 });
      await expect(page.locator('option[value="shop"]')).toHaveCount(0);
      if (scenario === "partial access") await expect(coverage).toContainText("Some workspaces haven’t answered");
      else await expect(coverage).toBeHidden();
      await expect(page.locator(".mail-row")).toHaveCount(0);
      await expect(page.locator(".mail-detail")).toBeHidden();
      await expect(page.locator(".mail-list")).toBeVisible();
    } else {
      await expect(draft).toBeVisible();
      await expect(draft).toHaveValue("Still writing");
      await expect(draft).toBeFocused();
    }
  });
}

for (const changed of [false, true]) {
  test(`filtered Retry restores the picker unless the reader changed it: ${changed}`, async ({ page, request }) => {
    const sample = await request.get("/gallery/reply/live-thread");
    expect(sample.ok()).toBe(true);
    const html = (await sample.text()).replace(
      'data-controller="inbox"',
      'data-controller="inbox" data-reader="example"',
    );
    let missing = false;
    await page.routeWebSocket("**/*", () => {});
    await page.route("**/workspaces?*", async (route) => {
      const action = new URL(route.request().url()).searchParams.get("live");
      if (!action) return route.fulfill({ contentType: "text/html", body: html });
      if (action === "open")
        return route.fulfill({
          json: {
            coverage: missing ? "subtotal" : "known",
            continuity: "example",
            form: { page: "example", revision: 0, csrf: "" },
            refresh: "/workspaces?live=refresh",
            sockets: missing ? [] : [{ workspace: "shop", address: "/socket/shop" }],
          },
        });
      return route.fulfill({
        json: {
          workspace: "shop",
          parent: 0,
          parentProof: "",
          form: { page: "example", revision: 1, csrf: "" },
          rows: [{ workspace: "shop", delivery: "one" }],
          fragment: html,
          unread: 1,
        },
      });
    });
    await page.goto("/workspaces?workspace=shop&in=shop&delivery=one");
    const status = page.locator("#status");
    const picker = page.locator('select[name="workspace"]');
    await expect(status).toHaveText("Live");
    await picker.selectOption("shop", { force: true });
    missing = true;
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    await expect(status).toContainText("Selection unconfirmed");
    await expect(picker).not.toContainText("shop");
    if (changed) {
      await picker.evaluate((node) => {
        if (!(node instanceof HTMLSelectElement)) throw new Error("Missing picker");
        node.add(new Option("studio", "studio"));
      });
      await picker.selectOption("studio", { force: true });
      await picker.selectOption("", { force: true });
    }
    missing = false;
    await page.locator("[data-live-retry]").click();
    await expect(status).toHaveText("Live");
    await expect(picker).toHaveValue(changed ? "" : "shop", { timeout: 1000 });
  });
}

for (const scenario of ["reply", "notice", "background"]) {
  test(`rendered inbox on a fresh read: ${scenario}`, async ({ page, request }) => {
    const sample = await request.get("/gallery/reply/live-thread");
    expect(sample.ok()).toBe(true);
    const html = (await sample.text())
      .replace('data-controller="inbox"', 'data-controller="inbox" data-reader="example"')
      .replace(/(<header class="thread-bar"[\s\S]*?<\/header>)/, '$1<p role="status">Receipt recorded</p>');
    if (scenario === "background") {
      await page.addInitScript(() => Object.defineProperty(document, "hidden", { configurable: true, value: true }));
    }
    let refused = false;
    let detail: string | null = null;
    await page.routeWebSocket("**/*", () => {});
    await page.route("**/workspaces?*", async (route) => {
      const req = route.request();
      const action = new URL(req.url()).searchParams.get("live");
      if (!action) return route.fulfill({ contentType: "text/html", body: html });
      if (action === "open") {
        if (scenario === "background") return route.fulfill({ status: 503 });
        return route.fulfill({
          json: {
            coverage: "known",
            continuity: "example",
            form: { page: "example", revision: 0, csrf: "" },
            refresh: "/workspaces?live=refresh",
            sockets: refused ? [] : [{ workspace: "shop", address: "/socket/shop" }],
          },
        });
      }
      detail = new URLSearchParams(req.postData() ?? "").get("delivery");
      return route.fulfill({
        json: {
          workspace: "shop",
          parent: 0,
          parentProof: "",
          form: { page: "example", revision: 1, csrf: "" },
          rows: [{ workspace: "shop", delivery: "one" }],
          fragment: html.replaceAll("<form ", '<form data-fresh="" '),
          unread: 1,
        },
      });
    });
    await page.goto(scenario === "reply" ? "/workspaces?reply=1" : "/workspaces?in=shop&delivery=one&report=example");
    if (scenario === "background") {
      await page.evaluate(() => {
        Object.defineProperty(document, "hidden", { value: false });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await expect(page.locator("[data-live-retry]")).toBeVisible();
      await expect(page.locator(".mail-panes")).toBeHidden({ timeout: 1000 });
      return;
    }
    await expect(page.locator("#status")).toHaveText("Live");
    if (scenario === "notice") {
      // The exact receipt set must survive. The chosen Done action must come from the fresh page.
      await expect(page.locator(".thread-bar form[data-receipt]:not([data-fresh])")).toHaveCount(1);
      await expect(page.locator(".thread-bar form[data-fresh]").getByRole("button", { name: /Mark done/ })).toHaveCount(
        1,
      );
      await expect(page.locator('.thread > p[role="status"]')).toHaveCount(1, { timeout: 1000 });
      return;
    }
    expect.soft(detail).toBe("one");
    await expect(page.locator(".mail-detail")).toBeVisible();
    refused = true;
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    await expect(page.locator(".mail-detail")).toHaveCount(0, { timeout: 1500 });
  });
}

// Read only the relevant responses on failure. Never print the form, socket address or page.
async function capacityDiagnostic(response: Response, workspace: string) {
  const kind = new URL(response.url()).searchParams.get("live");
  const answer = await response.json().catch(() => null);
  const coverage = ["known", "subtotal", "unavailable"].includes(answer?.coverage) ? answer.coverage : "absent";
  const warning = typeof answer?.warning === "boolean" ? answer.warning : "absent";
  const names = Array.isArray(answer?.sockets)
    ? answer.sockets.map((socket: { workspace?: string }) => socket?.workspace)
    : [answer?.workspace];
  return {
    kind,
    status: response.status(),
    coverage,
    warning,
    workspaces: names.map((name: unknown) => (name === workspace ? workspace : "other")),
  };
}

test("a full workspace signals capacity to an opted-in browser without a page slot", async ({ page }) => {
  const name = `full-${crypto.randomUUID()}`;
  const send = await workspace(name);
  await signIn(page);
  // Keep the authenticated origin but stop the inbox's own subscriptions.
  await page.goto(`${origin}/empty-test-page`);
  const results = await page.evaluate(async (workspace) => {
    const response = await fetch(`/workspaces?live=open&workspace=${workspace}`);
    const opening = await response.json();
    if (opening.reportsCapacity !== true || opening.sockets.length !== 1) throw new Error("Missing advertised socket");
    // Older scripts use the address from this response and omit the protocols.
    const url = new URL(opening.sockets[0].address, location.href);
    url.protocol = "ws:";
    const held: WebSocket[] = [];
    for (let n = 0; n < 10; n++) {
      const socket = n === 0 ? new WebSocket(url, ["inbox-live", "inbox-full"]) : new WebSocket(url);
      await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        socket.onclose = () => reject(new Error(`Could not fill workspace at ${n}`));
      });
      if (n === 0 && socket.protocol !== "inbox-live") throw new Error("Missing live protocol");
      if (n > 0 && socket.protocol) throw new Error("Unexpected protocol for legacy client");
      held.push(socket);
    }
    const attempts = [];
    for (let n = 0; n < 3; n++) {
      const socket = new WebSocket(url, ["inbox-live", "inbox-full"]);
      let protocol = "";
      let frames = 0;
      socket.onmessage = () => frames++;
      socket.onopen = () => {
        protocol = socket.protocol;
      };
      const code = await new Promise<number>((resolve) => {
        socket.onclose = (event) => resolve(event.code);
      });
      attempts.push({ protocol, frames, code });
    }
    document.addEventListener("release", () => {
      let remaining = held.length;
      for (const socket of held) {
        socket.onclose = () => {
          if (!--remaining) document.title = "Released";
        };
        socket.close();
      }
    });
    return attempts;
  }, name);
  expect(results).toEqual(Array(3).fill({ protocol: "inbox-full", frames: 0, code: 4429 }));
  const reader = await page.context().newPage();
  let refreshes = 0;
  reader.on("request", (request) => {
    if (new URL(request.url()).searchParams.get("live") === "refresh") refreshes++;
  });
  const answers: Response[] = [];
  reader.on("response", (response) => {
    const url = new URL(response.url());
    const kind = url.searchParams.get("live");
    if (url.origin === origin && url.pathname === "/workspaces" && (kind === "open" || kind === "refresh"))
      answers.push(response);
  });
  try {
    await reader.goto(`${origin}/workspaces?workspace=${name}`);
    const status = reader.locator("#status");
    await expect(status).toContainText("Workspace full");
    expect(refreshes).toBe(0);
    await send("while-full");
    await expect(reader.locator(".mail-row")).toHaveCount(0);
    await page.evaluate(() => document.dispatchEvent(new Event("release")));
    await expect(page).toHaveTitle("Released");
    await reader.locator("[data-live-retry]").click();
    await expect(status).toHaveText("Live");
    await expect(reader.getByText("while-full", { exact: true })).toBeVisible();
    expect(refreshes).toBe(1);
    await send("after-retry");
    await expect(reader.getByText("after-retry", { exact: true })).toBeVisible();
  } catch (error) {
    const diagnostics = await Promise.all(answers.map((answer) => capacityDiagnostic(answer, name)));
    throw new Error(`Capacity check failed. Live responses ${JSON.stringify(diagnostics)}`, { cause: error });
  }
});

test("a return to the same revision keeps the arrival pill and keyboard focus", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const name = `live-${crypto.randomUUID()}`;
  const send = await workspace(name);
  for (let i = 0; i < 10; i++) await send("narrow-screen-message-with-several-words-" + i);
  await signIn(page);
  await page.goto(`${origin}/workspaces?workspace=${name}`);
  await page.locator(".mail-row button").first().click();
  const pane = page.locator(".mail-detail");
  const draft = pane.locator("textarea");
  await expect(draft).toBeVisible();
  await page.evaluate(() => {
    document.documentElement.style.setProperty("--text-size", "32px");
    document.documentElement.style.setProperty("--text-small", "26px");
  });
  await expect(page.locator("body")).toHaveCSS("font-size", "32px");
  await expect(page.locator("#status")).toHaveText(/Live|Coverage incomplete/);
  await draft.fill("not sent");
  await pane.evaluate((el) => {
    el.scrollTop = 150;
  });
  await send("newest");
  const newer = pane.locator("[data-newer]");
  await expect(newer).toBeVisible();
  await newer.focus();
  const remaining = () => pane.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  expect(await remaining()).toBeGreaterThan(200);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
  await expect(pane).toBeHidden();
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await expect(page.locator("#status")).toHaveText(/Live|Coverage incomplete/);
  await expect(newer).toBeFocused();
  expect(await remaining()).toBeGreaterThan(200);
  await newer.press("Enter");
  await expect(newer).toBeHidden();
  await expect(pane.getByText("newest", { exact: true })).toBeInViewport();
  await expect(draft).toHaveValue("not sent");
});
