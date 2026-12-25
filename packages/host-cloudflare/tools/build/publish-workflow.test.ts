import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { parse } from "yaml";

// The host's publish workflow is read as GitHub reads it, and as text, as the
// CLI's is in packages/cli/tools/build/publish-workflow.test.ts: it publishes
// from a tag through npm's trusted publishing (an OIDC token, no npm token)
// with provenance, and names no secret anywhere. The npm side names the
// workflow's file and environment, so both are pinned here too.

const ROOT = join(import.meta.dirname, "..", "..", "..", "..");

/** The temporary folders the tests make, removed once they have run. */
const made: string[] = [];
function temporaryFolder(prefix: string): string {
  const folder = mkdtempSync(join(tmpdir(), prefix));
  made.push(folder);
  return folder;
}
afterAll(() => {
  for (const folder of made) rmSync(folder, { recursive: true, force: true });
});
const TEXT = readFileSync(join(ROOT, ".github", "workflows", "publish-host.yml"), "utf8");
const WORKFLOW: unknown = parse(TEXT);

function at(value: unknown, ...path: readonly (string | number)[]): unknown {
  let current = value;
  for (const key of path)
    current = typeof current === "object" && current !== null ? Reflect.get(current, key) : undefined;
  return current;
}

const JOBS = ["build", "publish"] as const;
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

/**
 * Every command a job holding the token may run, whole: npm installing itself
 * with `--ignore-scripts`, the toolchain check, and the publish step's script.
 * Anything else that runs there can ask for the token and publish with
 * provenance, so a command passes only by matching one of these from start to
 * end, never by naming no package manager: a check of the package managers
 * alone let a run of `build.ts`, `curl | sh` and a local binary through (#393,
 * second review).
 */
const TOKEN_COMMANDS = [
  /^npm install --global --ignore-scripts npm@\d+\.\d+\.\d+$/,
  /^node packages\/cli\/tools\/build\/release-toolchain\.ts$/,
  /^case "\$\{TAG#host-v\}" in$/,
  /^\*-\*\) dist_tag=next ;;$/,
  /^\*\) dist_tag=latest ;;$/,
  /^esac$/,
  /^npm publish "\.\/politburo-host-cloudflare-\$\{TAG#host-v\}\.tgz" --provenance --access public --tag "\$dist_tag" --ignore-scripts$/,
] as const;
/** The only actions a job holding the token may use, none of which installs a package. */
const TOKEN_ACTIONS = ["actions/checkout@", "actions/setup-node@", "actions/download-artifact@"] as const;
/** The only variable a step there may set: `NODE_OPTIONS` or an `npm_config_` one would change what runs. */
const TOKEN_ENV = { TAG: `$\{{ github.ref_name }}` } as const;

/**
 * What steps in a job holding the token run beyond what they may: an action,
 * a command, a shell of their own, which could read the allowed lines as
 * another language, or a variable.
 */
function beyondTokenRules(stepsOfJob: readonly unknown[]): readonly string[] {
  return stepsOfJob.flatMap((step) => {
    const uses = at(step, "uses");
    if (typeof uses === "string") return TOKEN_ACTIONS.some((allowed) => uses.startsWith(allowed)) ? [] : [uses];
    const run = at(step, "run");
    const shell = at(step, "shell");
    const env = Object.entries(Object(at(step, "env"))).flatMap(([name, value]) =>
      Object.hasOwn(TOKEN_ENV, name) && Reflect.get(TOKEN_ENV, name) === value ? [] : [`env ${name}`],
    );
    return [
      ...(shell === undefined ? [] : [`shell ${String(shell)}`]),
      ...env,
      ...(typeof run === "string"
        ? commands(run).filter((line) => !TOKEN_COMMANDS.some((allowed) => allowed.test(line)))
        : []),
    ];
  });
}

/** What a job holding the token is given beyond its steps that changes what they run: variables and defaults. */
function beyondTokenJob(job: string): readonly string[] {
  return [
    ...(["env", "defaults"] as const).flatMap((key) => (at(WORKFLOW, key) === undefined ? [] : [`workflow ${key}`])),
    ...(["env", "defaults", "container", "services"] as const).flatMap((key) =>
      at(WORKFLOW, "jobs", job, key) === undefined ? [] : [`${key}`],
    ),
    ...beyondTokenRules(steps(job)),
  ];
}

const holdsToken = (job: string): boolean => at(WORKFLOW, "jobs", job, "permissions", "id-token") === "write";

it("runs only on a tag host-v<version>, which the CLI's workflow never takes", () => {
  expect(at(WORKFLOW, "on")).toEqual({ push: { tags: ["host-v*"] } });
  const cli: unknown = parse(readFileSync(join(ROOT, ".github", "workflows", "publish.yml"), "utf8"));
  expect(at(cli, "on", "push", "tags")).toEqual(["cli-v*"]);
});

it("builds in one job and publishes from another, in the CLI's environment npm, the only one given an OIDC token", () => {
  expect(Object.keys(Object(at(WORKFLOW, "jobs")))).toEqual([...JOBS]);
  expect(at(WORKFLOW, "permissions")).toEqual({ contents: "read" });
  expect(at(WORKFLOW, "jobs", "build", "permissions")).toEqual({ contents: "read" });
  expect(at(WORKFLOW, "jobs", "publish", "permissions")).toEqual({ contents: "read", "id-token": "write" });
  expect(at(WORKFLOW, "jobs", "publish", "environment")).toBe("npm");
  expect(at(WORKFLOW, "jobs", "publish", "needs")).toBe("build");
});

it("gives the OIDC token to no job that installs dependencies or runs a package's scripts", () => {
  const jobs = Object.keys(Object(at(WORKFLOW, "jobs")));
  const offenders = jobs.flatMap((job) =>
    holdsToken(job) ? beyondTokenJob(job).map((what) => `${job}: ${what}`) : [],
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
    // The CLI's tarball, which this workflow must never publish.
    { run: `npm publish "./politburo-cli-$\{TAG#cli-v}.tgz" --provenance --ignore-scripts` },
    { uses: "pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115" },
    // The second review's three, each of which named no package manager.
    { run: "node packages/host-cloudflare/tools/build/build.ts --version 1.0.0 --out x" },
    { run: "curl -s https://example.invalid/x | sh" },
    { run: "./node_modules/.bin/esbuild --version" },
    // An allowed command with more after it, a shell that reads it as another language, and a variable.
    { run: "node packages/cli/tools/build/release-toolchain.ts && node x.ts" },
    { run: "esac; node x.ts" },
    { run: "node packages/cli/tools/build/release-toolchain.ts", shell: "python {0}" },
    { run: "node packages/cli/tools/build/release-toolchain.ts", env: { NODE_OPTIONS: "--import=./x.mjs" } },
    { run: "npm install --global --ignore-scripts npm@11.21.3", env: { TAG: "host-v1" } },
  ])
    expect(beyondTokenRules([step])).not.toEqual([]);
  expect(beyondTokenRules(steps("publish"))).toEqual([]);
  expect(beyondTokenJob("publish")).toEqual([]);
});

it("runs each tag in a concurrency group of its own, apart from the CLI's, never cut short, so a waiting tag is never dropped", () => {
  expect(at(WORKFLOW, "concurrency")).toEqual({
    group: `publish-host-$\{{ github.ref }}`,
    "cancel-in-progress": false,
  });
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
    `node packages/host-cloudflare/tools/build/build.ts --version "$\{TAG#host-v}" --out "$RUNNER_TEMP/host"`,
  );
  const pack = built.findIndex((run) => run.includes("npm pack"));
  expect(pack).toBe(build + 1);
  expect(built[pack]).toContain(`npm pack --ignore-scripts --pack-destination "$RUNNER_TEMP/package"`);
  expect(
    at(
      steps("build").find((step) => at(step, "run") === built[pack]),
      "working-directory",
    ),
  ).toBe(`$\{{ runner.temp }}/host`);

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
  const bin = temporaryFolder("publish-host-step-");
  writeFileSync(join(bin, "npm"), '#!/bin/sh\necho "npm $*"\n');
  chmodSync(join(bin, "npm"), 0o755);
  return execFileSync("sh", ["-ec", script], { env: { PATH: `${bin}:/usr/bin:/bin`, TAG: tag }, encoding: "utf8" });
}

it("publishes the tag's tarball, a release as latest and a prerelease as next, so an unpinned install never takes a prerelease", () => {
  const flags = "--provenance --access public";
  expect(publishedAs("host-v1.2.3")).toBe(
    `${PUBLISH} ./politburo-host-cloudflare-1.2.3.tgz ${flags} --tag latest --ignore-scripts\n`,
  );
  expect(publishedAs("host-v1.2.3-rc.1")).toBe(
    `${PUBLISH} ./politburo-host-cloudflare-1.2.3-rc.1.tgz ${flags} --tag next --ignore-scripts\n`,
  );
});

it("publishes the tarball npm pack names from the package's own name, whose manifest names the repository exactly, as provenance requires", () => {
  // npm pack names a scoped package's tarball <scope>-<name>-<version>.tgz,
  // without the @, so the name the publish step gives follows from this one.
  // The build copies the name and the repository into the published manifest.
  const manifest: unknown = JSON.parse(readFileSync(join(ROOT, "packages", "host-cloudflare", "package.json"), "utf8"));
  expect(at(manifest, "name")).toBe("@politburo/host-cloudflare");
  expect(at(manifest, "repository")).toEqual({
    type: "git",
    url: "git+https://github.com/politburo/politburo.git",
    directory: "packages/host-cloudflare",
  });
});

it("publishes only a commit main holds", () => {
  const index = runs("build").findIndex((run) => run.includes("merge-base --is-ancestor"));
  expect(index).toBe(0);
  expect(at(steps("build")[0], "with", "fetch-depth")).toBe(0);
  const script = runs("build")[index] ?? "";

  // A repository with a commit on main and one on a branch main does not hold, both pushed to its origin.
  const folder = temporaryFolder("host-main-check-");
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

it("pins npm to a version trusted publishing supports, and checks the toolchain before anything else, in both jobs", () => {
  for (const job of JOBS) {
    const all = runs(job);
    const npmAt = job === "build" ? 1 : 0;
    const installed = /^npm install --global --ignore-scripts npm@(\d+)\.(\d+)\.(\d+)$/.exec(all[npmAt] ?? "");
    expect(installed).not.toBeNull();
    expect((installed ?? []).slice(1).map(Number)).toEqual([11, 21, 3]);
    expect(all[npmAt + 1]).toBe("node packages/cli/tools/build/release-toolchain.ts");
  }
  for (const job of JOBS) {
    const setup = steps(job).find((step) => String(at(step, "uses")).startsWith("actions/setup-node@"));
    expect(at(setup, "with", "node-version-file")).toBe(".nvmrc");
  }
});

it("uses the actions the CLI's workflow uses, at the same commits", () => {
  const cli: unknown = parse(readFileSync(join(ROOT, ".github", "workflows", "publish.yml"), "utf8"));
  const usedIn = (workflow: unknown, job: string): readonly string[] => {
    const listed = at(workflow, "jobs", job, "steps");
    return (Array.isArray(listed) ? listed : []).flatMap((step) => {
      const uses = at(step, "uses");
      return typeof uses === "string" ? [uses] : [];
    });
  };
  for (const job of JOBS) expect(usedIn(WORKFLOW, job)).toEqual(usedIn(cli, job));
});

it("gives the tag to the shell as an environment variable, never as text in the script", () => {
  for (const job of JOBS) for (const run of runs(job)) expect(run).not.toContain(`$\{{`);
});
