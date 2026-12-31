import { afterEach, expect, it, vi } from "vitest";
import { discover, type Progress } from "./discovery.ts";

afterEach(() => {
  vi.useRealTimers();
});

it("reaches a guest's only workspace last among sixty before retrying failures", async () => {
  vi.useFakeTimers();
  const names = Array.from({ length: 60 }, (_, i) => `scope-${i}`);
  const calls: string[] = [];
  let progress: Progress = { admitted: [], pending: names, unconfirmed: [] };
  for (let page = 0; page < 15; page++) {
    const search = discover(progress, async (name) => {
      calls.push(name);
      if (name === "scope-59") return true;
      return new Promise<boolean>(() => {});
    });
    await vi.advanceTimersByTimeAsync(5000);
    progress = await search;
    if (page === 0) expect(calls).toHaveLength(4);
  }
  expect(calls.slice(0, 60)).toEqual(names);
  expect(progress.admitted).toEqual(["scope-59"]);
});

it("checks previous admissions again and drops revoked access", async () => {
  const previous = { admitted: ["still", "gone"], pending: ["new", "previous"], unconfirmed: [] };
  const next = await discover(previous, async (name) => {
    if (name === "previous") throw new Error("Unavailable");
    return name !== "gone";
  });
  expect(next).toEqual({ admitted: ["new", "still"], pending: ["previous"], unconfirmed: [] });
});

it("rotates all thirteen slow admissions and drops an earlier yes on refusal", async () => {
  vi.useFakeTimers();
  const names = Array.from({ length: 13 }, (_, i) => `name-${i}`);
  let progress: Progress = { admitted: [], pending: names, unconfirmed: [] };
  const seen = new Set<string>();
  for (let page = 0; page < 3; page++) {
    const search = discover(progress, async (name) => {
      await new Promise<void>((resolve) => setTimeout(resolve, 1500));
      return page < 2 || name !== "name-11";
    });
    await vi.advanceTimersByTimeAsync(5000);
    progress = await search;
    for (const name of progress.admitted) seen.add(name);
    if (page === 0) expect(progress.unconfirmed).toEqual([]);
    if (page === 1) {
      expect(seen.size).toBe(13);
      expect(progress.unconfirmed).toHaveLength(1);
    }
  }
  expect(progress.admitted).not.toContain("name-11");
  expect(progress.unconfirmed).not.toContain("name-11");
});

it("holds timed-out slots and displays only previously admitted names as unconfirmed", async () => {
  vi.useFakeTimers();
  const pending = Array.from({ length: 15 }, (_, i) => `name-${i}`);
  let active = 0;
  let peak = 0;
  let started = 0;
  const search = discover({ pending, admitted: ["known"], unconfirmed: ["name-0"] }, async () => {
    started++;
    peak = Math.max(peak, ++active);
    await new Promise<void>((resolve) => setTimeout(resolve, 4600));
    active--;
    return true;
  });
  await vi.advanceTimersByTimeAsync(5000);
  const page = await search;
  expect(peak).toBe(4);
  expect(started).toBe(4);
  expect(page.admitted).toEqual([]);
  expect(page.unconfirmed).toEqual(["known", "name-0"]);
  const refreshed = await discover(page, async (name) => name === "known");
  expect(refreshed).toEqual({ admitted: ["known"], unconfirmed: [], pending: [] });
});
