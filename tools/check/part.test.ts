import { describe, expect, it } from "vitest";
import { partAsked, runsStatic, runsTests } from "./part.ts";

describe("the part check.ts is asked to run", () => {
  it("is the whole check with no argument, which runs every step", () => {
    expect(partAsked([])).toEqual({ part: "all", vitest: [] });
    expect([runsStatic("all"), runsTests("all")]).toEqual([true, true]);
  });

  it("is every step but the tests for --part static", () => {
    expect(partAsked(["--part", "static"])).toEqual({ part: "static", vitest: [] });
    expect([runsStatic("static"), runsTests("static")]).toEqual([true, false]);
  });

  it("is the tests alone for --part tests, with what follows -- passed to Vitest", () => {
    expect(partAsked(["--part", "tests", "--", "--shard=2/6", "--reporter=json"])).toEqual({
      part: "tests",
      vitest: ["--shard=2/6", "--reporter=json"],
    });
    expect([runsStatic("tests"), runsTests("tests")]).toEqual([false, true]);
  });

  it("refuses a part it does not know, and --part all, which no argument asks for", () => {
    expect(partAsked(["--part", "lint"])).toBeUndefined();
    expect(partAsked(["--part", "all"])).toBeUndefined();
    expect(partAsked(["--part"])).toBeUndefined();
    expect(partAsked(["--shard=2/6"])).toBeUndefined();
  });

  it("refuses Vitest arguments for any part but the tests, and more than one part", () => {
    expect(partAsked(["--", "--shard=2/6"])).toBeUndefined();
    expect(partAsked(["--part", "static", "--", "--shard=2/6"])).toBeUndefined();
    expect(partAsked(["--part", "tests", "--part", "static"])).toBeUndefined();
  });
});
