#!/usr/bin/env node
import { execFileSync } from "node:child_process";

// The publish workflow runs this before it builds: npm's trusted publishing
// needs npm 11.5.1 or later, and npm documents Node 22.14 or later for it.
// A job that falls below either would fail at the publish, after the checks,
// or try to publish another way; this stops it first.

/** The lowest versions trusted publishing supports, as [major, minor, patch]. */
export const RELEASE_TOOLCHAIN = { node: [22, 14, 0], npm: [11, 5, 1] } as const;

type Triple = readonly [number, number, number];

/** What is wrong with the given Node and npm versions for a release, if anything. */
export function releaseToolchainProblems(versions: { readonly node: string; readonly npm: string }): readonly string[] {
  const problems: string[] = [];
  for (const tool of ["node", "npm"] as const) {
    const given = parseVersion(versions[tool]);
    const lowest = RELEASE_TOOLCHAIN[tool];
    if (given === undefined) problems.push(`${tool} ${versions[tool]} is not a version this check reads`);
    else if (compare(given, lowest) < 0) {
      problems.push(`${tool} ${versions[tool]} is below ${lowest.join(".")}, the lowest trusted publishing supports`);
    }
  }
  return problems;
}

function parseVersion(text: string): Triple | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(text.trim());
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compare(left: Triple, right: Triple): number {
  for (let index = 0; index < 3; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

if (process.argv[1] === import.meta.filename) {
  const npm = execFileSync("npm", ["--version"], { encoding: "utf8" });
  const problems = releaseToolchainProblems({ node: process.version, npm });
  for (const problem of problems) process.stderr.write(`${problem}\n`);
  if (problems.length === 0) process.stdout.write(`node ${process.version} and npm ${npm.trim()} can publish.\n`);
  process.exitCode = problems.length === 0 ? 0 : 1;
}
