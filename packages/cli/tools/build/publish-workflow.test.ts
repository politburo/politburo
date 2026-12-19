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

const JOBS = ["build", "publish", "run-published"] as const;
type Job = (typeof JOBS)[number];

const steps = (job: string): readonly unknown[] => {
  const listed = at(WORKFLOW, "jobs", job, "steps");
  return Array.isArray(listed) ? listed : [];
};
const runs = (job: Job): readonly string[] =>
  steps(job).flatMap((step) => {
    const run = at(step, "run");
    return typeof run === "string" ? [run] : [];
  });

/** A script's commands, one a line: continued lines joined and the shell's comments, which run nothing, left out. */
const commands = (run: string): readonly string[] =>
  run
    .replaceAll(/\\\n\s*/g, " ")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));

/**
 * Whether a step's script installs packages or runs one, whose code would
 * then run where the job's token can be read. npm installing itself with
 * `--ignore-scripts` runs no package's code.
 */
function installsDependencies(run: string): boolean {
  return commands(run).some(
    (line) =>
      /\bpnpm\b|\byarn\b|\bnpx\b|\bbunx?\b|\bcorepack\b/.test(line) ||
      /\bnpm\s+(?:exec|x|run|run-script|test|t|start|restart|stop|rebuild|it|cit|install-test)\b/.test(line) ||
      (/\bnpm\s+(?:install|i|ci|add)\b/.test(line) && !line.includes("--ignore-scripts")),
  );
}

/** The only npm commands a job holding the token may run: npm installing itself, and the publish of a tarball. */
const TOKEN_NPM = [
  /^npm install --global --ignore-scripts npm@\d+\.\d+\.\d+$/,
  /^npm publish "\.\/politburo-cli-\$\{TAG#cli-v\}\.tgz" .* --ignore-scripts$/,
] as const;
/** The only actions a job holding the token may use, none of which installs a package. */
const TOKEN_ACTIONS = ["actions/checkout@", "actions/setup-node@", "actions/download-artifact@"] as const;

/** What a job holding the token runs beyond what it may: commands and actions. */
function beyondTokenRules(stepsOfJob: readonly unknown[]): readonly string[] {
  return stepsOfJob.flatMap((step) => {
    const uses = at(step, "uses");
    if (typeof uses === "string") return TOKEN_ACTIONS.some((allowed) => uses.startsWith(allowed)) ? [] : [uses];
    const run = at(step, "run");
    if (typeof run !== "string") return [];
    return commands(run).filter(
      (line) =>
        installsDependencies(line) || (/\bnpm\b/.test(line) && !TOKEN_NPM.some((allowed) => allowed.test(line))),
    );
  });
}

const holdsToken = (job: string): boolean => at(WORKFLOW, "jobs", job, "permissions", "id-token") === "write";

it("runs only on a tag cli-v<version>", () => {
  expect(at(WORKFLOW, "on")).toEqual({ push: { tags: ["cli-v*"] } });
});

it("builds in one job and publishes from another, in the environment npm, the only one given an OIDC token", () => {
  expect(Object.keys(Object(at(WORKFLOW, "jobs")))).toEqual([...JOBS]);
  expect(at(WORKFLOW, "permissions")).toEqual({ contents: "read" });
  expect(at(WORKFLOW, "jobs", "build", "permissions")).toEqual({ contents: "read" });
  expect(at(WORKFLOW, "jobs", "publish", "permissions")).toEqual({ contents: "read", "id-token": "write" });
  expect(at(WORKFLOW, "jobs", "run-published", "permissions")).toEqual({ contents: "read" });
  expect(at(WORKFLOW, "jobs", "publish", "environment")).toBe("npm");
  expect(at(WORKFLOW, "jobs", "publish", "needs")).toBe("build");
  expect(at(WORKFLOW, "jobs", "run-published", "needs")).toBe("publish");
});

it("gives the OIDC token to no job that installs dependencies or runs a package's scripts", () => {
  const jobs = Object.keys(Object(at(WORKFLOW, "jobs")));
  const offenders = jobs.flatMap((job) =>
    holdsToken(job) ? beyondTokenRules(steps(job)).map((what) => `${job}: ${what}`) : [],
  );
  expect(offenders).toEqual([]);
  // Every job with a token is one this file reads, so none escapes the check above.
  expect(jobs.filter(holdsToken)).toEqual(["publish"]);

  // The check finds what it looks for.
  expect(runs("build").some(installsDependencies)).toBe(true);
  for (const run of [
    "pnpm install --frozen-lockfile",
    "pnpm check",
    "npx -y x",
    "npm ci",
    "npm install --global npm@11",
    "npm run prepare-release",
    "npm test",
    "npm rebuild",
    "corepack enable",
    "bunx x",
    "yarn dlx x",
    "npm \\\n  install x",
    "npm install --global --ignore-scripts npm@11\nnpm ci",
  ])
    expect(installsDependencies(run)).toBe(true);
  expect(installsDependencies("npm install --global --ignore-scripts npm@11.21.3")).toBe(false);
  expect(installsDependencies("# so an unpinned npx never installs one\nnpm publish ./a.tgz --ignore-scripts")).toBe(
    false,
  );
  for (const step of [
    { run: "npm ci --ignore-scripts" },
    { run: "npm pack" },
    { run: "npm publish --provenance" },
    { uses: "pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115" },
  ])
    expect(beyondTokenRules([step])).not.toEqual([]);
  expect(beyondTokenRules(steps("publish"))).toEqual([]);
});

it("runs each tag in a concurrency group of its own, never cut short, so a waiting tag is never dropped", () => {
  expect(at(WORKFLOW, "concurrency")).toEqual({ group: `publish-$\{{ github.ref }}`, "cancel-in-progress": false });
});

it("names no secret and no token: npm's trusted publishing needs none", () => {
  expect(TEXT).not.toMatch(/secrets\./);
  expect(TEXT).not.toMatch(/NODE_AUTH_TOKEN|NPM_TOKEN|_authToken|registry-url/);
  // The search above finds what it looks for, so a token added would fail it.
  expect(`env:\n  NODE_AUTH_TOKEN: $\{{ secrets.NPM_TOKEN }}`).toMatch(/secrets\./);
});

const PUBLISH = "npm publish";

it("packs and hands the tarball on before the check command runs, and publishes it with provenance", () => {
  const built = runs("build");
  const build = built.findIndex((run) => run.includes("tools/build/build.ts"));
  expect(built[build]).toBe(
    `node packages/cli/tools/build/build.ts --version "$\{TAG#cli-v}" --out "$RUNNER_TEMP/cli"`,
  );
  const pack = built.findIndex((run) => run.includes("npm pack"));
  expect(pack).toBe(build + 1);
  expect(built[pack]).toContain(`npm pack --ignore-scripts --pack-destination "$RUNNER_TEMP/package"`);
  expect(
    at(
      steps("build").find((step) => at(step, "run") === built[pack]),
      "working-directory",
    ),
  ).toBe(`$\{{ runner.temp }}/cli`);

  const uploaded = steps("build").findIndex((step) => String(at(step, "uses")).startsWith("actions/upload-artifact@"));
  expect(at(steps("build")[uploaded], "with")).toEqual({
    name: "package",
    path: `$\{{ runner.temp }}/package`,
    "if-no-files-found": "error",
    // As long as a deployment may wait for the environment's approval, so a
    // publish approved late still finds it.
    "retention-days": 30,
  });
  // The check runs after the tarball is handed on, so no test or dev dependency
  // can change it, and still gates it: the check is the build job's last step.
  const check = steps("build").findIndex((step) => at(step, "run") === "pnpm check");
  expect(steps("build").findIndex((step) => at(step, "run") === built[pack])).toBeLessThan(uploaded);
  expect(uploaded).toBeLessThan(check);
  expect(check).toBe(steps("build").length - 1);
  const downloaded = steps("publish").find((step) => String(at(step, "uses")).startsWith("actions/download-artifact@"));
  expect(at(downloaded, "with")).toEqual({ name: "package", path: `$\{{ runner.temp }}/package` });

  const published = steps("publish").at(-1);
  expect(String(at(published, "run"))).toContain(PUBLISH);
  expect(at(published, "working-directory")).toBe(`$\{{ runner.temp }}/package`);
  expect(steps("publish").indexOf(downloaded)).toBeLessThan(steps("publish").indexOf(published));
});

/** What the publish step's script passes to npm for a tag, run with an npm that only prints its arguments. */
function publishedAs(tag: string): string {
  const script = runs("publish").find((run) => run.includes(PUBLISH)) ?? "";
  const bin = mkdtempSync(join(tmpdir(), "publish-step-"));
  writeFileSync(join(bin, "npm"), '#!/bin/sh\necho "npm $*"\n');
  chmodSync(join(bin, "npm"), 0o755);
  return execFileSync("sh", ["-ec", script], { env: { PATH: `${bin}:/usr/bin:/bin`, TAG: tag }, encoding: "utf8" });
}

it("publishes the tag's tarball, a release as latest and a prerelease as next, so an unpinned npx never installs a prerelease", () => {
  const flags = "--provenance --access public";
  expect(publishedAs("cli-v1.2.3")).toBe(
    `${PUBLISH} ./politburo-cli-1.2.3.tgz ${flags} --tag latest --ignore-scripts\n`,
  );
  expect(publishedAs("cli-v1.2.3-rc.1")).toBe(
    `${PUBLISH} ./politburo-cli-1.2.3-rc.1.tgz ${flags} --tag next --ignore-scripts\n`,
  );
});

it("publishes only a commit main holds", () => {
  const index = runs("build").findIndex((run) => run.includes("merge-base --is-ancestor"));
  expect(index).toBe(0);
  expect(at(steps("build")[0], "with", "fetch-depth")).toBe(0);
  const script = runs("build")[index] ?? "";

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

it("pins npm to a version trusted publishing supports, and checks the toolchain before anything else, in both jobs that use npm", () => {
  for (const job of ["build", "publish"] as const) {
    const all = runs(job);
    const npmAt = job === "build" ? 1 : 0;
    const installed = /^npm install --global --ignore-scripts npm@(\d+)\.(\d+)\.(\d+)$/.exec(all[npmAt] ?? "");
    expect(installed).not.toBeNull();
    expect((installed ?? []).slice(1).map(Number)).toEqual([11, 21, 3]);
    expect(all[npmAt + 1]).toBe("node packages/cli/tools/build/release-toolchain.ts");
  }
  // Each job's Node comes from .nvmrc, whose line is past 22.14 for every 22 release it can pick.
  for (const job of JOBS) {
    const setup = steps(job).find((step) => String(at(step, "uses")).startsWith("actions/setup-node@"));
    expect(at(setup, "with", "node-version-file")).toBe(".nvmrc");
  }
  expect(Number(readFileSync(join(ROOT, ".nvmrc"), "utf8").trim().split(".")[0])).toBeGreaterThanOrEqual(22);
});

it("gives the tag to the shell as an environment variable, never as text in the script", () => {
  for (const job of JOBS) for (const run of runs(job)) expect(run).not.toContain(`$\{{`);
});

it("names the repository in the package's manifest exactly, as provenance requires", () => {
  const manifest: unknown = JSON.parse(readFileSync(join(ROOT, "packages", "cli", "package.json"), "utf8"));
  expect(at(manifest, "repository")).toEqual({
    type: "git",
    url: "git+https://github.com/politburo/politburo.git",
    directory: "packages/cli",
  });
});
