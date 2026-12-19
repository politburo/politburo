import { readFileSync } from "node:fs";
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

it("publishes with provenance, from the folder the build wrote, after the check command", () => {
  const all = runs();
  const publish = all.findIndex((run) => run.startsWith("npm publish"));
  expect(all[publish]).toBe("npm publish --provenance --access public");
  expect(at(steps()[steps().findIndex((step) => at(step, "run") === all[publish])], "working-directory")).toBe(
    `$\{{ runner.temp }}/cli`,
  );
  const build = all.findIndex((run) => run.includes("tools/build/build.ts"));
  expect(all[build]).toBe(`node packages/cli/tools/build/build.ts --version "$\{TAG#cli-v}" --out "$RUNNER_TEMP/cli"`);
  expect(all.indexOf("pnpm check")).toBeGreaterThan(-1);
  expect(all.indexOf("pnpm check")).toBeLessThan(build);
  expect(build).toBeLessThan(publish);
});

it("pins npm to a version trusted publishing supports, and checks the toolchain before anything else runs", () => {
  const all = runs();
  const installed = /^npm install --global npm@(\d+)\.(\d+)\.(\d+)$/.exec(all[0] ?? "");
  expect(installed).not.toBeNull();
  const [major, minor, patch] = (installed ?? []).slice(1).map(Number);
  expect([major, minor, patch]).toEqual([11, 21, 3]);
  expect(all[1]).toBe("node packages/cli/tools/build/release-toolchain.ts");
  // The job's Node comes from .nvmrc, whose line is past 22.14 for every 22 release it can pick.
  expect(at(steps()[2], "with", "node-version-file")).toBe(".nvmrc");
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
