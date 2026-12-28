import { describe, expect, it } from "vitest";
import { AIM_SECONDS, took } from "./took.ts";

describe("how long the check took", () => {
  it("is said without a warning at the aim of 6 minutes", () => {
    expect(AIM_SECONDS).toBe(360);
    expect(took({ started: 1_000, ended: 1_360, attempt: 1 })).toEqual({
      line: "The check took 6m0s from its first step.",
      warns: false,
    });
  });

  it("warns a second past the aim", () => {
    expect(took({ started: 1_000, ended: 1_361, attempt: 1 })).toEqual({
      line: "The check took 6m1s from its first step.",
      warns: true,
    });
  });

  it("does not warn on a later attempt, whose time counts the wait between attempts", () => {
    expect(took({ started: 1_000, ended: 9_000, attempt: 2 })).toEqual({
      line: "Attempt 2 of the check ended 133m20s after the first attempt's first step, a time that counts the wait between attempts.",
      warns: false,
    });
  });
});
