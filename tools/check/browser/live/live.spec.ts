import { readFileSync } from "node:fs";
import { expect, type Page, test, type WebSocketRoute } from "@playwright/test";

const origin = "https://inbox.invalid";
function file(path: string) {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}
const asset = "../../../../packages/web/src/inbox/";
const fixture = file("./fixture.html");

async function setup(page: Page, names = ["a"], shared = false) {
  const frames = new Map<string, WebSocketRoute>();
  const posts: string[] = [];
  const mail = new Map<string, string[]>();
  const state: {
    names: string[];
    posts: string[];
    frames: Map<string, WebSocketRoute>;
    mail: Map<string, string[]>;
    opens: number;
    signOut: boolean;
    wrongParent: boolean;
    denied: boolean;
    gap: boolean;
    onSubscription?: (() => void) | undefined;
    wait?: Promise<void> | undefined;
  } = {
    names,
    posts,
    frames,
    mail,
    opens: 0,
    signOut: false,
    wrongParent: false,
    denied: false,
    gap: false,
  };
  await page.routeWebSocket("**/*", (socket) => {
    const name = new URL(socket.url()).pathname.slice(1);
    state.onSubscription?.();
    frames.set(name, socket);
    socket.onClose(() => {
      if (frames.get(name) === socket) frames.delete(name);
    });
  });
  await page.route("**/*", async (route) => {
    const req = route.request(),
      url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/live-inbox.js" || url.pathname === "/live-view.js") {
      return route.fulfill({ contentType: "text/javascript", body: file(asset + url.pathname.slice(1)) });
    }
    if (url.searchParams.get("live") === "open") {
      state.opens++;
      if (state.signOut) return route.fulfill({ status: 401 });
      const sockets = state.names.map((workspace) => ({ workspace, address: `/${shared ? "shared" : workspace}` }));
      return route.fulfill({
        json: {
          form: { page: String(state.opens), csrf: "initial", revision: 0 },
          refresh: "/workspaces?live=refresh",
          sockets,
        },
      });
    }
    if (req.method() === "POST") {
      if (url.search !== "?live=refresh") return route.fulfill({ status: 400 });
      const form = new URLSearchParams(req.postData() ?? "");
      const workspace = form.get("workspace") ?? "";
      const parent = Number(form.get("revision"));
      posts.push(workspace);
      const deliveries = (name: string) => (mail.get(name) ?? []).map((delivery) => ({ workspace: name, delivery }));
      const rows = state.names.flatMap(deliveries).filter((row) => !state.denied || row.workspace !== workspace);
      const entries = state.denied ? [] : deliveries(workspace).map((row) => ({ ...row, body: row.delivery }));
      const wait = state.wait;
      state.wait = undefined;
      if (wait !== undefined) await wait;
      if (state.signOut) return route.fulfill({ status: 401 });
      return route.fulfill({
        json: {
          parent,
          workspace,
          removed: state.denied,
          rows,
          entries,
          warning: state.gap,
          parentProof: state.wrongParent ? "stale" : form.get("csrf"),
          form: { page: form.get("page"), revision: parent + 1, csrf: `next${parent + 1}` },
        },
      });
    }
    return route.fulfill({ contentType: "text/html", body: fixture });
  });
  return state;
}

async function start(page: Page) {
  await page.goto(`${origin}/workspaces`);
  await expect(page.locator("#status")).toContainText("Current at");
}

test("serializes separate sockets and coalesces changes during a read", async ({ page }) => {
  const s = await setup(page, ["a", "b"]);
  await start(page);
  expect(s.posts.sort()).toEqual(["a", "b"]);
  s.posts.length = 0;
  const gate = Promise.withResolvers<void>();
  s.wait = gate.promise;
  s.frames.get("a")?.send("changed");
  await expect.poll(() => s.posts.length).toBe(1);
  s.mail.set("a", ["arrived"]);
  for (let i = 0; i < 4; i++) s.frames.get("a")?.send("changed");
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  gate.resolve();
  await expect(page.getByText("arrived")).toHaveCount(1);
  expect(s.posts).toEqual(["a", "a"]);
});

test("one shared address routes only admitted workspaces and sleeps", async ({ page }) => {
  const s = await setup(page, ["a", "b"], true);
  await page.clock.install();
  await start(page);
  expect(s.frames.size).toBe(1);
  s.posts.length = 0;
  await page.clock.fastForward("01:00:00");
  expect(s.posts).toEqual([]);
  expect(s.opens).toBe(1);
  const socket = s.frames.get("shared");
  socket?.send(JSON.stringify({ workspace: "c" }));
  socket?.send(JSON.stringify({ workspace: "b" }));
  await expect.poll(() => s.posts).toEqual(["b"]);
});

test("a single arrival between refresh and subscribe appears exactly once", async ({ page }) => {
  const s = await setup(page);
  s.onSubscription = () => {
    expect(s.opens).toBe(1);
    expect(s.posts).toEqual([]);
    expect(s.frames.size).toBe(0);
    s.mail.set("a", ["during-open"]);
    s.onSubscription = undefined;
  };
  await start(page);
  s.frames.get("a")?.send("changed");
  await expect.poll(() => s.posts.length).toBe(2);
  await expect(page.getByText("during-open")).toHaveCount(1);
  expect(s.onSubscription).toBeUndefined();
});

test("preserves a draft and the reading position, follows only at the bottom", async ({ page }) => {
  const s = await setup(page);
  const messages = Array.from({ length: 10 }, (_, i) => `letter ${10 - i}`);
  s.mail.set("a", messages);
  await start(page);
  const list = page.locator("#list");
  const atBottom = () => list.evaluate((el) => el.scrollTop + el.clientHeight === el.scrollHeight);
  await expect.poll(atBottom).toBe(true);
  messages.unshift("next");
  s.frames.get("a")?.send("changed");
  await expect(page.getByText("next", { exact: true })).toBeVisible();
  await expect.poll(atBottom).toBe(true);
  await list.evaluate((el) => {
    el.scrollTop = 45;
  });
  const draft = page.getByLabel("Draft");
  await draft.fill("unsent");
  messages.unshift("later");
  s.frames.get("a")?.send("changed");
  await expect(page.getByText("New messages")).toBeVisible();
  expect(await list.evaluate((el) => el.scrollTop)).toBe(45);
  await expect(draft).toBeFocused();
  await expect(draft).toHaveValue("unsent");
  await page.getByText("New messages").click();
  await expect.poll(atBottom).toBe(true);
});

test("rejects stale responses, retries and drops refused content", async ({ page }) => {
  const s = await setup(page);
  s.mail.set("a", ["private"]);
  await start(page);
  await page.getByText("private").click();
  await page.getByLabel("Draft").fill("draft");
  s.wrongParent = true;
  s.mail.set("a", ["late"]);
  s.frames.get("a")?.send("changed");
  await expect(page.locator("#status")).toContainText("Last current");
  await expect(page.getByText("late")).toHaveCount(0);
  s.wrongParent = false;
  s.denied = true;
  await page.getByText("Retry").click();
  await expect(page.getByLabel("Draft")).toHaveValue("");
  await expect(page.locator("#list button")).toHaveCount(0);
});

test("Back rechecks the session before restoring any protected content", async ({ page }) => {
  const s = await setup(page);
  s.mail.set("a", ["protected"]);
  await start(page);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
  await expect(page.getByText("protected")).toHaveCount(0);
  s.signOut = true;
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await expect.poll(() => s.opens).toBe(2);
  await expect(page.locator("#status")).toContainText("Sign in");
  await expect(page.getByText("protected")).toHaveCount(0);
});

test.describe("without script", () => {
  test.use({ javaScriptEnabled: false });
  test("ordinary navigation and forms need no socket", async ({ page }) => {
    const s = await setup(page);
    await page.goto(`${origin}/`);
    await page.getByRole("link", { name: "Refresh" }).click();
    await expect(page).toHaveURL(`${origin}/workspaces`);
    await page.getByRole("button", { name: "Check inbox" }).click();
    await expect(page.getByRole("link", { name: "Refresh" })).toBeVisible();
    expect([s.opens, s.posts.length, s.frames.size]).toEqual([0, 0, 0]);
  });
});

test("new grants wait through silence until one visible scope read", async ({ page }) => {
  const s = await setup(page);
  await page.clock.install();
  await start(page);
  s.names = ["a", "b"];
  s.mail.set("b", ["new workspace"]);
  await page.clock.fastForward("01:00:00");
  expect(s.opens).toBe(1);
  expect(s.frames.has("b")).toBe(false);
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(() => s.frames.size).toBe(0);
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.getByText("new workspace")).toBeVisible();
  expect(s.opens).toBe(2);
  expect(s.frames.size).toBe(2);
});

test("a dropped connection backs off and Retry cancels the pending reconnect", async ({ page }) => {
  const s = await setup(page);
  await page.clock.install();
  await start(page);
  await s.frames.get("a")?.close();
  await expect(page.getByText("Retry")).toBeVisible();
  await page.clock.fastForward(1100);
  await expect.poll(() => s.opens).toBe(2);
  await expect(page.locator("#status")).toContainText("Current at");
  await s.frames.get("a")?.close();
  await expect(page.getByText("Retry")).toBeVisible();
  await page.getByText("Retry").click();
  await expect.poll(() => s.opens).toBe(3);
  await page.clock.fastForward(5000);
  expect(s.opens).toBe(3);
});
