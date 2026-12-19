import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";

// The publish workflow is read as GitHub reads it, and as text: it publishes
// from a tag through npm's trusted publishing (an OIDC token, no npm token)
// with provenance, and names no secret anywhere. The npm side names the
// workflow's file and environment, so both are pinned here too.

const ROOT = join(import.meta.dirname, "..", "..", "..", "..");
const TEXT = readFileSync(join(ROOT, ".github", "workflows", "publish.yml"), "utf8");
const WORKFLOW: unknown = parse(TEXT);

function at(value: unknown, ...path: readonly (string | number)[]): unknown {
  let current = value;
  for (const key of path)
    current = typeof current === "object" && current !== null ? Reflect.get(current, key) : undefined;
  return current;
}

const steps = (): readonly unknown[] => {
  const listed = at(WORKFLOW, "jobs", "publish", "steps");
  return Array.isArray(listed) ? listed : [];
};
const runs = (): readonly string[] =>
  steps().flatMap((step) => {
    const run = at(step, "run");
    return typeof run === "string" ? [run] : [];
  });

it("runs only on a tag cli-v<version>", () => {
  expect(at(WORKFLOW, "on")).toEqual({ push: { tags: ["cli-v*"] } });
});

it("has one job, publish, in the environment npm, the only one given an OIDC token", () => {
  expect(Object.keys(Object(at(WORKFLOW, "jobs")))).toEqual(["publish"]);
  expect(at(WORKFLOW, "jobs", "publish", "environment")).toBe("npm");
  expect(at(WORKFLOW, "permissions")).toEqual({ contents: "read" });
  expect(at(WORKFLOW, "jobs", "publish", "permissions")).toEqual({ contents: "read", "id-token": "write" });
});

it("names no secret and no token: npm's trusted publishing needs none", () => {
  expect(TEXT).not.toMatch(/secrets\./);
  expect(TEXT).not.toMatch(/NODE_AUTH_TOKEN|NPM_TOKEN|_authToken|registry-url/);
  // The search above finds what it looks for, so a token added would fail it.
  expect(`env:\n  NODE_AUTH_TOKEN: $\{{ secrets.NPM_TOKEN }}`).toMatch(/secrets\./);
});

const PUBLISH = "npm publish --provenance --access public";

it("publishes with provenance, from the folder the build wrote, after the check command", () => {
  const all = runs();
  const publish = all.findIndex((run) => run.includes(PUBLISH));
  expect(publish).toBeGreaterThan(-1);
  expect(at(steps()[steps().findIndex((step) => at(step, "run") === all[publish])], "working-directory")).toBe(
    `$\{{ runner.temp }}/cli`,
  );
  const build = all.findIndex((run) => run.includes("tools/build/build.ts"));
  expect(all[build]).toBe(`node packages/cli/tools/build/build.ts --version "$\{TAG#cli-v}" --out "$RUNNER_TEMP/cli"`);
  expect(all.indexOf("pnpm check")).toBeGreaterThan(-1);
  expect(all.indexOf("pnpm check")).toBeLessThan(build);
  expect(build).toBeLessThan(publish);
});

/** What the publish step's script passes to npm for a tag, run with an npm that only prints its arguments. */
function publishedAs(tag: string): string {
  const script = runs().find((run) => run.includes(PUBLISH)) ?? "";
  const bin = mkdtempSync(join(tmpdir(), "publish-step-"));
  writeFileSync(join(bin, "npm"), '#!/bin/sh\necho "npm $*"\n');
  chmodSync(join(bin, "npm"), 0o755);
  return execFileSync("sh", ["-ec", script], { env: { PATH: `${bin}:/usr/bin:/bin`, TAG: tag }, encoding: "utf8" });
}

it("publishes a release as latest and a prerelease as next, so an unpinned npx never installs a prerelease", () => {
  expect(publishedAs("cli-v1.2.3")).toBe(`${PUBLISH} --tag latest\n`);
  expect(publishedAs("cli-v1.2.3-rc.1")).toBe(`${PUBLISH} --tag next\n`);
});

it("publishes only a commit main holds", () => {
  const index = runs().findIndex((run) => run.includes("merge-base --is-ancestor"));
  expect(index).toBe(0);
  expect(at(steps()[0], "with", "fetch-depth")).toBe(0);
  const script = runs()[index] ?? "";

  // A repository with a commit on main and one on a branch main does not hold, both pushed to its origin.
  const folder = mkdtempSync(join(tmpdir(), "main-check-"));
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: folder,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  const work = join(folder, "work");
  const git = (...args: readonly string[]): string =>
    execFileSync("git", args, { cwd: work, env, encoding: "utf8" }).trim();
  execFileSync("git", ["init", "--quiet", "--bare", join(folder, "origin.git")], { env });
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", work], { env });
  git("remote", "add", "origin", join(folder, "origin.git"));
  git("commit", "--quiet", "--allow-empty", "-m", "on main");
  const onMain = git("rev-parse", "HEAD");
  git("push", "--quiet", "origin", "main");
  git("checkout", "--quiet", "-b", "unreviewed");
  git("commit", "--quiet", "--allow-empty", "-m", "not on main");
  const offMain = git("rev-parse", "HEAD");
  git("push", "--quiet", "origin", "unreviewed");

  const check = (sha: string): number | null =>
    spawnSync("sh", ["-ec", script], { cwd: work, env: { ...env, GITHUB_SHA: sha }, stdio: "ignore" }).status;
  expect(check(onMain)).toBe(0);
  expect(check(offMain)).not.toBe(0);
});

it("pins npm to a version trusted publishing supports, and checks the toolchain before anything else is installed", () => {
  const all = runs();
  const installed = /^npm install --global npm@(\d+)\.(\d+)\.(\d+)$/.exec(all[1] ?? "");
  expect(installed).not.toBeNull();
  const [major, minor, patch] = (installed ?? []).slice(1).map(Number);
  expect([major, minor, patch]).toEqual([11, 21, 3]);
  expect(all[2]).toBe("node packages/cli/tools/build/release-toolchain.ts");
  // The job's Node comes from .nvmrc, whose line is past 22.14 for every 22 release it can pick.
  expect(
    at(
      steps().find((step) => at(step, "with", "node-version-file") !== undefined),
      "with",
      "node-version-file",
    ),
  ).toBe(".nvmrc");
  expect(Number(readFileSync(join(ROOT, ".nvmrc"), "utf8").trim().split(".")[0])).toBeGreaterThanOrEqual(22);
});

it("gives the tag to the shell as an environment variable, never as text in the script", () => {
  for (const run of runs()) expect(run).not.toContain(`$\{{`);
});

it("names the repository in the package's manifest exactly, as provenance requires", () => {
  const manifest: unknown = JSON.parse(readFileSync(join(ROOT, "packages", "cli", "package.json"), "utf8"));
  expect(at(manifest, "repository")).toEqual({
    type: "git",
    url: "git+https://github.com/politburo/politburo.git",
    directory: "packages/cli",
  });
});
