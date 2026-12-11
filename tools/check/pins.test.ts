import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkActionPins, checkDependencyPins, checkReleaseAge } from "./pins.ts";

let root: string;
afterEach(() => rmSync(root, { recursive: true, force: true }));

function given(files: Readonly<Record<string, string>>): string {
  root = mkdtempSync(join(tmpdir(), "politburo-pins-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

const manifest = (dependencies: Readonly<Record<string, string>>): string => JSON.stringify({ dependencies });

describe("dependency pins", () => {
  it("accepts exact versions, prereleases and workspace links outside the core", () => {
    given({ "packages/cli/package.json": manifest({ a: "1.2.3", b: "7.1.1-rc", "@politburo/core": "workspace:*" }) });
    expect(checkDependencyPins(root, ["packages/cli/package.json"])).toEqual([]);
  });

  it.each(["^1.2.3", "~1.2.3", "1.2", "latest", "*", ">=1.0.0"])("refuses %s", (spec) => {
    given({ "package.json": manifest({ a: spec }) });
    expect(checkDependencyPins(root, ["package.json"])).toEqual([
      { file: "package.json", problem: `dependencies.a is "${spec}": not pinned to an exact version` },
    ]);
  });

  it.each(["workspace:*", "workspace:@politburo/host-cloudflare@*", "link:../host-cloudflare", "file:../cli"])(
    "refuses %s in the core, under any name",
    (spec) => {
      given({ "packages/core/package.json": manifest({ alias: spec }) });
      expect(checkDependencyPins(root, ["packages/core/package.json"])).toEqual([
        {
          file: "packages/core/package.json",
          problem: `dependencies.alias is "${spec}": the core may not depend on another package in this workspace, under any name`,
        },
      ]);
    },
  );

  it("reports a manifest that is not valid JSON, so the other checks still run", () => {
    given({ "package.json": "{ not json" });
    expect(checkDependencyPins(root, ["package.json"])).toEqual([
      { file: "package.json", problem: expect.stringContaining("is not valid JSON") },
    ]);
  });
});

describe("minimum release age", () => {
  it("accepts the bound, 4320 minutes", () => {
    given({ "pnpm-workspace.yaml": "minimumReleaseAge: 4320\n" });
    expect(checkReleaseAge(root)).toEqual([]);
  });

  it("reads the value past a trailing comment", () => {
    given({ "pnpm-workspace.yaml": "minimumReleaseAge: 4320 # three days\n" });
    expect(checkReleaseAge(root)).toEqual([]);
  });

  it("refuses one minute under the bound", () => {
    given({ "pnpm-workspace.yaml": "minimumReleaseAge: 4319\n" });
    expect(checkReleaseAge(root)).toEqual([
      { file: "pnpm-workspace.yaml", problem: "minimumReleaseAge is 4319 minutes, below 4320" },
    ]);
  });

  it("refuses a workspace that does not set it", () => {
    given({ "pnpm-workspace.yaml": "packages:\n  - packages/*\n" });
    expect(checkReleaseAge(root)).toEqual([{ file: "pnpm-workspace.yaml", problem: "minimumReleaseAge is not set" }]);
  });
});

describe("CI action pins", () => {
  const sha = "3d3c42e5aac5ba805825da76410c181273ba90b1";

  it("accepts actions pinned by a full commit hash, and local actions", () => {
    given({
      ".github/workflows/ci.yml": `steps:\n  - uses: actions/checkout@${sha}\n  - uses: ./.github/actions/local\n`,
    });
    expect(checkActionPins(root)).toEqual([]);
  });

  it.each(["actions/checkout@v7", "actions/checkout@main", `actions/checkout@${sha.slice(0, 7)}`, "actions/checkout"])(
    "refuses %s",
    (uses) => {
      given({ ".github/workflows/ci.yml": `steps:\n  - uses: "${uses}"\n` });
      expect(checkActionPins(root)).toEqual([
        { file: ".github/workflows/ci.yml", problem: `line 2: ${uses} is not pinned by a full commit hash` },
      ]);
    },
  );

  it.each(["  # - uses: actions/checkout@v4", "  - uses: ./.github/actions/local # was uses: actions/checkout@v4"])(
    "ignores an action reference inside a comment: %s",
    (line) => {
      given({ ".github/workflows/ci.yml": `steps:\n${line}\n` });
      expect(checkActionPins(root)).toEqual([]);
    },
  );

  it.each([
    ['  - "uses": actions/checkout@main', "a quoted key"],
    ["  - 'uses': 'actions/checkout@main'", "a single-quoted key"],
    ["  - { name: get, uses: actions/checkout@main }", "a flow mapping"],
    ["  - name: get\n    uses: actions/checkout@main # latest", "a key under a step, with a comment"],
  ])("refuses an unpinned action written as %s (%s)", (step) => {
    given({ ".github/workflows/ci.yml": `steps:\n${step}\n` });
    expect(checkActionPins(root)).toEqual([
      { file: ".github/workflows/ci.yml", problem: expect.stringContaining("actions/checkout@main is not pinned") },
    ]);
  });
});
