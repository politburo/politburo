import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { misnamedDecisionEntries, tableRowsOf } from "./decisions.ts";

/**
 * The rows of `docs/decisions.md`, its header included, when each decision became a file of its own (#505). The
 * table is the record up to 28 Dec 2026 and takes no new row, so the count only stays.
 */
const TABLE_ROWS = 827;

const repository = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("the rows of a table", () => {
  it("are every line that begins with a bar, headers too, but the dashes under a header", () => {
    const markdown =
      "# D\n\nText | with a bar.\n\n| Q | D | Date |\n| --- | :--- | ---: |\n| a | b | c |\n| d | e | f |\n\n| g |\n";
    expect(tableRowsOf(markdown)).toEqual(["| Q | D | Date |", "| a | b | c |", "| d | e | f |", "| g |"]);
  });

  it("are none in a file with no table", () => {
    expect(tableRowsOf("# D\n\nText | with a bar.\n").length).toBe(0);
  });
});

describe("the entries of the decisions folder", () => {
  it("are named by an issue, or are the folder's page", () => {
    expect(
      misnamedDecisionEntries([
        { name: "README.md", kind: "file" },
        { name: "505-one-file-per-decision.md", kind: "file" },
        { name: "487-standing-invite-events-2.md", kind: "file" },
      ]),
    ).toEqual([]);
  });

  it("are named when no issue names them", () => {
    expect(
      misnamedDecisionEntries([
        { name: "one-file-per-decision.md", kind: "file" },
        { name: "505.md", kind: "file" },
        { name: "0505-leading-zero.md", kind: "file" },
        { name: "505-Capitals.md", kind: "file" },
        { name: "505-two--hyphens.md", kind: "file" },
        { name: "505-not-markdown.txt", kind: "file" },
        { name: "505-a-folder.md", kind: "folder" },
        { name: "notes", kind: "folder" },
      ]),
    ).toEqual([
      "one-file-per-decision.md",
      "505.md",
      "0505-leading-zero.md",
      "505-Capitals.md",
      "505-two--hyphens.md",
      "505-not-markdown.txt",
      "505-a-folder.md",
      "notes",
    ]);
  });
});

describe("the repository's decisions", () => {
  it("add no row to the old table", () => {
    const rows = tableRowsOf(readFileSync(join(repository, "docs/decisions.md"), "utf8"));
    expect(rows.length, "a new decision is a file in docs/decisions/, not a row in docs/decisions.md").toBe(TABLE_ROWS);
  });

  it("are each a file named by its issue", () => {
    const entries = readdirSync(join(repository, "docs/decisions"), { withFileTypes: true }).map((entry) => ({
      name: entry.name,
      kind: entry.isDirectory() ? ("folder" as const) : ("file" as const),
    }));
    expect(entries.map((entry) => entry.name)).toContain("505-one-file-per-decision.md");
    expect(
      misnamedDecisionEntries(entries),
      "a decision file is named <issue>-<words>.md, as docs/decisions/README.md says",
    ).toEqual([]);
  });
});
