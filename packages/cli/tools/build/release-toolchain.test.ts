import { expect, it } from "vitest";
import { releaseToolchainProblems } from "./release-toolchain.ts";

// The lowest versions are bounds: each is tested at the bound and one below it.

it("accepts Node 22.14.0 and npm 11.5.1, the lowest that trusted publishing supports", () => {
  expect(releaseToolchainProblems({ node: "v22.14.0", npm: "11.5.1\n" })).toEqual([]);
  expect(releaseToolchainProblems({ node: "v24.0.0", npm: "12.0.0" })).toEqual([]);
});

it.each([
  ["v22.13.9", "11.5.1", "node v22.13.9 is below 22.14.0, the lowest trusted publishing supports"],
  ["v21.99.99", "11.5.1", "node v21.99.99 is below 22.14.0, the lowest trusted publishing supports"],
  ["v22.14.0", "11.5.0", "npm 11.5.0 is below 11.5.1, the lowest trusted publishing supports"],
  ["v22.14.0", "10.99.99", "npm 10.99.99 is below 11.5.1, the lowest trusted publishing supports"],
  ["v22.14.0", "11.6.0-pre", "npm 11.6.0-pre is not a version this check reads"],
])("refuses Node %s with npm %s", (node, npm, problem) => {
  expect(releaseToolchainProblems({ node, npm })).toEqual([problem]);
});
