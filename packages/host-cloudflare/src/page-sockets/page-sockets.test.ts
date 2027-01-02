import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  RECEIVE_WAIT_MAX,
  reportedInAnswer,
  Secret,
} from "@politburo/core";
import { expect, it } from "vitest";
import { DIRECTORY_NAME, DirectoryObject } from "../directory-object/directory-object.ts";
import { PersonTokenKey } from "../person-token/person-token.ts";
import { HOLD_FOR_HEADER, markForHold } from "../receive-hold/receive-hold.ts";
import { WorkspaceObject } from "../workspace-object/workspace-object.ts";
import { PAGE_CAP, PAGE_TAG } from "./page-sockets.ts";
import { instrument } from "./sample.test-support.ts";

const origin = "https://example.invalid";
const owner = `Owner ${env.OWNER_TOKEN}`;
const workspace = (name: string) => env.WORKSPACE.getByName(name);

async function session(credential = owner) {
  if (!env.DIRECTORY) throw new Error("Missing directory");
  const directory = env.DIRECTORY.getByName(DIRECTORY_NAME);
  const request = (authorization: string) => new Request(origin, { headers: { authorization } });
  const issued = await directory.issueBrowserLink(request(credential));
  if (!issued.ok) throw new Error("No link");
  const opened = await directory.redeemBrowserLink(request(await issued.text()));
  const cookie = opened.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("Missing session");
  return {
    directory,
    upgrade: (source = origin) =>
      new Request(`${origin}/private/page-socket`, { headers: { cookie, origin: source, upgrade: "websocket" } }),
  };
}
async function post(name: string, op: string, body: object, authorization?: string) {
  const response = await exports.default.fetch(
    new Request(`${origin}/w/${name}/v1/${op}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
      body: JSON.stringify(body),
    }),
  );
  if (response.status !== 200) throw new Error(`${op} failed (${response.status})`);
  return (await response.json<{ result: unknown }>()).result;
}
async function apply(name: string) {
  return appliedTopologyAnswer.parse(
    await post(
      name,
      "apply_topology",
      {
        commandId: "apply",
        topology: "build",
        baseVersion: 0,
        document: { topology: "build", teams: { app: { lead: { role: "lead" } } } },
      },
      owner,
    ),
  );
}
async function listener(name: string) {
  const position = (await apply(name)).positions[0]?.id;
  const { code } = issuedEnrolmentCodeAnswer.parse(
    await post(name, "issue_enrolment_code", { commandId: "issue", position, topology: "build" }, owner),
  );
  const lead = reportedInAnswer.parse(await post(name, "report_in", { commandId: "join", code }));
  const authorization = `Bearer ${lead.mailboxToken.text}`;
  return {
    sender: `Bearer ${lead.token}`,
    hold: async () => {
      const headers = new Headers({ authorization, "content-type": "application/json" });
      markForHold(
        headers,
        new TextEncoder().encode(JSON.stringify({ topology: "build", after: lead.mail.next, wait: RECEIVE_WAIT_MAX })),
      );
      const response = await workspace(name).fetch(new Request(`${origin}/v1/receive`, { headers }));
      if (!response.webSocket) throw new Error(`No listener (${response.status})`);
      response.webSocket.accept();
      return { socket: response.webSocket, limit: Number(response.headers.get(HOLD_FOR_HEADER)) };
    },
    send: (id: string) =>
      post(
        name,
        "send",
        { commandId: id, topology: "build", to: { kind: "person_role", role: "owner" }, kind: "inform", body: id },
        `Bearer ${lead.token}`,
      ),
  };
}
// Initial apply schedules a membership report. Drain each one before the
// directory scan and check the actual state even if the alarm ran itself.
async function settle(names: readonly string[], directory: Awaited<ReturnType<typeof session>>["directory"]) {
  for (const name of names) {
    const stub = workspace(name);
    await runDurableObjectAlarm(stub);
    await runInDurableObject(stub, async (_, state) => {
      expect(state.storage.sql.exec("SELECT 1 FROM due WHERE kind='membership'").toArray()).toHaveLength(0);
      expect(await state.storage.getAlarm()).toBeNull();
    });
  }
  // A scan can take several batches. Fail on a stuck alarm instead of
  // turning a setup fault into an unbounded measurement.
  for (let left = names.length + 2; left > 0; left--) {
    if (!(await runDurableObjectAlarm(directory))) break;
  }
  await runInDurableObject(directory, async (_, state) => {
    const sql = state.storage.sql;
    expect(sql.exec("SELECT scanned FROM inbox_fill WHERE singleton=1").one().scanned).toBe(1);
    expect(sql.exec("SELECT 1 FROM inbox_report WHERE state='pending'").toArray()).toHaveLength(0);
    const reported = new Set(
      sql
        .exec("SELECT workspace FROM inbox_report WHERE state='reported'")
        .toArray()
        .map((row) => row.workspace),
    );
    for (const name of names) expect(reported.has(name)).toBe(true);
    expect(await state.storage.getAlarm()).toBeNull();
  });
}

it("admits a signed-in reader at the exact origin and resumes the socket after eviction", async () => {
  const name = "pages-reader";
  await apply(name);
  const { upgrade } = await session();
  const stub = workspace(name);
  expect((await stub.fetch(upgrade("https://wrong.invalid"))).status).toBe(403);
  const response = await stub.fetch(upgrade());
  expect(response.status).toBe(101);
  const socket = response.webSocket;
  if (!socket) throw new Error("Missing socket");
  socket.accept();
  const received = new Promise((resolve) =>
    socket.addEventListener("message", (event) => resolve(event.data), { once: true }),
  );
  await evictDurableObject(stub);
  await runInDurableObject(stub, async (instance) => {
    expect(instance.holds.open()).toBe(0);
    await instance.pageHints.changed({ person: env.OWNER_PERSON_ID ?? "", kind: "mail" });
  });
  expect(await received).toBe("changed");
  socket.close();
}, 20000);

async function connect(name: string, request: Request) {
  const response = await workspace(name).fetch(request);
  if (!response.webSocket) throw new Error(`Upgrade failed (${response.status})`);
  const socket = response.webSocket;
  socket.accept();
  const messages: unknown[] = [];
  socket.addEventListener("message", (event) => {
    messages.push(event.data);
  });
  const closed = new Promise<number>((resolve) =>
    socket.addEventListener(
      "close",
      (event) => {
        socket.close();
        resolve(event.code);
      },
      { once: true },
    ),
  );
  return { socket, messages, closed };
}
function notify(name: string, person = env.OWNER_PERSON_ID ?? "") {
  return runInDurableObject(workspace(name), async (instance) => instance.pageHints.changed({ person, kind: "mail" }));
}
it("notifies a page that catches up while a send is still reading its body", async () => {
  const name = "pages-mid-send";
  const { sender } = await listener(name);
  const { upgrade, directory } = await session();
  await runDurableObjectAlarm(workspace(name));
  const cookie = upgrade().headers.get("cookie") ?? "";
  const opened = await exports.default.fetch(
    new Request(`${origin}/workspaces?live=open&workspace=${name}`, { headers: { cookie } }),
  );
  expect(opened.status).toBe(200);
  const initial = await opened.json<{
    form: Record<string, string>;
    refresh: string;
    sockets: { workspace: string }[];
    rows: unknown[];
  }>();
  expect(initial.sockets.map((socket) => socket.workspace)).toEqual([name]);
  expect(initial.rows).toEqual([]);
  await runInDurableObject(workspace(name), async (instance) => {
    const caller = { kind: "person", id: env.OWNER_PERSON_ID ?? "" } as const;
    const messages: unknown[] = [];
    let page: WebSocket | undefined;
    // No prefetch. The workspace constructs its host before it reads the body.
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          const socket = (await instance.fetch(upgrade())).webSocket;
          if (!socket) throw new Error("No page");
          page = socket;
          socket.accept();
          socket.addEventListener("message", (event) => messages.push(event.data));
          expect((await instance.inboxFor({ caller }))?.entries).toHaveLength(0);
          controller.enqueue(
            new TextEncoder().encode(
              JSON.stringify({
                commandId: "mid-send",
                topology: "build",
                to: { kind: "person_role", role: "owner" },
                kind: "inform",
                body: "after catch-up",
              }),
            ),
          );
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const response = await instance.fetch(
      new Request(`${origin}/v1/send`, {
        method: "POST",
        headers: { authorization: sender, "content-type": "application/json" },
        body,
      }),
    );
    expect(response.status).toBe(200);
    expect((await instance.inboxFor({ caller }))?.entries).toHaveLength(1);
    await expect.poll(() => messages).toEqual(["changed"]);
    page?.close();
  });
  // A hint still names just one fresh read after both objects sleep.
  await evictDurableObject(workspace(name));
  await evictDurableObject(directory);
  const refreshed = await exports.default.fetch(
    new Request(origin + initial.refresh, {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...initial.form, workspace: name }).toString(),
    }),
  );
  expect(refreshed.status).toBe(200);
  const updated = await refreshed.json<{ entries: { body: string }[] }>();
  expect(updated.entries.map((mail) => mail.body)).toEqual(["after catch-up"]);
}, 20000);

it("exposes no Worker route and refuses a missing session, query or unused workspace", async () => {
  const { upgrade } = await session();
  const name = "pages-private";
  const stub = workspace(name);
  const request = upgrade();
  expect((await exports.default.fetch(upgrade())).status).not.toBe(101);
  expect((await stub.fetch(request)).status).toBe(403);
  await apply(name);
  const absent = upgrade();
  absent.headers.delete("cookie");
  expect((await stub.fetch(absent)).status).toBe(403);
  expect((await stub.fetch(new Request(`${upgrade().url}?extra`, upgrade()))).status).toBe(403);
  const missing = upgrade();
  missing.headers.delete("origin");
  expect((await stub.fetch(missing)).status).toBe(403);
}, 20000);

it("retains separate tabs across eviction and rechecks a revoked session before sending", async () => {
  const name = "pages-revoke";
  await apply(name);
  const { upgrade, directory } = await session();
  const first = await connect(name, upgrade());
  const second = await connect(name, upgrade());
  const third = await connect(name, upgrade());
  first.socket.close();
  await first.closed;
  await notify(name, "another");
  await notify(name);
  await expect.poll(() => second.messages.length).toBe(1);
  expect(second.messages).toEqual(["changed"]);
  await evictDurableObject(workspace(name));
  await runInDurableObject(directory, async (_, state) => {
    state.storage.sql.exec("DELETE FROM browser_session");
  });
  await notify(name);
  expect(await Promise.all([second.closed, third.closed])).toEqual([1008, 1008]);
  expect(third.messages).toEqual(["changed"]);
  expect(second.messages).toEqual(["changed"]);
  expect((await workspace(name).fetch(upgrade())).status).toBe(403);
}, 20000);

it("refuses only the newest page at capacity and keeps a listener through eviction", async () => {
  const name = "pages-limit";
  const agent = await listener(name);
  const { upgrade } = await session();
  const stub = workspace(name);
  const held = await agent.hold();
  const tabs: Awaited<ReturnType<typeof connect>>[] = [];
  for (let i = 0; i < PAGE_CAP; i++) tabs.push(await connect(name, upgrade()));
  expect((await stub.fetch(upgrade())).status).toBe(429);
  const url = `${origin}/workspaces?live=socket&workspace=${name}`;
  async function attempt(protocol?: string, authorised = true) {
    const headers = upgrade().headers;
    if (protocol) headers.set("Sec-WebSocket-Protocol", protocol);
    if (!authorised) headers.delete("cookie");
    return exports.default.fetch(new Request(url, { headers }));
  }
  for (const protocol of [undefined, "inbox-live", "inbox-full, inbox-live", "inbox-live, inbox-full, extra"]) {
    const answer = await attempt(protocol);
    expect(answer.status).toBe(429);
    expect(answer.headers.has("Page-Capacity")).toBe(false);
  }
  expect((await attempt("inbox-live, inbox-full", false)).status).toBe(401);
  await evictDurableObject(stub);
  await runInDurableObject(stub, async (instance, state) => {
    expect(instance.holds.open()).toBe(1);
    expect(state.getWebSockets(PAGE_TAG)).toHaveLength(PAGE_CAP);
    for (const socket of state.getWebSockets(PAGE_TAG)) {
      expect(Object.keys(socket.deserializeAttachment()).sort()).toEqual(["expiry", "id", "person"]);
    }
  });
  await agent.send("mail");
  await expect.poll(() => tabs.every((tab) => tab.messages.length === 1)).toBe(true);
  expect(held.socket.readyState).toBe(WebSocket.OPEN);
  held.socket.close();
  for (const tab of tabs) tab.socket.close();
}, 20000);

it("expires a resumed page and refuses incoming commands", async () => {
  const name = "pages-expiry";
  await apply(name);
  const { upgrade, directory } = await session();
  const tab = await connect(name, upgrade());
  const sending = await connect(name, upgrade());
  sending.socket.send("read");
  expect(await sending.closed).toBe(1008);
  await evictDurableObject(workspace(name));
  await runInDurableObject(directory, async (_, state) => {
    state.storage.sql.exec("UPDATE browser_session SET expiresAt = ?", new Date(0).toISOString());
  });
  await notify(name);
  expect(await tab.closed).toBe(1008);
  expect(tab.messages).toEqual([]);
}, 20000);

it("recovers missed mail by an authorised read after reconnect", async () => {
  const name = "pages-recovery";
  const agent = await listener(name);
  const { upgrade, directory } = await session();
  const tab = await connect(name, upgrade());
  tab.socket.close();
  await tab.closed;
  await agent.send("missed");
  const next = await connect(name, upgrade());
  const person = await directory.browserViewer(upgrade());
  if (!person) throw new Error("Viewer missing");
  const read = () => workspace(name).inboxFor({ caller: { kind: "person", id: person } });
  expect((await read())?.entries).toHaveLength(1);
  await Promise.all(["two", "three", "four"].map(agent.send));
  await expect.poll(() => next.messages.length).toBe(3);
  expect((await read())?.entries).toHaveLength(4);
  next.socket.close();
}, 20000);

it.each(["unbind", "renew", "remove"])(
  "closes resumed pages on %s without a frame",
  async (action) => {
    const name = `pages-${action}`;
    await apply(name);
    if (!env.DIRECTORY) throw new Error("Directory missing");
    const directory = env.DIRECTORY.getByName(DIRECTORY_NAME);
    const { id } = await directory.addPerson({ name: "Recipient", workspaces: 0 });
    const key = await PersonTokenKey.derive(new Secret(env.DEPLOYMENT_SECRET ?? ""));
    const credential = await key.sign({ person: id, generation: 1 });
    const { upgrade } = await session(`Person ${credential.reveal()}`);
    const stub = workspace(name);
    expect((await stub.fetch(upgrade())).status).toBe(403);
    const role = { topology: "build", person: id, role: "owner" };
    await post(name, "bind_role", { ...role, commandId: "bind" }, owner);
    const page = await connect(name, upgrade());
    await evictDurableObject(stub);
    if (action === "unbind") await post(name, "unbind_role", { ...role, commandId: "unbind" }, owner);
    else {
      if (action === "renew") await directory.renewPerson({ person: id, commandId: "renew" });
      else await directory.removePerson(id);
      await notify(name, id);
    }
    expect(await page.closed).toBe(1008);
    expect(page.messages).toEqual([]);
    expect((await stub.fetch(upgrade())).status).toBe(403);
  },
  20000,
);

const mode = Reflect.get(env, "PAGE_SAMPLE");
if (mode === "hour" || mode === "short")
  it(
    "samples quiet page sockets",
    async () => {
      const hour = mode === "hour";
      const metrics = instrument(WorkspaceObject.prototype, DirectoryObject.prototype);
      const start = performance.now();
      const { upgrade, directory } = await session();
      const rows = [];
      for (const size of hour ? [1, 5, 50] : [1]) {
        for (const tabs of [0, 1, 10]) {
          for (let i = 0; i < size; i++) {
            const name = `sample-${size}-${tabs}-${i}`;
            const agent = await listener(name);
            const pages = [];
            for (let n = 0; n < tabs; n++) pages.push(await connect(name, upgrade()));
            rows.push({ name, agent, pages });
            metrics.flush();
          }
        }
      }
      await settle(
        rows.map((row) => row.name),
        directory,
      );
      const current = await directory.startPage(upgrade());
      if (!current || current.expiry < Date.now() + 3700000) throw new Error("Session too short for measurement");
      const holds = await Promise.all(rows.map((row) => row.agent.hold()));
      const duration = hour ? 3600000 : 11000;
      const delay = hour ? 300000 : 5000;
      // The object subtracts time spent asking twice. Keep the harness on
      // identical five-minute boundaries so cohorts see the same renewals.
      for (const held of holds) {
        expect(held.limit).toBeGreaterThan(0);
        expect(held.limit).toBeLessThanOrEqual(delay);
      }
      const quiet = performance.now();
      console.log("SAMPLE setup", quiet - start, JSON.stringify(metrics.take()));
      const sleep = async (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      for (let elapsed = delay; elapsed < duration; elapsed += delay) {
        await sleep(quiet + elapsed - performance.now());
        await Promise.all(
          rows.map(async (row, i) => {
            const previous = holds[i];
            if (!previous || previous.socket.readyState !== WebSocket.OPEN) throw new Error("Listener lost");
            previous.socket.close();
            holds[i] = await row.agent.hold();
          }),
        );
        metrics.flush();
      }
      await sleep(quiet + duration - performance.now());
      const end = performance.now();
      const silent = metrics.take();
      console.log("SAMPLE quiet", end - quiet, JSON.stringify(silent));
      for (const cohort of Object.values(silent)) expect(cohort.alarms).toBe(0);
      expect(silent.directory?.events ?? 0).toBe(0);
      for (const held of holds) expect(held.socket.readyState).toBe(WebSocket.OPEN);
      // First contact after silence is the actual send. A pool eviction
      // before delivery fails when the object has already become inactive.
      for (const phase of ["recovery", "forced"]) {
        const startPhase = performance.now();
        const expected = phase === "recovery" ? 1 : 2;
        for (const row of rows) {
          for (const page of row.pages) expect(page.messages).toHaveLength(expected - 1);
          const stub = workspace(row.name);
          if (phase === "forced") {
            // This probe is outside both quiet and natural recovery.
            await runInDurableObject(stub, async (_, state) => {
              expect(state.getWebSockets(PAGE_TAG)).toHaveLength(row.pages.length);
            });
            await evictDurableObject(stub);
          }
          await row.agent.send(phase);
          if (row.pages.length)
            await expect.poll(() => row.pages.every((page) => page.messages.length === expected)).toBe(true);
          for (const page of row.pages) expect(page.messages).toEqual(Array(expected).fill("changed"));
          const id = await directory.browserViewer(upgrade());
          if (!id) throw new Error("Viewer missing after quiet interval");
          const read = await stub.inboxFor({ caller: { kind: "person", id } });
          expect(read?.entries).toHaveLength(expected);
          metrics.flush();
        }
        const totals = metrics.take();
        console.log(`SAMPLE ${phase}`, performance.now() - startPhase, JSON.stringify(totals));
        if (phase === "forced") {
          for (const size of hour ? [1, 5, 50] : [1])
            for (const tabs of [0, 1, 10])
              expect(totals[`sample-${size}-${tabs}`]?.instances).toBeGreaterThanOrEqual(size);
        }
      }
      for (const held of holds) held.socket.close();
      for (const row of rows) for (const page of row.pages) page.socket.close();
      metrics.finish();
    },
    hourTimeout(),
  );
function hourTimeout() {
  return mode === "hour" ? 5400000 : 120000;
}

it("reuses one expired slot after eviction without losing any live tab or hold", async () => {
  const name = "pages-replace";
  const agent = await listener(name);
  const { upgrade } = await session();
  const stub = workspace(name);
  const held = await agent.hold();
  const tabs: Awaited<ReturnType<typeof connect>>[] = [];
  for (let i = 0; i < PAGE_CAP; i++) tabs.push(await connect(name, upgrade()));
  await runInDurableObject(stub, async (_, state) => {
    const target = state.getWebSockets(PAGE_TAG)[0];
    if (!target) throw new Error("Expected page");
    target.serializeAttachment({ ...target.deserializeAttachment(), expiry: Date.now() - 1 });
  });
  await evictDurableObject(stub);
  const replacement = await connect(name, upgrade());
  expect(await Promise.race(tabs.map((tab) => tab.closed))).toBe(1008);
  expect((await stub.fetch(upgrade())).status).toBe(429);
  const live = tabs.filter((tab) => tab.socket.readyState === WebSocket.OPEN);
  expect(live).toHaveLength(PAGE_CAP - 1);
  await agent.send("after-expiry");
  const survivors = [...live, replacement];
  await expect.poll(() => survivors.every((tab) => tab.messages.length === 1)).toBe(true);
  expect(held.socket.readyState).toBe(WebSocket.OPEN);
  held.socket.close();
  for (const tab of survivors) tab.socket.close();
}, 20000);

it("serves a checked page address at the web origin and keeps it separate from receive holds", async () => {
  const name = "pages-public";
  await apply(name);
  const { upgrade } = await session();
  const url = `${origin}/workspaces?live=socket&workspace=${name}`;
  const subscribe = (source = origin) => exports.default.fetch(new Request(url, { headers: upgrade(source).headers }));
  expect((await subscribe("https://other.invalid")).status).toBe(403);
  const connected = await subscribe();
  expect(connected.status).toBe(101);
  const socket = connected.webSocket;
  if (!socket) throw new Error("Missing page socket");
  socket.accept();
  const received = new Promise((resolve) =>
    socket.addEventListener("message", (event) => resolve(event.data), { once: true }),
  );
  try {
    await evictDurableObject(workspace(name));
    await notify(name);
    expect(await received).toBe("changed");
    await runInDurableObject(workspace(name), async (instance) => expect(instance.holds.open()).toBe(0));
  } finally {
    socket.close();
  }
}, 20000);
