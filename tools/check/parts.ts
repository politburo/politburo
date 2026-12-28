#!/usr/bin/env node
// CI runs the tests in parts side by side, each a Vitest shard (#530). This
// compares the test files Vitest lists for the whole run with the files the
// parts' JSON reports say they ran, so a file no part ran fails the check, as
// does one a part ran that the list lacks or one two parts both ran.
import { readFileSync } from "node:fs";
import { relative } from "node:path";

/** What one file appears as: its path from the checkout's root. */
type Paths = readonly string[];

/** The test files `vitest list --filesOnly --json` names, from the root. */
export function listedFiles(listJson: string, root: string): Paths {
  const listed: unknown = JSON.parse(listJson);
  if (!Array.isArray(listed)) throw new Error("The list of test files is not an array");
  return listed.map((entry: unknown) => {
    if (typeof entry !== "object" || entry === null || !("file" in entry) || typeof entry.file !== "string") {
      throw new Error(`An entry of the list of test files names no file: ${JSON.stringify(entry)}`);
    }
    return relative(root, entry.file);
  });
}

/** The test files one part's JSON report says it ran, from the root its run was in. */
export function ranFiles(reportJson: string, root: string): Paths {
  const report: unknown = JSON.parse(reportJson);
  if (
    typeof report !== "object" ||
    report === null ||
    !("testResults" in report) ||
    !Array.isArray(report.testResults)
  ) {
    throw new Error("A part's report holds no testResults");
  }
  return report.testResults.map((result: unknown) => {
    if (typeof result !== "object" || result === null || !("name" in result) || typeof result.name !== "string") {
      throw new Error(`A result in a part's report names no file: ${JSON.stringify(result)}`);
    }
    return relative(root, result.name);
  });
}

/** What is wrong with how the parts cover the list, one line each; none when each listed file ran in exactly one part. */
export function coverageProblems(asked: {
  readonly listed: Paths;
  readonly parts: readonly Paths[];
}): readonly string[] {
  const listed = new Set(asked.listed);
  const runs = new Map<string, number>();
  for (const part of asked.parts) for (const file of new Set(part)) runs.set(file, (runs.get(file) ?? 0) + 1);
  const problems: string[] = [];
  for (const file of [...listed].sort()) {
    const count = runs.get(file) ?? 0;
    if (count === 0) problems.push(`${file}: listed, and no part ran it`);
    if (count > 1) problems.push(`${file}: ran in ${count} parts`);
  }
  for (const file of [...runs.keys()].sort()) {
    if (!listed.has(file)) problems.push(`${file}: a part ran it, and the list does not name it`);
  }
  return problems;
}

// node tools/check/parts.ts <root> <list.json> <report.json>...
if (process.argv[1] === import.meta.filename) {
  const [root, list, ...reports] = process.argv.slice(2);
  if (root === undefined || list === undefined || reports.length === 0) {
    process.stderr.write("usage: node tools/check/parts.ts <root> <list.json> <report.json>...\n");
    process.exit(2);
  }
  const problems = coverageProblems({
    listed: listedFiles(readFileSync(list, "utf8"), root),
    parts: reports.map((report) => ranFiles(readFileSync(report, "utf8"), root)),
  });
  for (const problem of problems) process.stdout.write(`${problem}\n`);
  process.stdout.write(
    problems.length === 0
      ? `ok: ${reports.length} parts ran every listed test file once\n`
      : "The parts do not run every test file once.\n",
  );
  process.exitCode = problems.length === 0 ? 0 : 1;
}
