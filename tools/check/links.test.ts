import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { anchorsOf, checkLinks } from "./links.ts";

let root: string | undefined;
afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function given(files: Readonly<Record<string, string>>): string {
  const made = mkdtempSync(join(tmpdir(), "politburo-links-"));
  root = made;
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(made, path)), { recursive: true });
    writeFileSync(join(made, path), content);
  }
  return made;
}

describe("the anchors of a file's headings", () => {
  it("are GitHub's slugs, with a number added to a repeated one", () => {
    const anchors = anchorsOf(
      "# Working in this repository\n## Events and storage\n### Decisions\n### Decisions\n## `pnpm check`, read whole\n## What the alarm costs (24 Dec 2026, #297)\n",
    );
    expect([...anchors]).toEqual([
      "working-in-this-repository",
      "events-and-storage",
      "decisions",
      "decisions-1",
      "pnpm-check-read-whole",
      "what-the-alarm-costs-24-dec-2026-297",
    ]);
  });

  it("pass over a heading inside a fenced block, and take an id written in HTML", () => {
    expect([...anchorsOf('```\n# not a heading\n```\n<a id="kept-here"></a>\n# Real\n')]).toEqual([
      "kept-here",
      "real",
    ]);
  });
});

describe("links", () => {
  it("that reach a file and a heading it has pass", () => {
    const at = given({
      "README.md": "See [the decisions](docs/decisions.md#decisions) and [the plan](docs/plan.md).\n",
      "docs/decisions.md": "# Decisions\n",
      "docs/plan.md": "[back](../README.md) [here](#plan) [site](https://example.com/x#y)\n# Plan\n",
    });
    expect(checkLinks(at, ["README.md", "docs/plan.md"])).toEqual([]);
  });

  it("to a heading a file does not have, or a file that is not there, are named", () => {
    const at = given({
      "README.md": "[a](docs/design.md#decisions)\n\n[b](docs/gone.md)\n\n[c](#nowhere)\n",
      "docs/design.md": "# Design\n",
    });
    expect(checkLinks(at, ["README.md"])).toEqual([
      {
        file: "README.md",
        line: 1,
        target: "docs/design.md#decisions",
        problem: "no heading #decisions in docs/design.md",
      },
      { file: "README.md", line: 3, target: "docs/gone.md", problem: "no file docs/gone.md" },
      { file: "README.md", line: 5, target: "#nowhere", problem: "no heading #nowhere in README.md" },
    ]);
  });

  it("with a malformed escape in the path or the heading are named, not thrown on", () => {
    const at = given({ "README.md": "[a](docs/100%.md)\n\n[b](README.md#100%)\n" });
    expect(checkLinks(at, ["README.md"])).toEqual([
      { file: "README.md", line: 1, target: "docs/100%.md", problem: "a malformed escape in docs/100%.md" },
      { file: "README.md", line: 3, target: "README.md#100%", problem: "a malformed escape in #100%" },
    ]);
  });

  it("to this repository's own files on GitHub are read as relative ones", () => {
    const at = given({
      "packages/cli/README.md":
        "[d](https://github.com/politburo/politburo/blob/main/docs/design.md#decisions)\n[e](https://github.com/politburo/politburo/blob/main/docs/decisions.md#decisions)\n",
      "docs/design.md": "# Design\n",
      "docs/decisions.md": "# Decisions\n",
    });
    expect(checkLinks(at, ["packages/cli/README.md"])).toEqual([
      {
        file: "packages/cli/README.md",
        line: 1,
        target: "https://github.com/politburo/politburo/blob/main/docs/design.md#decisions",
        problem: "no heading #decisions in docs/design.md",
      },
    ]);
  });

  it("in inline code or a fenced block are not links", () => {
    const at = given({ "README.md": "`[a](gone.md)`\n```\n[b](gone.md)\n```\n" });
    expect(checkLinks(at, ["README.md"])).toEqual([]);
  });
});

describe("the repository's own Markdown", () => {
  it("has no link to a file or a heading that is not there", () => {
    const repository = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
    const files = execFileSync("git", ["ls-files", "-z", "*.md"], { cwd: repository, encoding: "utf8" })
      .split("\0")
      .filter((file) => file !== "" && !file.includes("node_modules/"));
    expect(files).toContain("docs/design.md");
    expect(checkLinks(repository, files)).toEqual([]);
  });
});
