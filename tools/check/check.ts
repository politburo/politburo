#!/usr/bin/env node
// The one command that checks everything: pins, types, lint, tests and enola.
// Every step runs even when an earlier one fails, and each prints its whole
// output, so one run shows every problem. Exits non-zero if any step failed.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { pinnedEnola } from "./enola.ts";
import { checkActionPins, checkDependencyPins, checkReleaseAge, type PinProblem } from "./pins.ts";

const root = join(import.meta.dirname, "..", "..");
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

function report(step: string, problems: readonly PinProblem[]): void {
  heading(step);
  for (const { file, problem } of problems) process.stdout.write(`${file}: ${problem}\n`);
  if (problems.length === 0) process.stdout.write("ok\n");
  outcomes.push({ step, passed: problems.length === 0 });
}

function manifests(): readonly string[] {
  const nested = ["packages", "tools"].flatMap((folder) =>
    readdirSync(join(root, folder), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `${folder}/${entry.name}/package.json`),
  );
  return ["package.json", ...nested];
}

report("dependency pins", checkDependencyPins(root, manifests()));
report("minimum release age", checkReleaseAge(root));
report("CI action pins", checkActionPins(root));

heading("enola pin");
const enola = pinnedEnola(root);
if ("problem" in enola) {
  process.stdout.write(`${enola.problem}\n`);
  outcomes.push({ step: "enola pin", passed: false });
} else {
  process.stdout.write(`ok: ${enola.path}\n`);
  outcomes.push({ step: "enola pin", passed: true });
}

run("types", "pnpm", ["typecheck"]);
run("lint", "pnpm", ["lint"]);
run("tests", "pnpm", ["test"]);
// Compared with HEAD, so the verdict covers the whole graph however the branch
// relates to main. Every rule is strict, so a breach already committed fails too.
if ("path" in enola) {
  run("enola", enola.path, ["check", "--base=HEAD", "--fail-on=constraints,cycles", "."]);
} else {
  outcomes.push({ step: "enola", passed: false });
}

heading("summary");
for (const { step, passed } of outcomes) process.stdout.write(`${passed ? "pass" : "FAIL"}  ${step}\n`);
const failed = outcomes.filter((outcome) => !outcome.passed).length;
process.stdout.write(failed === 0 ? "\nAll checks passed.\n" : `\n${failed} check(s) failed.\n`);
process.exitCode = failed === 0 ? 0 : 1;
