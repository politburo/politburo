#!/usr/bin/env node
// The one command that checks everything: pins, types, lint, tests and enola.
// Every step runs even when an earlier one fails, and each prints its whole
// output, so one run shows every problem. Exits non-zero if any step failed.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pinnedEnola } from "./enola.ts";
import { PART_USAGE, partAsked, runsStatic, runsTests } from "./part.ts";
import { checkActionPins, checkDependencyPins, checkReleaseAge, checkShrinkwrap, type PinProblem } from "./pins.ts";

const root = join(import.meta.dirname, "..", "..");

const asked = partAsked(process.argv.slice(2));
if (asked === undefined) {
  process.stderr.write(`${PART_USAGE}\n`);
  process.exit(2);
}
const staticAsked = runsStatic(asked.part);
const testsAsked = runsTests(asked.part);
type Outcome = { readonly step: string; readonly passed: boolean };
const outcomes: Outcome[] = [];

function heading(step: string): void {
  process.stdout.write(`\n=== ${step}\n`);
}

function run(step: string, command: string, args: readonly string[]): void {
  heading(step);
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit" });
  outcomes.push({ step, passed: result.status === 0 });
}

// A step that throws is recorded as failed, with its error printed in full,
// and the run goes on: one run must show every problem and end in the summary.
function guarded<T>(step: string, work: () => T): T | undefined {
  try {
    return work();
  } catch (error) {
    heading(step);
    process.stdout.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    outcomes.push({ step, passed: false });
    return undefined;
  }
}

function report(step: string, problems: readonly PinProblem[]): void {
  heading(step);
  for (const { file, problem } of problems) process.stdout.write(`${file}: ${problem}\n`);
  if (problems.length === 0) process.stdout.write("ok\n");
  outcomes.push({ step, passed: problems.length === 0 });
}

function manifests(): readonly string[] {
  const nested = ["packages", "tools", "trials"].flatMap((folder) =>
    readdirSync(join(root, folder), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `${folder}/${entry.name}/package.json`)
      // pnpm treats only folders with a manifest as packages, and so does this.
      .filter((manifest) => existsSync(join(root, manifest))),
  );
  return ["package.json", ...nested];
}

if (staticAsked) {
  guarded("dependency pins", () => report("dependency pins", checkDependencyPins(root, manifests())));
  guarded("minimum release age", () => report("minimum release age", checkReleaseAge(root)));
  guarded("CI action pins", () => report("CI action pins", checkActionPins(root)));
  guarded("CLI shrinkwrap", () => report("CLI shrinkwrap", checkShrinkwrap(root)));

  guarded("enola pin", () => {
    const enola = pinnedEnola(root);
    heading("enola pin");
    process.stdout.write("problem" in enola ? `${enola.problem}\n` : `ok: ${enola.path}\n`);
    outcomes.push({ step: "enola pin", passed: "path" in enola });
  });

  run("types", "pnpm", ["typecheck"]);
  run("lint", "pnpm", ["lint"]);
}
if (testsAsked) run("tests", "pnpm", ["test", ...asked.vitest]);

// The binary is verified and extracted again here, right before it runs, so
// nothing the steps above ran (scripts and tests from the checkout) can swap
// the file between its check and its use.
// Compared with HEAD, so the verdict covers the whole graph however the branch
// relates to main. Every rule is strict, so a breach already committed fails too.
const enola = staticAsked ? guarded("enola", () => pinnedEnola(root)) : undefined;
if (enola !== undefined) {
  if ("path" in enola) {
    run("enola", enola.path, ["check", "--base=HEAD", "--fail-on=constraints,cycles", "."]);
  } else {
    heading("enola");
    process.stdout.write(`${enola.problem}\n`);
    outcomes.push({ step: "enola", passed: false });
  }
}

heading("summary");
for (const { step, passed } of outcomes) process.stdout.write(`${passed ? "pass" : "FAIL"}  ${step}\n`);
const failed = outcomes.filter((outcome) => !outcome.passed).length;
process.stdout.write(failed === 0 ? "\nAll checks passed.\n" : `\n${failed} check(s) failed.\n`);
process.exitCode = failed === 0 ? 0 : 1;
