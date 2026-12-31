import { afterEach, expect, it, vi } from "vitest";
import { discover, type Progress } from "./discovery.ts";

afterEach(() => {
  vi.useRealTimers();
});

it("reaches a guest's only workspace last among sixty before retrying failures", async () => {
  vi.useFakeTimers();
  const names = Array.from({ length: 60 }, (_, i) => `scope-${i}`);
  const calls: string[] = [];
  let progress: Progress = { admitted: [], untried: names, failed: [] };
  for (let page = 0; page < 5; page++) {
    const search = discover(progress, async (name) => {
      calls.push(name);
      if (name === "scope-59") return true;
      return new Promise<boolean>(() => {});
    });
    await vi.advanceTimersByTimeAsync(5000);
    progress = await search;
    if (page === 0) expect(calls).toHaveLength(12);
  }
  expect(calls.slice(0, 60)).toEqual(names);
  expect(progress.admitted).toEqual(["scope-59"]);
});

it("checks previous admissions again and drops revoked access", async () => {
  const previous = { admitted: ["still", "gone"], untried: ["new"], failed: ["previous"] };
  const next = await discover(previous, async (name) => {
    if (name === "previous") throw new Error("Unavailable");
    return name !== "gone";
  });
  expect(next).toEqual({ admitted: ["new", "still"], untried: [], failed: ["previous"] });
});
