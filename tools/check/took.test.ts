import { describe, expect, it } from "vitest";
import { AIM_SECONDS, took } from "./took.ts";

describe("how long the check took", () => {
  it("is said without a warning at the aim of 6 minutes", () => {
    expect(AIM_SECONDS).toBe(360);
    expect(took({ started: 1_000, startedIn: 1, ended: 1_360, attempt: 1 })).toEqual({
      line: "The check took 6m0s from its first step.",
      warns: false,
    });
  });

  it("warns a second past the aim", () => {
    expect(took({ started: 1_000, startedIn: 1, ended: 1_361, attempt: 1 })).toEqual({
      line: "The check took 6m1s from its first step.",
      warns: true,
    });
  });

  it("does not warn on a later attempt whose clock an earlier one started, a time that counts the wait between", () => {
    expect(took({ started: 1_000, startedIn: 1, ended: 9_000, attempt: 2 })).toEqual({
      line: "Attempt 2 of the check ended 133m20s after the first step of attempt 1, a time that counts the wait between attempts.",
      warns: false,
    });
  });

  it("times a later attempt that ran static again from its own first step, and warns past the aim", () => {
    expect(took({ started: 1_000, startedIn: 2, ended: 1_361, attempt: 2 })).toEqual({
      line: "Attempt 2 of the check took 6m1s from its first step.",
      warns: true,
    });
    expect(took({ started: 1_000, startedIn: 2, ended: 1_360, attempt: 2 }).warns).toBe(false);
  });
});
