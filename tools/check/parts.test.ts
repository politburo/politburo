import { describe, expect, it } from "vitest";
import { coverageProblems, listedFiles, ranFiles } from "./parts.ts";

const root = "/home/runner/work/politburo/politburo";
const list = (...files: readonly string[]): string =>
  JSON.stringify(files.map((file) => ({ file: `${root}/${file}`, projectName: "core" })));
const report = (...files: readonly string[]): string =>
  JSON.stringify({ success: true, testResults: files.map((file) => ({ name: `${root}/${file}`, status: "passed" })) });

describe("the parts' coverage of the test files", () => {
  it("passes when each listed file ran in exactly one part", () => {
    expect(
      coverageProblems({
        listed: listedFiles(list("a.test.ts", "b.test.ts", "c.test.ts"), root),
        parts: [ranFiles(report("a.test.ts", "c.test.ts"), root), ranFiles(report("b.test.ts"), root)],
      }),
    ).toEqual([]);
  });

  it("fails for a listed file no part ran, such as a part that never reported", () => {
    expect(
      coverageProblems({
        listed: listedFiles(list("a.test.ts", "b.test.ts"), root),
        parts: [ranFiles(report("a.test.ts"), root)],
      }),
    ).toEqual(["b.test.ts: listed, and no part ran it"]);
  });

  it("fails for a file two parts both ran", () => {
    expect(
      coverageProblems({
        listed: listedFiles(list("a.test.ts"), root),
        parts: [ranFiles(report("a.test.ts"), root), ranFiles(report("a.test.ts"), root)],
      }),
    ).toEqual(["a.test.ts: ran in 2 parts"]);
  });

  it("fails for a file a part ran that the list does not name", () => {
    expect(
      coverageProblems({
        listed: listedFiles(list("a.test.ts"), root),
        parts: [ranFiles(report("a.test.ts", "z.test.ts"), root)],
      }),
    ).toEqual(["z.test.ts: a part ran it, and the list does not name it"]);
  });

  it("refuses a report with no results, as from a part that stopped before Vitest wrote it", () => {
    expect(() => ranFiles(JSON.stringify({ success: false }), root)).toThrow("holds no testResults");
  });
});
