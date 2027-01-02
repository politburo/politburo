import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { deliveryId, instant, topologyName } from "@politburo/core";
import { collectPage, replacePage, type Scope } from "@politburo/web";
import { expect, it } from "vitest";
import { DIRECTORY_NAME } from "../directory-object/directory-object.ts";
import { openPage, sealPage } from "./page-snapshot.ts";

function checked<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (!result.ok) throw new Error("Invalid fixture");
  return result.value;
}
const max = Number.MAX_SAFE_INTEGER;
const at = checked(instant(-max + 1000));
const topology = checked(topologyName("t".repeat(64)));
const name = (i: number) => String(i).padStart(64, "w");
const boundary = { scope: "f".repeat(64), at, sequence: max };
function fixture(n: number, widest = false) {
  const session = { id: crypto.randomUUID(), person: "viewer" };
  const names = Array.from({ length: n }, (_, i) => name(i));
  const scope: Scope = { topology, before: new Map([...names, "undisclosed"].map((key) => [key, boundary])) };
  const context = { session, scope, page: crypto.randomUUID() };
  const answers = new Map(
    names.map((workspace, index) => [
      workspace,
      {
        unread: max,
        more: false,
        admissionTopology: "private-topology",
        entries: Array.from(
          { length: widest ? (n === 1 ? 50 : n === 5 ? 20 : index < 10 ? 0 : index < 30 ? 3 : 2) : 50 },
          (_, i) => ({
            workspace,
            topology,
            body: "private body",
            sender: "undisclosed sender",
            delivery: checked(deliveryId(String(i).padStart(64, "d"))),
            cursor: { ...boundary, sequence: max - i - 1, at: checked(instant(-max + index + 1)) },
          }),
        ),
      },
    ]),
  );
  return { context, state: { ...collectPage(scope, answers, false), revision: max } };
}
it.each([1, 5, 50])("bounds the actual signed wire at %i workspaces", async (n) => {
  const { context, state } = fixture(n, true);
  const value = await sealPage(context, state);
  if (!value) throw new Error("Missing snapshot");
  const bytes = new TextEncoder().encode(value).length;
  expect(bytes).toBeLessThanOrEqual(32000);
  const decoded = await openPage(context, value);
  expect(decoded?.rows.length).toBe(Math.min(n * 50, 100));
  expect(decoded?.workspaces.size).toBe(n);
  expect(decoded?.complete).toBe(false);
  expect(decoded?.revision).toBe(max);
  const text = atob(value.split(".")[0]?.replaceAll("-", "+").replaceAll("_", "/") ?? "");
  for (const field of ["undisclosed", "private", context.session.id, context.session.person, context.page, topology])
    expect(text.includes(field)).toBe(false);
  expect(bytes).toBe(n === 1 ? 7435 : n === 5 ? 15536 : 27309);
});
it("binds the same page, person, session, scope and exact boundaries", async () => {
  const { context, state } = fixture(5);
  const value = await sealPage(context, state);
  if (!value) throw new Error("Missing snapshot");
  const { session, scope } = context;
  for (const other of [
    { ...context, page: "else" },
    { ...context, session: { ...session, id: crypto.randomUUID() } },
    { ...context, session: { ...session, person: "else" } },
    { ...context, scope: { before: scope.before } },
    { ...context, scope: { ...scope, workspace: name(1) } },
    { ...context, scope: { ...scope, before: new Map() } },
  ]) {
    expect(await openPage(other, value)).toBeUndefined();
  }
  for (const invalid of ["", value.slice(1), `${value}0`, "a".repeat(32001)])
    expect(await openPage(context, invalid)).toBeUndefined();
  expect((await openPage(context, value))?.revision).toBe(max);
});
it("falls back to ordinary refresh above the wire bound", async () => {
  const { context, state } = fixture(100);
  expect((await sealPage(context, state)) === undefined).toBe(true);
});

it("keeps separate tabs and carries truncation and coverage across successive signed answers", async () => {
  const { context, state } = fixture(3);
  const second = { ...context, page: crypto.randomUUID() };
  const first = await sealPage(context, { ...state, revision: 0 });
  const other = await sealPage(second, { ...state, revision: 0 });
  if (!first || !other) throw new Error("Missing either tab");
  expect(await openPage(second, first)).toBeUndefined();
  const read = await openPage(context, first);
  if (!read) throw new Error("Read failed");
  const changed = replacePage(read, name(2), undefined, context.scope);
  const next = await sealPage(context, changed);
  if (!next) throw new Error("Missing replacement");
  const resumed = await openPage(context, next);
  if (!resumed) throw new Error("Replacement lost");
  expect(resumed.workspaces.has(name(2))).toBe(false);
  expect(resumed.revision).toBe(1);
  expect(resumed.complete).toBe(false);
  const missing = replacePage(resumed, name(1), undefined, context.scope);
  expect(missing.gap).toBe(true);
  expect(missing.empty).toBe(false);
  expect((await openPage(second, other))?.workspaces.size).toBe(3);
});

const hour = Reflect.get(env, "PAGE_SAMPLE") === "hour";
it(
  "resumes two signed pages after silence and directory eviction until sign-out",
  async () => {
    if (!env.DIRECTORY) throw new Error("Directory missing");
    const directory = env.DIRECTORY.getByName(DIRECTORY_NAME);
    const origin = "https://example.invalid";
    const authorised = (authorization: string) => new Request(origin, { headers: { authorization } });
    const issued = await directory.issueBrowserLink(authorised(`Owner ${env.OWNER_TOKEN}`));
    if (!issued.ok) throw new Error("Link failed");
    const opened = await directory.redeemBrowserLink(authorised(await issued.text()));
    const cookie = opened.headers.get("set-cookie")?.split(";")[0];
    if (!cookie) throw new Error("Missing session");
    const current = () => directory.startPage(new Request(origin, { headers: { cookie } }));
    const session = await current();
    if (!session) throw new Error("Missing viewer");
    const { context, state } = fixture(5);
    const pages = await Promise.all(
      [1, 2].map(async (revision) => {
        const page = crypto.randomUUID();
        const value = await sealPage({ ...context, page, session }, { ...state, revision });
        if (!value) throw new Error("Missing signed page");
        return { page, revision, value };
      }),
    );
    if (hour) await new Promise((resolve) => setTimeout(resolve, 3600000));
    const read = async ({ page, value }: (typeof pages)[number]) => {
      const fresh = await current();
      return fresh && openPage({ ...context, session: fresh, page }, value);
    };
    for (const page of pages) expect((await read(page))?.revision).toBe(page.revision);
    // A real session read must be the first request after silence. The
    // pool can only force eviction once an object is running again.
    await evictDurableObject(directory);
    for (const page of pages) expect((await read(page))?.revision).toBe(page.revision);
    await runInDurableObject(directory, async (_, state) => {
      state.storage.sql.exec("DELETE FROM browser_session");
    });
    for (const page of pages) expect(await read(page)).toBeUndefined();
  },
  hour ? 3900000 : 20000,
);

it("keeps a known timeout's navigation start outside the value until recovery", async () => {
  const { context, state } = fixture(1);
  const workspace = name(0);
  const scope = { ...context.scope, before: new Map([...context.scope.before, ["known-gap", boundary]]) };
  const page = { ...context, scope };
  const timedOut = new Set(["known-gap"]);
  const input = { ...state, revision: 0 };
  const value = await sealPage(page, input);
  if (!value) throw new Error("Missing value");
  const text = atob(value.split(".")[0]?.replaceAll("-", "+").replaceAll("_", "/") ?? "");
  expect(text.includes("known-gap")).toBe(false);
  const resumed = await openPage(page, value);
  if (!resumed) throw new Error("Lost page");
  const fresh = { entries: resumed.rows.map((row) => ({ ...row, topology })), unread: 1, more: true };
  const next = replacePage(resumed, workspace, fresh, scope, timedOut);
  expect(next.older?.get("known-gap")).toEqual(boundary);
  expect(next.older?.has("undisclosed")).toBe(false);
  expect(next.workspaces.has("known-gap")).toBe(false);
  expect(next.warning).toBe(true);
  expect(replacePage(resumed, workspace, fresh, scope).older).toBeUndefined();
  const again = await sealPage(page, next);
  if (!again) throw new Error("Missing second wire");
  const decoded = await openPage(page, again);
  if (!decoded) throw new Error("Missing second page");
  const recovered = replacePage(decoded, workspace, fresh, scope, timedOut);
  expect(recovered.older?.get("known-gap")).toEqual(boundary);
  expect(recovered.workspaces.has("known-gap")).toBe(false);
  if (!recovered.older) throw new Error("Missing navigation");
  const retry = collectPage(
    { before: recovered.older },
    new Map([["known-gap", { entries: [], unread: 0, more: false }]]),
    true,
  );
  expect(retry.workspaces.get("known-gap")?.start).toEqual(boundary);
  expect(retry.warning).toBe(false);
});

it("never signs more than fifty unseen keys after losing the displayed block", async () => {
  const { context, state } = fixture(3);
  const start = { ...state, revision: 0 };
  async function roundTrip(input: Parameters<typeof sealPage>[1]) {
    const value = await sealPage(context, input);
    if (!value) throw new Error("No signed value");
    const result = await openPage(context, value);
    if (!result) throw new Error("No resumed page");
    return result;
  }
  const first = await roundTrip(start);
  const next = await roundTrip(replacePage(first, name(2), undefined, context.scope));
  const entries = next.rows.map((row) => ({
    ...row,
    workspace: name(0),
    topology,
    cursor: { ...row.cursor, at: checked(instant(-max + 1)) },
  }));
  const changed = replacePage(next, name(0), { unread: 50, entries, more: false }, context.scope);
  expect(changed.shown).toBe(0);
  expect(changed.rows).toHaveLength(50);
  expect(changed.workspaces.get(name(0))?.truncated).toBe(true);
  const resumed = await roundTrip(changed);
  expect(resumed.rows.length - resumed.shown).toBe(50);
  expect(replacePage(resumed, name(1), undefined, context.scope).gap).toBe(true);
  expect((await sealPage(context, { ...first, shown: 0 })) === undefined).toBe(true);
});

it("binds a live snapshot to the segment even without a starting cursor", async () => {
  const { context } = fixture(1);
  const scope = { before: new Map() };
  const state = collectPage(scope, new Map([[name(0), { unread: 1, entries: [], more: false }]]), true);
  const open = { ...context, scope: { ...scope, segment: "open" as const } };
  const value = await sealPage(open, state);
  if (!value) throw new Error("Missing snapshot");
  expect(await openPage(open, value)).toBeDefined();
  expect(await openPage({ ...context, scope }, value)).toBeUndefined();
  expect(await openPage({ ...context, scope: { ...scope, segment: "done" } }, value)).toBeUndefined();
});
