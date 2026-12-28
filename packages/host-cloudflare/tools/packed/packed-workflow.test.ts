import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";

// The check workflow's jobs that run the release suite against the packed
// host (#500) and its update check (#501), read as GitHub parses them: they
// pack it as the publish workflow does, record the tarball's digest, run on
// each Node line `engines` admits, and publish nothing, hold no OIDC token
// and read no secret.

const ROOT = join(import.meta.dirname, "..", "..", "..", "..");
const read = (file: string): unknown => parse(readFileSync(join(ROOT, ".github", "workflows", file), "utf8"));
const CHECK = read("check.yml");
const PUBLISH = read("publish-host.yml");

function at(value: unknown, ...path: readonly (string | number)[]): unknown {
  let current = value;
  for (const key of path)
    current = typeof current === "object" && current !== null ? Reflect.get(current, key) : undefined;
  return current;
}

const steps = (workflow: unknown, job: string): readonly unknown[] => {
  const listed = at(workflow, "jobs", job, "steps");
  return Array.isArray(listed) ? listed : [];
};
const runs = (workflow: unknown, job: string): readonly string[] =>
  steps(workflow, job).flatMap((step) => {
    const run = at(step, "run");
    return typeof run === "string" ? [run] : [];
  });
const uses = (workflow: unknown, job: string): readonly string[] =>
  steps(workflow, job).flatMap((step) => {
    const used = at(step, "uses");
    return typeof used === "string" ? [used] : [];
  });

const JOBS = ["pack-host", "packed-host-suite", "packed-host-update"] as const;

/** The major Node lines a range of `engines` admits: each `^N` gives N, and a `>=N` gives N, the line it starts at. */
function engineLines(range: string): readonly number[] {
  return range.split("||").map((part) => {
    const matched = /^\s*(?:\^|>=)(\d+)\.\d+\.\d+\s*$/.exec(part);
    if (matched?.[1] === undefined) throw new Error(`engines holds a range the workflow test cannot read: ${part}`);
    return Number(matched[1]);
  });
}

describe("the packed host's jobs", () => {
  test("run on each Node line engines admits", () => {
    const manifest: unknown = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    const range = at(manifest, "engines", "node");
    expect(typeof range).toBe("string");
    expect(at(CHECK, "jobs", "packed-host-suite", "strategy", "matrix", "node")).toEqual(engineLines(String(range)));
    expect(at(CHECK, "jobs", "packed-host-suite", "strategy", "fail-fast")).toBe(false);
  });

  test("read the ranges engines can hold, and refuse any other", () => {
    expect(engineLines("^22.21.0 || ^24.0.0 || >=26.0.0")).toEqual([22, 24, 26]);
    expect(() => engineLines("^22.21.0 || 24.x")).toThrow("24.x");
  });

  test("pack the host as the publish workflow packs it, under a version no release uses", () => {
    const pack = runs(CHECK, "pack-host");
    const publishing = runs(PUBLISH, "build");
    for (const shared of [
      "npm install --global --ignore-scripts npm@11.21.3",
      "node packages/cli/tools/build/release-toolchain.ts",
      "pnpm install --frozen-lockfile",
    ]) {
      expect(pack).toContain(shared);
      expect(publishing).toContain(shared);
    }
    const packing =
      'mkdir "$RUNNER_TEMP/package"\nnpm pack --ignore-scripts --pack-destination "$RUNNER_TEMP/package"\n';
    expect(pack).toContain(packing);
    expect(publishing).toContain(packing);
    expect(publishing).toContain(
      `node packages/host-cloudflare/tools/build/build.ts --version "$\{TAG#host-v}" --out "$RUNNER_TEMP/host"`,
    );
    expect(pack).toContain(
      'node packages/host-cloudflare/tools/build/build.ts --version "0.0.0-packed.$RUN" --out "$RUNNER_TEMP/host"',
    );
  });

  test("pack with the npm the host pins, which its run installs and runs with", () => {
    const host: unknown = JSON.parse(readFileSync(join(ROOT, "packages", "host-cloudflare", "package.json"), "utf8"));
    expect(runs(CHECK, "pack-host")).toContain(
      `npm install --global --ignore-scripts npm@${String(at(host, "devDependencies", "npm"))}`,
    );
  });

  test("record the tarball's digest, and check it before the suite runs", () => {
    expect(runs(CHECK, "pack-host").some((run) => run.startsWith("sha256sum -- *.tgz > SHA256SUMS\n"))).toBe(true);
    expect(runs(CHECK, "pack-host").some((run) => run.includes('>> "$GITHUB_STEP_SUMMARY"'))).toBe(true);
    const suite = runs(CHECK, "packed-host-suite");
    const checked = suite.indexOf("sha256sum --check --strict SHA256SUMS");
    const ran = suite.indexOf('node packages/host-cloudflare/tools/packed/packed.ts "$RUNNER_TEMP"/package/*.tgz');
    expect(checked).toBeGreaterThanOrEqual(0);
    expect(ran).toBeGreaterThan(checked);
  });

  test("check the tarball's digest before the update run, which runs on the line CI uses", () => {
    expect(at(CHECK, "jobs", "packed-host-update", "needs")).toBe("pack-host");
    const update = runs(CHECK, "packed-host-update");
    const checked = update.indexOf("sha256sum --check --strict SHA256SUMS");
    const ran = update.indexOf('node packages/host-cloudflare/tools/update/update.ts "$RUNNER_TEMP"/package/*.tgz');
    expect(checked).toBeGreaterThanOrEqual(0);
    expect(ran).toBeGreaterThan(checked);
    const setup = steps(CHECK, "packed-host-update").find((step) =>
      String(at(step, "uses")).startsWith("actions/setup-node@"),
    );
    expect(at(setup, "with", "node-version-file")).toBe(".nvmrc");
  });

  test("see a tarball with a file left out refused for that file", () => {
    const refused = runs(CHECK, "packed-host-suite").find((run) => run.includes("/lacking/*.tgz")) ?? "";
    expect(refused).toContain('test "$status" = 1');
    expect(refused).toContain('grep --fixed-strings "it lacks dist/third-party-notices.txt."');
    expect(runs(CHECK, "pack-host")).toContain(
      'mkdir "$RUNNER_TEMP/lacking"\nrm dist/third-party-notices.txt\nnpm pack --ignore-scripts --pack-destination "$RUNNER_TEMP/lacking"\n',
    );
  });

  test.each(JOBS)("%s publishes nothing, holds no OIDC token and reads no secret", (job) => {
    const text = JSON.stringify(at(CHECK, "jobs", job));
    expect(at(CHECK, "jobs", job, "permissions")).toBeUndefined();
    expect(at(CHECK, "permissions")).toEqual({ contents: "read" });
    expect(text).not.toContain("id-token");
    expect(text).not.toContain("secrets.");
    expect(text).not.toMatch(/npm publish|pnpm publish|NODE_AUTH_TOKEN|NPM_TOKEN/);
    expect(at(CHECK, "jobs", job, "environment")).toBeUndefined();
    const checkout = steps(CHECK, job).find((step) => String(at(step, "uses")).startsWith("actions/checkout@"));
    expect(at(checkout, "with", "persist-credentials")).toBe(false);
  });

  test.each(JOBS)("%s uses only actions the publish workflow pins", (job) => {
    const pinned = new Set([...uses(PUBLISH, "build"), ...uses(PUBLISH, "publish")]);
    for (const used of uses(CHECK, job)) expect(pinned).toContain(used);
  });
});
