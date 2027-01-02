import { deliveryId, instant, topologyName } from "@politburo/core";
import { expect, it } from "vitest";
import { collectPage, Refreshes, replacePage } from "./page-keys.ts";

function checked<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (!result.ok) throw new Error("Invalid example");
  return result.value;
}
function answer(workspace: string, first: number, count = 50) {
  return {
    unread: count,
    more: false,
    entries: Array.from({ length: count }, (_, i) => ({
      workspace,
      topology: checked(topologyName("build")),
      delivery: checked(deliveryId(`d${first - i}`)),
      cursor: { scope: "a".repeat(64), at: checked(instant(first - i)), sequence: first - i },
    })),
  };
}
const scope = { before: new Map() };
const page = () =>
  collectPage(
    scope,
    new Map([
      ["a", answer("a", 150)],
      ["b", answer("b", 100)],
      ["c", answer("c", 50)],
    ]),
    true,
  );

it("drops revoked workspaces immediately and never advances over an omitted row", () => {
  const start = page();
  expect(start.rows).toHaveLength(100);
  expect(start.workspaces.get("c")?.truncated).toBe(true);
  expect(start.gap).toBe(false);
  const first = replacePage(start, "a", undefined, scope);
  expect(first.workspaces.has("a")).toBe(false);
  expect(first.gap).toBe(false);
  expect(first.rows[0]?.workspace).toBe("b");
  expect(first.refresh).toBe(true);
  expect(first.unread).toBe(100);
  expect(first.shown).toBe(0);
  expect(first.older).toBeUndefined();
  const second = replacePage(first, "b", undefined, scope);
  expect(second.rows).toHaveLength(0);
  expect(second.gap).toBe(true);
  expect(second.refresh).toBe(true);
  expect(second.unread).toBe(50);
  expect(second.warning).toBe(true);
  expect(second.empty).toBe(false);
  expect(second.older).toBeUndefined();
  expect([...second.workspaces.keys()]).toEqual(["c"]);
});
it("shows the proved prefix and keeps coverage on an ordinary single-workspace update", () => {
  const next = replacePage(page(), "a", answer("a", 200), scope);
  expect(next.refresh).toBe(false);
  expect(next.shown).toBe(50);
  expect(next.warning).toBe(false);
  expect(next.gap).toBe(false);
  expect(next.older?.get("a")?.at).toBe(151);
  const partial = replacePage(next, "a", answer("a", 201, 10), scope);
  expect(partial.shown).toBe(10);
  expect(partial.gap).toBe(false);
  expect(partial.older?.get("a")?.at).toBe(192);
  expect(partial.older?.has("b")).toBe(false);
});
it("preserves incomplete discovery and drops fresh rows below an unknown boundary", () => {
  const start = collectPage(
    scope,
    new Map([
      ["a", answer("a", 150)],
      ["b", answer("b", 100)],
      ["c", answer("c", 50)],
    ]),
    false,
  );
  const next = replacePage(start, "a", answer("a", 150), scope);
  expect(next.warning).toBe(true);
  expect(next.complete).toBe(false);
  const fewer = replacePage(replacePage(next, "b", undefined, scope), "a", answer("a", 30, 20), scope);
  expect(fewer.rows).toHaveLength(0);
  expect(fewer.gap).toBe(true);
  expect(fewer.empty).toBe(false);
});
it("rejects superseded answers even at the same revision and retains coalesced hints", () => {
  const queue = new Refreshes(2);
  queue.hint("a");
  const first = queue.next();
  if (!first) throw new Error("Expected a read");
  queue.hint("b");
  queue.hint("a");
  queue.hint("a");
  expect(queue.next()).toBeUndefined();
  queue.cancel(first);
  const second = queue.next();
  if (!second) throw new Error("Expected another read");
  expect(queue.accept(first, 3)).toBe(false);
  expect(queue.accept(second, 4)).toBe(false);
  expect(queue.accept(second, 3)).toBe(true);
  expect(queue.accept(second, 3)).toBe(false);
  expect(queue.next()).toEqual({ workspace: "a", revision: 3 });
});

it("distinguishes missing answers from a complete zero after a refusal", () => {
  const partial = collectPage(scope, new Map([["a", answer("a", 100)]]), false);
  const lost = replacePage(partial, "a", undefined, scope);
  expect(lost.warning).toBe(true);
  expect(lost.empty).toBe(false);
  expect(lost.unread).toBeUndefined();
  const zero = collectPage(scope, new Map(), true);
  expect(zero.empty).toBe(true);
  expect(zero.unread).toBe(0);
});

it("never skips an unshown row in another workspace when keys rise into view", () => {
  const a = answer("a", 300);
  const b = answer("b", 200);
  const first = b.entries[0];
  if (!first) throw new Error("Missing first row");
  const filtered = { before: new Map([["b", first.cursor]]) };
  const original = collectPage(
    filtered,
    new Map([
      ["a", a],
      ["b", b],
    ]),
    true,
  );
  const next = replacePage(original, "a", answer("a", 301, 3), filtered);
  expect(next.refresh).toBe(true);
  expect(next.older?.get("b")).toEqual(first.cursor);
  expect(next.shown).toBe(3);
  expect(next.older?.get("a")?.at).toBe(299);
  expect(original.shown).toBe(50);
  expect(original.unread).toBe(100);
});

it("bounds all visible rows at a short answer's unknown continuation", () => {
  const limited = { ...answer("a", 500, 1), more: true };
  const b = answer("b", 200);
  const short = collectPage(
    scope,
    new Map([
      ["a", limited],
      ["b", b],
    ]),
    true,
  );
  const replaced = replacePage(page(), "a", limited, scope);
  for (const result of [short, replaced]) {
    expect(result.shown).toBe(1);
    expect(result.gap).toBe(true);
    expect(result.older?.get("a")?.at).toBe(500);
    expect(result.older?.has("b")).toBe(false);
  }
  const none = collectPage(
    scope,
    new Map([
      ["a", { ...limited, entries: [] }],
      ["b", b],
    ]),
    true,
  );
  expect(none.shown).toBe(0);
  expect(none.gap).toBe(true);
  expect(none.older).toBeUndefined();
});

it("compares only available heads on refresh even when a later event has an earlier time", () => {
  const a = answer("a", 500, 2);
  const first = a.entries[0];
  if (!first) throw new Error("Missing row");
  first.cursor.at = checked(instant(10));
  const start = collectPage(
    scope,
    new Map([
      ["a", a],
      ["b", answer("b", 50, 1)],
    ]),
    true,
  );
  const next = replacePage(start, "b", answer("b", 30, 1), scope);
  expect(next.rows.map((row) => row.cursor.at)).toEqual([30, 10, 499]);
  const updated = replacePage(next, "a", a, scope);
  expect(updated.rows).toEqual(next.rows);
  expect(updated.unread).toBe(3);
});

it("can refresh a full page from one workspace while another head remains unseen", () => {
  const a = { ...answer("a", 200), more: true };
  const start = collectPage(
    scope,
    new Map([
      ["a", a],
      ["b", answer("b", 100)],
    ]),
    true,
  );
  expect(start.rows).toHaveLength(50);
  const next = replacePage(start, "a", { ...answer("a", 201), more: true }, scope);
  expect(next.shown).toBe(50);
  expect(next.older?.get("a")?.sequence).toBe(152);
  expect(next.refresh).toBe(false);
  const unknown = replacePage(next, "a", answer("a", 120), scope);
  expect(unknown.shown).toBe(0);
  expect(unknown.gap).toBe(true);
});

it("caps the live total and recovers an exact subtotal after a replacement", () => {
  const start = collectPage(
    scope,
    new Map([
      ["a", { ...answer("a", 20, 1), unread: 90 }],
      ["b", { ...answer("b", 30, 1), unread: 25 }],
    ]),
    false,
  );
  expect(start.unread).toBe(100);
  const next = replacePage(start, "b", { ...answer("b", 31, 1), unread: 9 }, scope);
  expect(next.warning).toBe(true);
  expect(next.unread).toBe(99);
});
