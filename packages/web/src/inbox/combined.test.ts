import { deliveryId, instant, messageId, type PersonalInbox, type PersonalMail, topologyName } from "@politburo/core";
import { afterEach, expect, it, vi } from "vitest";
import { Inbox } from "./combined.ts";
import { presentInbox } from "./inbox-presenter.ts";
import { letter, listTime } from "./mail-presenter.ts";
import { collectPage } from "./page-keys.ts";
import { readInbox } from "./reader.ts";
import { refreshWorkspace } from "./refresh-workspace.ts";

function checked<T>(value: { ok: true; value: T } | { ok: false }): T {
  if (!value.ok) throw new Error("Invalid example");
  return value.value;
}
const topology = checked(topologyName("design"));
function answer(workspace: string, ...times: number[]): PersonalInbox {
  const entries = times.map(
    (t, i): PersonalMail => ({
      workspace,
      topology,
      delivery: checked(deliveryId(`d${i}`)),
      message: checked(messageId(`m${i}`)),
      sender: { kind: "person", person: "Alex" },
      recipient: { kind: "person", person: "Jo", role: "owner" },
      body: "Hello",
      bodyBytes: 5,
      kind: "inform",
      state: "created",
      createdAt: checked(instant(t)),
      cursor: { scope: workspace, at: checked(instant(t)), sequence: times.length - i },
    }),
  );
  return { entries, admissionTopology: topology, more: false, unread: times.length };
}
it("keeps one contribution per workspace, including on recovery and refusal", () => {
  const first = new Inbox({
    scope: { before: new Map() },
    settled: true,
    candidates: new Map([
      ["a", "hint"],
      ["b", "hint"],
    ]),
  }).withAnswer("a", answer("a", 10, 10));
  const next = first.withAnswer("b", answer("b", 11, 10)).withAnswer("b", answer("b", 11, 10));
  expect(first.page()).toMatchObject({ count: { unread: 2 }, missing: ["b"] });
  expect(next.page().entries.map((e) => [e.workspace, e.cursor.sequence])).toEqual([
    ["b", 2],
    ["a", 2],
    ["a", 1],
    ["b", 1],
  ]);
  expect(next.page()).toMatchObject({ count: { unread: 4 }, missing: [] });
  expect(next.withAnswer("a", undefined).page()).toMatchObject({ count: { unread: 2 }, missing: [], admitted: ["b"] });
});
it("advances only displayed copies and retains a missing workspace boundary", () => {
  const b = answer("b", 20).entries[0]?.cursor;
  if (!b) throw new Error("Missing cursor");
  const page = new Inbox({
    scope: { before: new Map([["b", b]]) },
    settled: true,
    candidates: new Map([
      ["a", "hint"],
      ["b", "hint"],
      ["c", "hint"],
    ]),
  })
    .withAnswer("a", answer("a", ...Array.from({ length: 50 }, () => 10)))
    .withAnswer("c", answer("c", 11, 9))
    .page();
  expect(page.entries).toHaveLength(50);
  expect(page.count).toEqual({ kind: "subtotal", unread: 52 });
  expect(page.more).toBe(true);
  expect(page.older.get("a")?.sequence).toBe(2);
  expect(page.older.get("b")).toEqual(b);
  expect(page.older.get("c")?.sequence).toBe(2);
});
afterEach(() => vi.useRealTimers());
it("gives previous answers and unstarted names separate retry budgets without disclosing unchecked names", async () => {
  vi.useFakeTimers();
  const admitted = ["a", "b", "c", "d"];
  const pending = Array.from({ length: 8 }, (_, i) => `slow${i}`);
  let active = 0,
    peak = 0;
  const run = (recover: boolean) =>
    readInbox(
      { admitted, pending, unconfirmed: ["slow0"] },
      {
        scope: { before: new Map() },
        settled: false,
        retry: true,
        read: async (name) => {
          peak = Math.max(++active, peak);
          await new Promise((resolve) =>
            setTimeout(resolve, admitted.includes(name) || (recover && name === "slow1") ? 1500 : 2000),
          );
          active--;
          if (recover && name === "a") return undefined;
          if (name.startsWith("slow") && !(recover && name === "slow1")) throw new Error("offline");
          return answer(name, 1);
        },
      },
    );
  const first = run(false);
  await vi.runAllTimersAsync();
  const one = await first;
  expect(one.inbox.page()).toMatchObject({ count: { unread: 4 }, admitted });
  expect(one.progress.unconfirmed).toEqual(["slow0"]);
  expect(one.progress.pending).toEqual(pending);
  const second = run(true);
  await vi.runAllTimersAsync();
  expect((await second).inbox.page()).toMatchObject({ count: { unread: 4 }, admitted: ["b", "c", "d", "slow1"] });
  expect(peak).toBe(4);
});
it("holds stalled slots and rotates unchecked names ahead of failures", async () => {
  vi.useFakeTimers();
  const pending = Array.from({ length: 60 }, (_, i) => `n${i}`);
  const read = vi.fn(() => new Promise<PersonalInbox>(() => {}));
  const waiting = readInbox(
    { pending, admitted: [], unconfirmed: [] },
    { scope: { before: new Map() }, settled: false, retry: false, read },
  );
  await vi.advanceTimersByTimeAsync(5000);
  expect(read).toHaveBeenCalledTimes(4);
  expect((await waiting).progress.pending).toEqual([...pending.slice(4), ...pending.slice(0, 4)]);
});

it("uses the same UTC day for all row labels across midnight", () => {
  const midnight = Date.parse("2027-01-01T00:00:00Z");
  const page = new Inbox({ scope: { before: new Map() }, settled: true, candidates: new Map([["shop", "hint"]]) })
    .withAnswer("shop", answer("shop", midnight, midnight - 1, midnight - 86400001))
    .page();
  const model = presentInbox(
    { person: "Jo", page, scope: { before: new Map() }, choices: new Map() },
    new Date(midnight),
  );
  expect(listTime("2027-01-01T09:15:00.000Z", "2027-01-03")).toBe("1 Jan");
  expect(model.rows.map((row) => row.mail.shortTime)).toEqual(["00:00", "Yesterday 23:59", "30 Dec 2026"]);
});

it("keeps a person sender neutral even when the recipient has a role", () => {
  const [entry] = answer("a", 10).entries;
  if (!entry) throw new Error("Missing person sender");
  const mail = letter(entry, { closed: false, today: "2027-01-01" });
  expect(mail).toMatchObject({ sender: "Alex", role: "owner" });
  expect(mail).not.toHaveProperty("currentSenderRole");
});

const discovery = {
  scope: { before: new Map() },
  settled: true,
  candidates: new Map([
    ["a", "hint"],
    ["b", "previous"],
    ["c", "unchecked"],
  ] as const),
};

it("distinguishes named and anonymous gaps, a zero subtotal, and settled empty scope", () => {
  const empty = { ...discovery, candidates: new Map() };
  expect(new Inbox(empty).page().count).toEqual({ kind: "known", unread: 0 });
  expect(new Inbox({ ...empty, settled: false }).page().count).toEqual({ kind: "unavailable" });
  const first = new Inbox(discovery).withAnswer("a", "timeout");
  expect(first.page()).toMatchObject({ missing: ["a", "b"], count: { kind: "unavailable" } });
  const zero = first.withAnswer("a", answer("a")).withAnswer("b", undefined);
  expect(zero.page()).toMatchObject({ missing: [], count: { kind: "subtotal", unread: 0 } });
  expect(zero.withAnswer("c", undefined).page().count).toEqual({ kind: "known", unread: 0 });
  expect(first.page().count).toEqual({ kind: "unavailable" });
  const filling = new Inbox({ ...discovery, settled: false })
    .withAnswer("a", answer("a", 1))
    .withAnswer("b", undefined)
    .withAnswer("c", undefined);
  expect(filling.page().count).toEqual({ kind: "subtotal", unread: 1 });
});

it("replaces rows and counts, deduplicates within a workspace and clears detail on refusal", () => {
  const a = answer("a", 2);
  const [entry] = a.entries;
  if (!entry) throw new Error("Expected mail");
  const scope = { before: new Map([["a", entry.cursor]]) };
  const first = new Inbox({ ...discovery, scope })
    .withAnswer("a", {
      ...a,
      entries: [entry, entry],
      selection: { admissionTopology: topology, entry },
    })
    .withAnswer("b", answer("b", 2))
    .withAnswer("c", undefined);
  scope.before.clear();
  expect(first.page().entries.map((e) => e.workspace)).toEqual(["a", "b"]);
  expect(first.page().answers.get("a")?.selection?.entry).toEqual(entry);
  const next = first.withAnswer("a", answer("a", 4, 3));
  expect(next.page().count).toEqual({ kind: "known", unread: 3 });
  expect(next.withAnswer("a", "timeout").page()).toMatchObject({
    admitted: ["b"],
    count: { kind: "subtotal", unread: 1 },
  });
  const refused = first.withAnswer("a", undefined).page();
  expect(refused).toMatchObject({ admitted: ["b"], missing: [], count: { kind: "known", unread: 1 } });
  expect(refused.answers.has("a")).toBe(false);
  expect(refused.retry.before.has("a")).toBe(false);
  expect(refused.older.has("a")).toBe(false);
  expect(first.page().retry.before.get("a")).toEqual(entry.cursor);
});

it("limits candidates and starts to the workspace and requires scoped rows for the count", () => {
  const [row] = answer("a", 4).entries;
  if (!row) throw new Error("Expected mail");
  const before = new Map([
    ["a", row.cursor],
    ["b", row.cursor],
  ]);
  const scope = { workspace: "a", topology, before };
  const inbox = new Inbox({ ...discovery, scope }).withAnswer("b", answer("b", 10));
  const wrong = { ...row, topology: checked(topologyName("other")) };
  expect(inbox.withAnswer("a", { ...answer("a"), entries: [wrong], unread: 9 }).page().count).toEqual({
    kind: "unavailable",
  });
  expect(inbox.withAnswer("a", answer("b", 3)).page().entries).toEqual([]);
  const selected = (workspace: string) => ({
    ...answer("a", 3),
    selection: { admissionTopology: topology, entry: { ...wrong, workspace } },
  });
  expect(inbox.withAnswer("a", selected("b")).page().answers.size).toBe(0);
  const page = inbox.withAnswer("a", selected("a")).page();
  expect(page.retry).toEqual({ workspace: "a", topology, before: new Map([["a", row.cursor]]) });
  expect(page.count).toEqual({ kind: "known", unread: 1 });
  expect(page.admitted).toEqual(["a"]);
});

it("retries from the third page's starts and advances only rows still shown after recovery", () => {
  const a = answer("a", ...Array.from({ length: 151 }, (_, i) => 200 - i));
  const b = answer("b", 300, 250, 240);
  const start = b.entries[0]?.cursor;
  if (!start) throw new Error("Expected a start");
  const candidates = new Map([
    ["a", "hint"],
    ["b", "previous"],
  ] as const);
  function read(before: ReadonlyMap<string, PersonalMail["cursor"]>, recover: boolean) {
    const inbox = new Inbox({ ...discovery, candidates, scope: { before } });
    function batch(name: string, all: PersonalInbox) {
      const sequence = before.get(name)?.sequence ?? Infinity;
      const rows = all.entries.filter((e) => e.cursor.sequence < sequence);
      return { ...all, entries: rows.slice(0, 50), more: rows.length > 50 };
    }
    return inbox
      .withAnswer("a", batch("a", a))
      .withAnswer("b", recover ? batch("b", b) : "timeout")
      .page();
  }
  const one = read(new Map([["b", start]]), false);
  const two = read(one.older, false);
  const three = read(two.older, false);
  expect(three.older.get("b")).toEqual(start);
  expect(three.count).toEqual({ kind: "subtotal", unread: 100 });
  const retry = read(three.retry.before, true);
  expect(retry.entries.slice(0, 3)).toEqual([...b.entries.slice(1), three.entries[0]]);
  expect(retry.count).toEqual({ kind: "known", unread: 100 });
  expect(retry.more).toBe(true);
  const last = read(retry.older, true);
  expect(last.more).toBe(false);
  expect([one, two, retry, last].flatMap((p) => p.entries)).toEqual([
    ...a.entries.slice(0, 100),
    ...b.entries.slice(1),
    ...a.entries.slice(100),
  ]);
});

it("retains the start of a workspace entirely below the cut", () => {
  const [row] = answer("b", 20).entries;
  if (!row) throw new Error("Expected mail");
  const scope = { before: new Map([["b", row.cursor]]) };
  const page = new Inbox({ ...discovery, scope })
    .withAnswer("a", answer("a", ...Array.from({ length: 50 }, () => 10)))
    .withAnswer("b", answer("b", 9))
    .withAnswer("c", undefined)
    .page();
  expect(page.older.get("b")).toEqual(row.cursor);
  expect(page.more).toBe(true);
  expect(page.count).toEqual({ kind: "known", unread: 51 });
});

it("does not repeat a refused or unchecked workspace in the Retry filter", () => {
  const start = answer("c", 3).entries[0]?.cursor;
  if (!start) throw new Error("Expected a start");
  const scope = { workspace: "c", before: new Map([["c", start]]) };
  const inbox = new Inbox({ ...discovery, scope });
  const denied = inbox.withAnswer("c", undefined).page();
  for (const page of [inbox.page(), denied]) {
    expect(page.retry).toEqual({ before: new Map() });
    expect(page.older.size).toBe(0);
    expect(page.missing).toEqual([]);
  }
});

it("takes ownership of nested answers without freezing the caller's data", () => {
  const [entry] = answer("a", 5).entries;
  if (!entry) throw new Error("Expected mail");
  const row = { ...entry, cursor: { ...entry.cursor } };
  const source = { ...answer("a", 5), entries: [row], selection: { admissionTopology: topology, entry: row } };
  const candidates = new Map(discovery.candidates);
  const results = new Map([["a", source]]);
  const first = new Inbox({ ...discovery, candidates }, results);
  const second = first.withAnswer("b", answer("b", 3));
  const page = first.page();
  row.cursor.sequence = 42;
  row.body = "changed";
  source.entries.length = 0;
  source.unread = 99;
  results.clear();
  candidates.clear();
  expect(page.answers.get("a")).toMatchObject({ entries: [entry], unread: 1, selection: { entry } });
  expect(first.page().entries).toEqual([entry]);
  expect(second.page().entries[0]).toEqual(entry);
  expect(second.page().count).toEqual({ kind: "subtotal", unread: 2 });

  const replacement = { ...answer("a", 6), entries: [{ ...entry }] };
  const third = second.withAnswer("a", replacement);
  replacement.entries.length = 0;
  replacement.unread = 0;
  expect(third.page().entries[0]).toEqual(entry);
  expect(third.page().count).toEqual({ kind: "subtotal", unread: 2 });
});

it("keeps a named timeout's filter and cursor despite later input and output changes", () => {
  const cursor = { scope: "a", at: checked(instant(8)), sequence: 9 };
  const scope = { workspace: "a", topology, before: new Map([["a", cursor]]) };
  const inbox = new Inbox({ ...discovery, scope }).withAnswer("a", "timeout");
  const page = inbox.page();
  cursor.sequence = 1;
  scope.workspace = "b";
  expect(page.retry).toMatchObject({ workspace: "a", topology });
  expect(page.retry.before.get("a")?.sequence).toBe(9);
  expect(page.older.get("a")?.sequence).toBe(9);
  Object.assign(page.retry.before.get("a") ?? {}, { sequence: 2 });
  expect(inbox.page().retry.before.get("a")?.sequence).toBe(9);
});

it("isolates returned mail and detail from other pages", () => {
  const [entry] = answer("a", 3).entries;
  if (!entry) throw new Error("Expected mail");
  const inbox = new Inbox(discovery).withAnswer("a", {
    ...answer("a", 3),
    selection: { admissionTopology: topology, entry },
  });
  const other = inbox.page();
  const page = inbox.page();
  Object.assign(page.entries[0]?.cursor ?? {}, { sequence: 8 });
  Object.assign(page.answers.get("a")?.selection?.entry ?? {}, { body: "changed" });
  Object.assign(page.answers.get("a") ?? {}, { unread: 9 });
  for (const snapshot of [other, inbox.page()]) {
    expect(snapshot.entries).toEqual([entry]);
    expect(snapshot.answers.get("a")).toMatchObject({ unread: 1, selection: { entry } });
    expect(snapshot.older.get("a")).toEqual(entry.cursor);
  }
});

it("keeps Older when exactly 50 rows fit and the workspace has more", () => {
  const batch = answer("a", ...Array.from({ length: 50 }, () => 5));
  const page = new Inbox(discovery).withAnswer("a", { ...batch, more: true }).page();
  expect(page.entries).toHaveLength(50);
  expect(page.more).toBe(true);
});

it("reads only the hinted workspace after silence and sends only its newly checked visible rows", async () => {
  const scope = { before: new Map(), topology };
  const page = collectPage(
    scope,
    new Map([
      ["a", answer("a", 1)],
      ["b", answer("b", 3)],
    ]),
    true,
  );
  const read = vi.fn(async (name: string) => answer(name, 4, 2));
  const change = await refreshWorkspace({ scope, page, workspace: "a", read });
  expect(read.mock.calls).toEqual([["a"]]);
  expect(change?.view).toMatchObject({ revision: 1, unread: 3, shown: 3 });
  expect(change?.entries.map((row) => row.workspace)).toEqual(["a", "a"]);
  expect(change?.view.rows.map((row) => row.workspace)).toEqual(["a", "b", "a"]);
  expect(page.revision).toBe(0);
  expect(await refreshWorkspace({ scope, page, workspace: "c", read })).toBeUndefined();
  expect(read).toHaveBeenCalledTimes(1);
});

it("drops refusals and distinguishes a crossed or failed read from a refusal", async () => {
  const scope = { before: new Map() };
  const page = collectPage(
    scope,
    new Map([
      ["a", answer("a", 1)],
      ["b", answer("b", 3)],
    ]),
    true,
  );
  const request = { scope, page, workspace: "a" };
  const removed = await refreshWorkspace({ ...request, read: async () => undefined });
  expect(removed?.view.workspaces.has("a")).toBe(false);
  expect(removed?.view.unread).toBe(1);
  expect(removed?.entries).toEqual([]);
  expect(await refreshWorkspace({ ...request, read: async () => answer("b", 5) })).toBeUndefined();
  expect(
    await refreshWorkspace({
      ...request,
      read: async () => {
        throw new Error("offline");
      },
    }),
  ).toBeUndefined();
});

it("returns no hidden entries and preserves only validated timeout boundaries", async () => {
  const before = answer("c", 70).entries[0]?.cursor;
  if (!before) throw new Error("Missing cursor");
  const scope = {
    before: new Map([
      ["c", before],
      ["other", before],
    ]),
  };
  const page = collectPage(
    scope,
    new Map([
      ["a", answer("a", 1)],
      ["b", answer("b", ...Array.from({ length: 50 }, (_, i) => 100 - i))],
    ]),
    false,
  );
  const result = await refreshWorkspace({
    scope,
    page,
    workspace: "a",
    knownTimeouts: new Set(["c"]),
    read: async () => answer("a", 2),
  });
  expect(result?.entries).toEqual([]);
  expect(result?.view.older?.get("c")).toEqual(before);
  expect(result?.view.older?.has("other")).toBe(false);
});

it("offers teams only in admitted workspaces and distinguishes filtered, incomplete and first mail", () => {
  const base = { before: new Map() };
  const present = (inbox: Inbox, scope: Parameters<typeof presentInbox>[0]["scope"] = base) =>
    presentInbox({ person: "Jo", page: inbox.page(), scope, choices: new Map() }, new Date(0));
  const inbox = new Inbox({
    scope: base,
    candidates: new Map([
      ["design", "hint"],
      ["draft", "hint"],
    ]),
    settled: true,
  });
  const partial = inbox.withAnswer("design", answer("design"));
  const complete = partial.withAnswer("draft", undefined);
  expect(present(inbox).empty).toBe("Couldn’t load mail");
  expect(present(partial).empty).toBe("No matching mail in workspaces that answered");
  expect(present(partial).teams).toEqual([{ name: "design", href: "/workspaces/tree?workspace=design" }]);
  expect(present(complete).empty).toBe("Nothing to deal with");
  const before = answer("design", 7).entries[0]?.cursor;
  if (!before) throw new Error("Missing cursor");
  for (const scope of [
    { before: new Map([["design", before]]) },
    { ...base, workspace: "design" },
    { ...base, workspace: "draft" },
    { ...base, topology },
  ])
    expect(present(complete, scope).empty).toBe("No matching mail");
});

it("keeps the sequence prefix at the Older boundary when a workspace clock steps back", () => {
  const scope = { before: new Map() };
  const a = answer("a", 10, 500);
  const b = answer("b", ...Array.from({ length: 49 }, (_, i) => 100 - i));
  const page = new Inbox({
    scope,
    settled: true,
    candidates: new Map([
      ["a", "hint"],
      ["b", "hint"],
    ]),
  })
    .withAnswer("a", a)
    .withAnswer("b", b)
    .page();
  expect(page.entries.at(-1)?.cursor).toEqual(a.entries[0]?.cursor);
  expect(page.older.get("a")?.sequence).toBe(2);
  const initial = collectPage(scope, page.answers, true);
  expect(initial.older).toEqual(page.older);
  expect(initial.rows.at(-1)?.cursor.sequence).toBe(1);
});

it("preserves the segment on retry and rejects an answer from the other list", () => {
  const inbox = new Inbox({
    scope: { segment: "done", before: new Map() },
    settled: true,
    candidates: new Map([["a", "hint"]]),
  });
  const open = answer("a", 10);
  const crossed = inbox.withAnswer("a", open).page();
  expect(crossed.missing).toEqual(["a"]);
  expect(crossed.retry.segment).toBe("done");
  const row = open.entries[0];
  if (!row || row.state === "returned") throw new Error("Missing incoming copy");
  const done = { ...open, entries: [{ ...row, state: "done" as const }] };
  const page = inbox.withAnswer("a", done).page();
  expect(page.count).toEqual({ kind: "known", unread: 1 });
  expect(page.retry.segment).toBe("done");
});
