import { readFileSync } from "node:fs";
import { expect, type Page, test, type WebSocketRoute } from "@playwright/test";
import { fillWorkspace } from "./full-socket.ts";

const origin = "https://inbox.invalid";
function file(path: string) {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}
const asset = "../../../packages/web/src/inbox/";
const fixture = file("./live-fixture.html");

async function setup(page: Page, names = ["a"], shared = false) {
  const frames = new Map<string, WebSocketRoute>();
  const posts: string[] = [];
  const mail = new Map<string, string[]>();
  const state: {
    names: string[];
    posts: string[];
    frames: Map<string, WebSocketRoute>;
    mail: Map<string, string[]>;
    reportsCapacity?: boolean | string;
    opens: number;
    signOut: boolean;
    wrongParent: boolean;
    denied: boolean;
    gap: boolean;
    continuity?: string | null;
    complete?: boolean;

    refresh?: boolean;
    failure?: number;
    bad?: string;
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
      if (state.failure === 503) return route.fulfill({ status: 503 });
      const sockets = state.names.map((workspace) => ({ workspace, address: `/${shared ? "shared" : workspace}` }));
      return route.fulfill({
        json: {
          form: { page: String(state.opens), csrf: "initial", revision: 0 },
          refresh: "/workspaces?live=refresh",
          sockets,
          reportsCapacity: state.reportsCapacity,
          continuity: state.continuity === undefined ? "same" : state.continuity,
          coverage: state.complete === false ? (sockets.length ? "subtotal" : "unavailable") : "known",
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
      if (state.failure) return route.fulfill({ status: state.failure });
      if (state.signOut) return route.fulfill({ status: 401 });
      return route.fulfill({
        json: {
          parent: state.bad === "parent" ? parent + 1 : parent,
          workspace: state.bad === "workspace" ? "other" : workspace,
          refresh: state.refresh,
          removed: state.denied,
          rows,
          entries,
          warning: state.gap,
          parentProof: state.wrongParent ? "stale" : form.get("csrf"),
          form: {
            page: state.bad === "page" ? "other" : form.get("page"),
            revision: parent + (state.bad === "next" ? 2 : 1),
            csrf: `next${parent + 1}`,
          },
        },
      });
    }
    return route.fulfill({ contentType: "text/html", body: fixture });
  });
  return state;
}

async function start(page: Page) {
  await page.goto(`${origin}/workspaces`);
  await expect(page.locator("#status")).toHaveText("Live");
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
  await expect(page.locator("#status")).toHaveText("Live");
  await s.frames.get("a")?.close();
  await expect(page.getByText("Retry")).toBeVisible();
  await page.getByText("Retry").click();
  await expect.poll(() => s.opens).toBe(3);
  await page.clock.fastForward(5000);
  expect(s.opens).toBe(3);
});

async function visible(page: Page, value: boolean) {
  await page.evaluate((hidden) => {
    Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
    document.dispatchEvent(new Event("visibilitychange"));
  }, !value);
}

async function reading(page: Page) {
  const s = await setup(page);
  s.mail.set(
    "a",
    Array.from({ length: 10 }, (_, i) => `note ${10 - i}`),
  );
  await start(page);
  await page.getByText("note 3", { exact: true }).click();
  await page.locator("#list").evaluate((el) => {
    el.scrollTop = 45;
  });
  await page.getByLabel("Draft").fill("unsent");
  return s;
}

for (const continuity of ["same", "same person new session", "other person", "changed filter", null]) {
  test(`Back gates the draft and reading position on fresh authority (${continuity})`, async ({ page }) => {
    const s = await reading(page);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
    s.continuity = continuity;
    const gate = Promise.withResolvers<void>();
    s.wait = gate.promise;
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    await expect.poll(() => s.posts.length).toBe(2);
    const draft = page.getByLabel("Draft");
    await expect(draft).toHaveValue("");
    await expect(page.locator("#list button")).toHaveCount(0);
    gate.resolve();
    await expect(page.locator("#list button")).toHaveCount(10);
    await expect(draft).toHaveValue(continuity === "same" ? "unsent" : "");
    if (continuity === "same") {
      await expect(draft).toBeFocused();
      expect(await page.locator("#list").evaluate((el) => el.scrollTop)).toBe(45);
    } else {
      expect(await page.locator("#list").evaluate((el) => el.scrollTop + el.clientHeight === el.scrollHeight)).toBe(
        true,
      );
    }
  });
}

for (const mode of ["none", "partial", "refusal"]) {
  test(`incomplete scope with ${mode} keeps only confirmed rows`, async ({ page }) => {
    const s = await reading(page);
    await visible(page, false);
    s.complete = false;
    s.names = mode === "none" ? [] : ["b"];
    s.mail.set("b", ["confirmed"]);
    if (mode === "refusal") {
      s.names = ["a"];
      s.denied = true;
    }
    await visible(page, true);
    await expect(page.locator("#status")).toContainText("Coverage incomplete");
    await expect(page.getByLabel("Draft")).toHaveValue("");
    await expect(page.locator("#list button")).toHaveCount(mode === "refusal" ? 0 : s.names.length);
    s.complete = true;
    s.denied = false;
    s.names = ["a"];
    await page.getByText("Retry").click();
    await expect(page.locator("#status")).toHaveText("Live");
    await expect(page.getByLabel("Draft")).toHaveValue(mode === "refusal" ? "" : "unsent");
  });
}

test("missing retained body offers one explicit fresh read", async ({ page }) => {
  const s = await setup(page, ["a", "b"]);
  await start(page);
  s.refresh = true;
  s.denied = true;
  s.posts.length = 0;
  s.frames.get("a")?.send("changed");
  await expect(page.getByText("Retry")).toBeVisible();
  await expect(page.locator("#status")).not.toHaveText("Live");
  expect(s.posts).toEqual(["a"]);
  expect(s.opens).toBe(1);
  s.names = ["b"];
  s.refresh = false;
  s.denied = false;
  await page.getByText("Retry").click();
  await expect(page.locator("#status")).toHaveText("Live");
  expect(s.opens).toBe(2);
});

test("a rejected form clears private state and allows a fresh page", async ({ page }) => {
  const s = await reading(page);
  s.failure = 403;
  s.frames.get("a")?.send("changed");
  await expect(page.locator("#list button")).toHaveCount(0);
  await expect(page.getByLabel("Draft")).toHaveValue("");
  s.failure = 0;
  await page.getByText("Retry").click({ timeout: 2000 });
  await expect(page.locator("#status")).toHaveText("Live");
  await expect(page.getByLabel("Draft")).toHaveValue("");
  expect(s.opens).toBe(2);
});

for (const field of ["workspace", "page", "parent", "next"]) {
  test(`rejects mismatched ${field} alone`, async ({ page }) => {
    const s = await setup(page);
    await start(page);
    s.bad = field;
    s.mail.set("a", ["wrong"]);
    s.frames.get("a")?.send("changed");
    await expect(page.getByText("Retry")).toBeVisible();
    await expect(page.getByText("wrong")).toHaveCount(0);
  });
}

test("only four pending upgrades and hidden cancels queued upgrades", async ({ page }) => {
  const s = await setup(page, ["a", "b", "c", "d", "e", "f"]);
  await page.addInitScript(() => {
    const held = new Set<EventTarget>();
    let total = 0;
    class Held {
      onopen?: () => void;
      constructor() {
        const entry = new EventTarget();
        held.add(entry);
        total++;
        entry.addEventListener("open", () => this.onopen?.());
        this.close = () => held.delete(entry);
      }
      close: () => void;
    }
    Object.defineProperty(window, "WebSocket", { value: Held });
    document.addEventListener("inspect", () => {
      document.title = `${total}/${held.size}`;
    });
    document.addEventListener("release", () => held.values().next().value?.dispatchEvent(new Event("open")));
  });
  await page.goto(origin);
  const count = () =>
    page.evaluate(() => {
      document.dispatchEvent(new Event("inspect"));
      return document.title;
    });
  await expect.poll(count).toBe("4/4");
  await page.evaluate(() => document.dispatchEvent(new Event("release")));
  await expect.poll(count).toBe("5/5");
  await visible(page, false);
  await expect.poll(count).toBe("5/0");
  expect(s.opens).toBe(1);
});

test("jitter scales to a bounded cap and hides cancel retries", async ({ page }) => {
  const s = await setup(page);
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  await page.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
  await page.addInitScript(() => {
    Math.random = () => 0.5;
  });
  await start(page);
  s.failure = 503;
  await s.frames.get("a")?.close();
  await expect(page.getByText("Retry")).toBeVisible();
  for (const delay of [750, 1500, 3000, 6000, 12000, 22500, 22500]) {
    const before = s.opens;
    const response = page.waitForResponse((r) => r.status() === 503, { timeout: 2500 });
    await page.clock.fastForward(delay - 1);
    expect(s.opens).toBe(before);
    await page.clock.fastForward(1);
    await response;
    await expect(page.getByText("Retry")).toBeVisible();
  }
  await visible(page, false);
  const before = s.opens;
  await page.clock.fastForward(60000);
  expect(s.opens).toBe(before);
});

test("complete absence clears a selection even if access returns", async ({ page }) => {
  const s = await reading(page);
  await visible(page, false);
  s.names = [];
  await visible(page, true);
  await expect(page.locator("#status")).toHaveText("Live");
  await expect(page.locator("#list button")).toHaveCount(0);
  await visible(page, false);
  s.names = ["a"];
  await visible(page, true);
  await expect(page.locator("#list button")).toHaveCount(10);
  await expect(page.getByLabel("Draft")).toHaveValue("");
});

test("simultaneous drops spread reconnects across tabs and show the outage", async ({ browser }) => {
  const tabs = await Promise.all(
    [0.2, 0.8].map(async (sample) => {
      const page = await browser.newPage();
      const state = await setup(page);
      await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
      await page.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
      await page.addInitScript((value) => {
        Math.random = () => value;
      }, sample);
      await start(page);
      return { page, state };
    }),
  );
  try {
    await Promise.all(tabs.map(({ state }) => state.frames.get("a")?.close()));
    for (const { page } of tabs) await expect(page.locator("#status")).toContainText("Not live");
    const counts = () => tabs.map(({ state }) => state.opens);
    await Promise.all(tabs.map(({ page }) => page.clock.fastForward(700)));
    await expect.poll(counts).toEqual([2, 1]);
    await Promise.all(tabs.map(({ page }) => page.clock.fastForward(300)));
    await expect.poll(counts).toEqual([2, 2]);
    for (const { page } of tabs) await expect(page.locator("#status")).toHaveText("Live");
  } finally {
    await Promise.all(tabs.map(({ page }) => page.close()));
  }
});

test("visible retry keeps the last checked rows and draft on transport errors", async ({ page }) => {
  await page.clock.install();
  const s = await reading(page);
  s.failure = 503;
  s.frames.get("a")?.send("changed");
  await expect(page.locator("#status")).toContainText("Not live");
  await page.clock.fastForward(1100);
  await expect.poll(() => s.opens).toBe(2);
  await expect(page.getByText("Retry")).toBeVisible();
  await expect(page.locator("#list button")).toHaveCount(10);
  await expect(page.getByLabel("Draft")).toHaveValue("unsent");
});

test("a later complete answer clears a transient gap", async ({ page }) => {
  const s = await setup(page);
  await start(page);
  s.refresh = true;
  s.frames.get("a")?.send("changed");
  await expect(page.getByText("Retry")).toBeVisible();
  s.refresh = false;
  s.mail.set("a", ["back"]);
  s.frames.get("a")?.send("changed");
  await expect(page.getByText("back")).toBeVisible();
  await expect(page.getByText("Retry")).toBeHidden();
});

for (const selection of [true, false]) {
  test(`anchor survives when another workspace has a draft: ${selection}`, async ({ page }) => {
    const s = await setup(page, ["a", "b"]);
    s.mail.set(
      "b",
      Array.from({ length: 10 }, (_, i) => `row ${i}`),
    );
    s.mail.set("a", ["other"]);
    await start(page);
    if (selection) {
      await page.getByText("other").click();
      await page.getByLabel("Draft").fill("saved");
    }
    const list = page.locator("#list");
    await list.evaluate((el) => {
      el.scrollTop = 45;
    });
    await visible(page, false);
    await visible(page, true);
    await expect(page.locator("#status")).toHaveText("Live");
    expect(await list.evaluate((el) => el.scrollTop)).toBe(45);
    if (selection) await expect(page.getByLabel("Draft")).toHaveValue("saved");
  });
}

test("visible retry hides a previous reader until the new answer is checked", async ({ page }) => {
  const s = await reading(page);
  s.wrongParent = true;
  s.frames.get("a")?.send("changed");
  await expect(page.getByText("Retry")).toBeVisible();
  s.wrongParent = false;
  s.continuity = "other";
  const gate = Promise.withResolvers<void>();
  s.wait = gate.promise;
  await page.getByText("Retry").click();
  await expect.poll(() => s.posts.length).toBe(3);
  await expect(page.locator("#list button")).toHaveCount(0);
  await expect(page.getByLabel("Draft")).toHaveValue("");
  gate.resolve();
  await expect(page.locator("#list button")).toHaveCount(10);
  expect(await page.locator("#list").evaluate((el) => el.scrollTop + el.clientHeight === el.scrollHeight)).toBe(true);
  await expect(page.getByLabel("Draft")).toHaveValue("");
});

test("new mail does not repeat the live announcement", async ({ page }) => {
  const s = await setup(page);
  await start(page);
  const status = page.locator("#status");
  await status.evaluate((el) => {
    new MutationObserver(() => el.setAttribute("data-announced", "again")).observe(el, {
      childList: true,
      characterData: true,
      subtree: true,
    });
  });
  s.mail.set("a", ["delivery"]);
  s.frames.get("a")?.send("changed");
  await expect(page.getByText("delivery")).toBeVisible();
  await expect(status).toHaveText("Live");
  await expect(status).not.toHaveAttribute("data-announced", "again");
  await s.frames.get("a")?.close();
  await expect(status).toContainText("Not live · Last current at");
});

test("a full workspace waits five minutes across restarts without stopping the other workspace", async ({ page }) => {
  const s = await setup(page, ["a", "b"]);
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  await page.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
  s.reportsCapacity = true;
  await page.addInitScript(fillWorkspace, "/a");
  await page.goto(origin);
  const status = page.locator("#status");
  await expect(status).toContainText("Workspace full");
  await expect.poll(() => s.posts).toEqual(["b"]);
  s.mail.set("b", ["still updating"]);
  s.frames.get("b")?.send("changed");
  await expect(page.getByText("still updating")).toBeVisible();
  await expect(status).toContainText("Workspace full");
  await page.clock.fastForward(100000);
  await visible(page, false);
  await visible(page, true);
  await expect.poll(() => s.posts.length).toBe(3);
  await s.frames.get("b")?.close();
  await expect(status).toContainText("Not live");
  await page.clock.fastForward(1100);
  await expect.poll(() => s.posts.length).toBe(4);
  await page.clock.fastForward(198899);
  await expect(page.locator("html")).toHaveAttribute("data-attempts", "1");
  await page.clock.fastForward(1);
  await expect(page.locator("html")).toHaveAttribute("data-attempts", "2");
  await expect(status).toContainText("Workspace full");
  expect(s.opens).toBe(3);
  expect(s.posts).toEqual(["b", "b", "b", "b"]);
  await page.evaluate(() => document.dispatchEvent(new Event("available")));
  s.mail.set("a", ["caught up"]);
  await page.getByText("Retry").click();
  await expect(status).toHaveText("Live");
  await expect(page.getByText("caught up")).toBeVisible();
  expect(s.opens).toBe(3);
  expect(s.posts).toEqual(["b", "b", "b", "b", "a"]);
  await page.clock.fastForward(300000);
  expect(s.posts).toHaveLength(5);
});

for (const capability of [undefined, false, "true"])
  test(`only explicit support offers protocols, legacy handshake for ${capability}`, async ({ page }) => {
    const s = await setup(page);
    if (capability !== undefined) s.reportsCapacity = capability;
    await page.addInitScript(() => {
      const Ordinary = WebSocket;
      Object.defineProperty(window, "WebSocket", {
        value: function legacy(url: URL, protocols?: string[]) {
          if (protocols) throw new Error("Older server cannot select a protocol");
          return new Ordinary(url);
        },
      });
    });
    await page.goto(origin);
    await expect(page.locator("#status")).toHaveText("Live");
    expect(s.posts).toEqual(["a"]);
  });

test("an older opening response cannot shorten a known capacity wait", async ({ page }) => {
  const s = await setup(page);
  s.reportsCapacity = true;
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  await page.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
  await page.addInitScript(fillWorkspace, "/a");
  await page.goto(origin);
  await expect(page.locator("#status")).toContainText("Workspace full");
  delete s.reportsCapacity;
  await visible(page, false);
  await visible(page, true);
  await expect.poll(() => s.opens).toBe(2);
  await expect(page.locator("#status")).toContainText("Workspace full");
  await page.clock.fastForward(299999);
  expect(s.posts).toEqual([]);
  expect(s.frames.size).toBe(0);
  await page.clock.fastForward(1);
  await expect(page.locator("#status")).toHaveText("Live");
  expect(s.posts).toEqual(["a"]);
  expect(s.opens).toBe(2);
});

for (const failure of ["drop", "timeout"])
  test(`one manual Retry includes a previously full workspace after another socket's ${failure}`, async ({ page }) => {
    const s = await setup(page, ["a", "b"]);
    s.reportsCapacity = true;
    await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
    await page.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
    await page.addInitScript(fillWorkspace, "/a");
    await page.goto(origin);
    const status = page.locator("#status");
    await expect(status).toContainText("Workspace full");
    await expect.poll(() => s.posts).toEqual(["b"]);
    if (failure === "drop") {
      await s.frames.get("b")?.close();
    } else {
      await visible(page, false);
      await page.evaluate(() => {
        // Only B upgrades on return. A is still cooling down.
        Object.defineProperty(window, "WebSocket", {
          configurable: true,
          value: class Held {
            close() {}
          },
        });
      });
      await visible(page, true);
      await expect(status).toContainText("Workspace full");
      await page.clock.fastForward(10000);
    }
    await expect(status).toContainText("Refresh needed");
    await page.evaluate(() => document.dispatchEvent(new Event("available")));
    s.mail.set("a", ["recovered"]);
    await page.getByText("Retry").click();
    await expect(status).toHaveText("Live", { timeout: 1200 });
    await expect(page.getByText("recovered")).toBeVisible();
    expect(s.posts.filter((name) => name === "a")).toHaveLength(1);
  });
