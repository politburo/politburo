import { describe, expect, it } from "vitest";
import { compareReleaseVersions } from "./release-order.ts";

// SemVer's own example of precedence, in order, with a gap in each number.
const ORDERED = [
  "0.9.9",
  "1.0.0-alpha",
  "1.0.0-alpha.1",
  "1.0.0-alpha.beta",
  "1.0.0-beta",
  "1.0.0-beta.2",
  "1.0.0-beta.11",
  "1.0.0-rc.1",
  "1.0.0",
  "1.0.1",
  "1.2.0",
  "1.10.0",
  "2.0.0",
] as const;

describe("the order of release versions", () => {
  it("puts every pair of SemVer's example in its order, and each equal to itself", () => {
    for (const [i, a] of ORDERED.entries()) {
      for (const [j, b] of ORDERED.entries()) {
        expect(Math.sign(compareReleaseVersions(a, b)), `${a} against ${b}`).toBe(Math.sign(i - j));
      }
    }
  });

  it("compares numbers by value past the safe integers' digits, not as text", () => {
    expect(compareReleaseVersions("9.0.0", "10.0.0")).toBeLessThan(0);
    expect(compareReleaseVersions("1.0.0-9", "1.0.0-10")).toBeLessThan(0);
    expect(compareReleaseVersions("1.0.0-99999999999999999999", "1.0.0-100000000000000000000")).toBeLessThan(0);
  });

  it("refuses what is not a release version", () => {
    expect(() => compareReleaseVersions("v1.0.0", "1.0.0")).toThrow("not a release version");
    expect(() => compareReleaseVersions("1.0.0", "1.0")).toThrow("not a release version");
  });
});
