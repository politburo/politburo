import { deliveryId, instant, messageId, type PersonalInbox, type PersonalMail, topologyName } from "@politburo/core";
import { afterEach, expect, it, vi } from "vitest";
import { CombinedInbox } from "./combined.ts";
import { presentInbox } from "./inbox-presenter.ts";
import { letter } from "./mail-presenter.ts";
import { readInbox } from "./reader.ts";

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
  const first = new CombinedInbox(["a", "b"]).withAnswer("a", answer("a", 10, 10));
  const next = first.withAnswer("b", answer("b", 11, 10)).withAnswer("b", answer("b", 11, 10));
  expect(first.page()).toMatchObject({ unread: 2, missing: ["b"] });
  expect(next.page().entries.map((e) => [e.workspace, e.cursor.sequence])).toEqual([
    ["b", 2],
    ["a", 2],
    ["a", 1],
    ["b", 1],
  ]);
  expect(next.page()).toMatchObject({ unread: 4, missing: [] });
  expect(next.withAnswer("a", undefined).page()).toMatchObject({ unread: 2, missing: [], admitted: ["b"] });
});
it("advances only displayed copies and retains a missing workspace boundary", () => {
  const b = answer("b", 20).entries[0]?.cursor;
  if (!b) throw new Error("Missing cursor");
  const page = new CombinedInbox(["a", "b", "c"])
    .withAnswer("a", answer("a", ...Array.from({ length: 50 }, () => 10)))
    .withAnswer("c", answer("c", 11, 9))
    .page(new Map([["b", b]]));
  expect(page.entries).toHaveLength(50);
  expect(page.unread).toBe(52);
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
  expect(one.inbox.page()).toMatchObject({ unread: 4, admitted });
  expect(one.progress.unconfirmed).toEqual(["slow0"]);
  expect(one.progress.pending).toEqual(pending);
  const second = run(true);
  await vi.runAllTimersAsync();
  expect((await second).inbox.page()).toMatchObject({ unread: 4, admitted: ["b", "c", "d", "slow1"] });
  expect(peak).toBe(4);
});
it("holds stalled slots and rotates unchecked names ahead of failures", async () => {
  vi.useFakeTimers();
  const pending = Array.from({ length: 60 }, (_, i) => `n${i}`);
  const read = vi.fn(() => new Promise<PersonalInbox>(() => {}));
  const waiting = readInbox({ pending, admitted: [], unconfirmed: [] }, { retry: false, read });
  await vi.advanceTimersByTimeAsync(5000);
  expect(read).toHaveBeenCalledTimes(4);
  expect((await waiting).progress.pending).toEqual([...pending.slice(4), ...pending.slice(0, 4)]);
});

it("uses the same UTC day for all row labels across midnight", () => {
  const midnight = Date.parse("2027-01-01T00:00:00Z");
  const page = new CombinedInbox(["shop"])
    .withAnswer("shop", answer("shop", midnight, midnight - 1, midnight - 86400001))
    .page();
  const model = presentInbox(
    { person: "Jo", page, scope: { before: new Map() }, unconfirmed: [], choices: new Map() },
    new Date(midnight),
  );
  expect(model.rows.map((row) => row.mail.shortTime)).toEqual(["00:00", "Yesterday", "2026-12-30"]);
});

it("keeps a person sender neutral even when the recipient has a role", () => {
  const [entry] = answer("a", 10).entries;
  if (!entry) throw new Error("Missing person sender");
  const mail = letter(entry, { closed: false, today: "2027-01-01" });
  expect(mail).toMatchObject({ sender: "Alex", role: "owner" });
  expect(mail).not.toHaveProperty("currentSenderRole");
});
