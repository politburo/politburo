import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";
import { API_CALL_MS } from "./cloudflare-api.ts";
import { LIST_PAUSE_MS, LIST_TRIES, LONGEST_WAITS_MS } from "./platform-run.ts";

// The publish workflow's platform-suite job (#502), read as GitHub parses it:
// the one job that holds the account's token, under an environment of its
// own, with no OIDC token, checking the tarball the build job packed, and
// gating publish, which checks the same digest and stays as it was.

const ROOT = join(import.meta.dirname, "..", "..", "..", "..");
const TEXT = readFileSync(join(ROOT, ".github", "workflows", "publish-host.yml"), "utf8");
const PUBLISH: unknown = parse(TEXT);

function at(value: unknown, ...path: readonly (string | number)[]): unknown {
  let current = value;
  for (const key of path)
    current = typeof current === "object" && current !== null ? Reflect.get(current, key) : undefined;
  return current;
}

const jobs = (): readonly string[] => Object.keys(Object(at(PUBLISH, "jobs")));
const steps = (job: string): readonly unknown[] => {
  const listed = at(PUBLISH, "jobs", job, "steps");
  return Array.isArray(listed) ? listed : [];
};
const runs = (job: string): readonly string[] =>
  steps(job).flatMap((step) => {
    const run = at(step, "run");
    return typeof run === "string" ? [run] : [];
  });

const SUITE = "platform-suite";
const DIGEST = `$\{{ needs.build.outputs.digest }}`;
const SECRETS = ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"] as const;
const RUN = `node packages/host-cloudflare/tools/platform/platform.ts "$RUNNER_TEMP/package/politburo-host-cloudflare-$\{TAG#host-v}.tgz" "$DIGEST"`;

describe("the release suite on the platform, in the publish workflow", () => {
  test("runs under the host-suite environment, reading only contents and holding no OIDC token", () => {
    expect(at(PUBLISH, "jobs", SUITE, "environment")).toBe("host-suite");
    expect(at(PUBLISH, "jobs", SUITE, "permissions")).toEqual({ contents: "read" });
    expect(at(PUBLISH, "permissions")).toEqual({ contents: "read" });
    expect(at(PUBLISH, "jobs", SUITE, "needs")).toBe("build");
  });

  test("runs one at a time on the account, and never cuts one short", () => {
    expect(at(PUBLISH, "jobs", SUITE, "concurrency")).toEqual({ group: "host-suite", "cancel-in-progress": false });
    expect(at(PUBLISH, "concurrency", "cancel-in-progress")).toBe(false);
  });

  test("runs on a tag alone, which the environment limits to host-v tags", () => {
    expect(at(PUBLISH, "on")).toEqual({ push: { tags: ["host-v*"] } });
  });

  test("holds the account's two secrets in its run step alone", () => {
    const step = steps(SUITE).find((candidate) => at(candidate, "run") === RUN);
    for (const name of SECRETS) expect(at(step, "env", name)).toBe(`$\{{ secrets.${name} }}`);
    expect(at(step, "env", "DIGEST")).toBe(DIGEST);
    expect(at(step, "env", "POLITBURO_SUITE_RUN")).toBe(`$\{{ github.run_id }}-$\{{ github.run_attempt }}`);
    // Every mention of a secret in the file is one of the two, in that step.
    expect(TEXT.match(/secrets\./g)?.length).toBe(SECRETS.length);
    for (const job of jobs()) {
      const others = steps(job).filter((candidate) => candidate !== step);
      expect(JSON.stringify(others)).not.toContain("secrets.");
      expect(JSON.stringify(at(PUBLISH, "jobs", job, "env") ?? {})).not.toContain("secrets.");
    }
  });

  test("installs its dependencies before the step that holds the token, which sees them", () => {
    const run = runs(SUITE);
    expect(run.indexOf("pnpm install --frozen-lockfile")).toBeGreaterThanOrEqual(0);
    expect(run.indexOf(RUN)).toBeGreaterThan(run.indexOf("pnpm install --frozen-lockfile"));
    expect(run.indexOf("npm install --global --ignore-scripts npm@11.21.3")).toBeGreaterThanOrEqual(0);
  });

  test("gets the digest the build job recorded from the tarball it packed", () => {
    expect(at(PUBLISH, "jobs", "build", "outputs", "digest")).toBe(`$\{{ steps.digest.outputs.digest }}`);
    const build = steps("build");
    const packed = build.findIndex((step) => at(step, "name") === "Pack the package");
    const recorded = build.findIndex((step) => at(step, "id") === "digest");
    const uploaded = build.findIndex((step) => String(at(step, "uses")).startsWith("actions/upload-artifact@"));
    expect(packed).toBeGreaterThanOrEqual(0);
    expect(recorded).toBeGreaterThan(packed);
    expect(uploaded).toBeGreaterThan(recorded);
    expect(String(at(build[recorded], "run"))).toContain(
      `sha256sum < "politburo-host-cloudflare-$\{TAG#host-v}.tgz" | cut -d ' ' -f 1`,
    );
  });

  test("gates publish, which checks the same digest before it publishes", () => {
    // The publish job is pinned whole, with this step, in tools/build/publish-workflow.test.ts.
    expect(at(PUBLISH, "jobs", "publish", "needs")).toEqual(["build", SUITE]);
    const run = runs("publish");
    const checked = run.findIndex((line) => line.endsWith("| sha256sum --check --strict"));
    const published = run.findIndex((line) => line.includes("npm publish "));
    expect(checked).toBeGreaterThanOrEqual(0);
    expect(published).toBeGreaterThan(checked);
    const check = steps("publish").find((step) => String(at(step, "run")).endsWith("| sha256sum --check --strict"));
    expect(at(check, "env", "DIGEST")).toBe(DIGEST);
  });

  test("ends the job only past every wait and call the run bounds, eight minutes to spare for what it does not", () => {
    // The account's name and the first list; two deletes and every list read, at the start and at the end.
    const deletes = 2 * API_CALL_MS + LIST_TRIES * API_CALL_MS + (LIST_TRIES - 1) * LIST_PAUSE_MS;
    const bounded = 2 * API_CALL_MS + 2 * deletes + LONGEST_WAITS_MS;
    expect(bounded).toBeLessThanOrEqual(42 * 60_000);
    // The installs and the suite's own steps, which the run does not bound, have the rest.
    expect(Number(at(PUBLISH, "jobs", SUITE, "timeout-minutes")) * 60_000 - bounded).toBeGreaterThanOrEqual(8 * 60_000);
  });

  test("lets no step of the suite fail and carry on, nor skips it, so publish never runs past a failed one", () => {
    expect(Object.keys(Object(at(PUBLISH, "jobs", SUITE))).sort()).toEqual(
      ["concurrency", "environment", "needs", "permissions", "runs-on", "steps", "timeout-minutes"].sort(),
    );
    for (const step of steps(SUITE)) {
      for (const key of ["if", "continue-on-error", "shell", "working-directory"])
        expect(at(step, key), `${key} on ${JSON.stringify(step)}`).toBeUndefined();
    }
    for (const key of ["if", "continue-on-error"]) expect(at(PUBLISH, "jobs", "publish", key)).toBeUndefined();
    expect(at(PUBLISH, "env")).toBeUndefined();
    expect(at(PUBLISH, "defaults")).toBeUndefined();
  });

  test("is the only job besides publish under an environment, and publish the only one with an OIDC token", () => {
    const environments = jobs().flatMap((job) => {
      const environment = at(PUBLISH, "jobs", job, "environment");
      return environment === undefined ? [] : [`${job}: ${String(environment)}`];
    });
    expect(environments).toEqual([`${SUITE}: host-suite`, "publish: npm"]);
    const oidc = jobs().filter((job) => at(PUBLISH, "jobs", job, "permissions", "id-token") !== undefined);
    expect(oidc).toEqual(["publish"]);
  });
});
