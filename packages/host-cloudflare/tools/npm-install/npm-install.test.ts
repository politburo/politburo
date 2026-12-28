import { describe, expect, test } from "vitest";
import { deprecatedPrinted, versionsPrinted } from "./npm-install.ts";

describe("the versions npm printed", () => {
  test("reads a list, pre-releases kept as npm printed them", () => {
    expect(versionsPrinted('[\n  "0.1.0",\n  "0.2.0-rc.1",\n  "0.2.0"\n]\n')).toEqual(["0.1.0", "0.2.0-rc.1", "0.2.0"]);
  });

  test("reads one version, which npm prints as a string", () => {
    expect(versionsPrinted('"0.1.0"\n')).toEqual(["0.1.0"]);
  });

  test("reads an empty list as no version", () => {
    expect(versionsPrinted("[]\n")).toEqual([]);
  });

  test.each([
    ["an object", '{"error":{"code":"E404"}}'],
    ["a list holding other than strings", '["0.1.0", 2]'],
    ["a number", "1"],
    ["text that is no JSON", "npm warn something\n"],
    ["nothing", ""],
  ])("refuses %s, naming what npm printed", (_, printed) => {
    expect(() => versionsPrinted(printed)).toThrow(`npm printed no list of versions: ${printed.trim()}`);
  });
});

describe("the deprecated versions npm printed", () => {
  test("reads the versions marked deprecated in a list", () => {
    const printed = JSON.stringify([
      { version: "0.1.0", deprecated: "broken, use 0.1.1" },
      { version: "0.1.1" },
      { version: "0.2.0", deprecated: "broken" },
    ]);
    expect(deprecatedPrinted(printed)).toEqual(["0.1.0", "0.2.0"]);
  });

  test("reads one deprecated version, which npm prints alone", () => {
    expect(deprecatedPrinted(JSON.stringify({ version: "0.1.0", deprecated: "broken" }))).toEqual(["0.1.0"]);
  });

  test("reads bare versions, as npm prints them when none is deprecated, as none", () => {
    expect(deprecatedPrinted('["0.1.0", "0.2.0"]')).toEqual([]);
    expect(deprecatedPrinted('"0.1.0"')).toEqual([]);
  });

  test("reads nothing printed, as for a range that holds no version, as none", () => {
    expect(deprecatedPrinted("")).toEqual([]);
  });

  test.each([
    ["an object with another key", '{"version":"0.1.0","name":"x"}'],
    ["a deprecation that is not text", '{"version":"0.1.0","deprecated":true}'],
    ["an object with no version", '{"deprecated":"broken"}'],
    ["a number in the list", '["0.1.0", 2]'],
    ["text that is no JSON", "npm warn something"],
  ])("refuses %s, naming what npm printed", (_, printed) => {
    expect(() => deprecatedPrinted(printed)).toThrow(`npm printed no versions with their deprecation: ${printed}`);
  });
});
