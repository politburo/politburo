/**
 * The rows of every table in a Markdown file, its headers included: each line that begins
 * with a bar after at most three spaces, as GitHub reads a row, but the lines of dashes under
 * a header. A row written above a table's header, or in a table of its own, counts as much as
 * one at the top of the table.
 */
export function tableRowsOf(markdown: string): readonly string[] {
  return markdown.split("\n").filter((line) => TABLE_ROW.test(line) && !TABLE_SEPARATOR.test(line));
}

// Four spaces make a line code, not a row.
const TABLE_ROW = /^ {0,3}\|/;
const TABLE_SEPARATOR = /^ {0,3}\|(?:\s*:?-{3,}:?\s*\|)+\s*$/;

// An issue's number, then a hyphen and a short name of lowercase words and digits:
// `505-one-file-per-decision.md`. One issue that takes several decisions gives each a
// name of its own after the same number.
const DECISION_FILE = /^[1-9][0-9]*(?:-[a-z0-9]+)+\.md$/;

/** The folder's own page, which says how to read and add decisions and lists none. */
const DECISIONS_PAGE = "README.md";

/**
 * The entries of the decisions folder that are neither its page nor a file named by an issue.
 * A file that is not Markdown is passed over, since an operating system or an editor leaves
 * such files beside the ones it shows, a `.DS_Store` or a swap file, which are no decision.
 */
export function misnamedDecisionEntries(
  entries: readonly { readonly name: string; readonly kind: "file" | "folder" }[],
): readonly string[] {
  return entries
    .filter((entry) => entry.kind === "folder" || entry.name.endsWith(".md"))
    .filter((entry) => !(entry.kind === "file" && (entry.name === DECISIONS_PAGE || DECISION_FILE.test(entry.name))))
    .map((entry) => entry.name);
}
