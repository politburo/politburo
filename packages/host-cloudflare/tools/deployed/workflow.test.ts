import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { parse } from "yaml";

import { API_CALL_MS } from "../platform/cloudflare-api.ts";
import { DEPLOY_LIMIT_MS, LIST_PAUSE_MS, LIST_TRIES, SETTLE_WAIT_MS } from "../platform/platform-run.ts";
import { CHECK_MS, UPDATE_MS } from "./checks.ts";

const text = readFileSync(join(import.meta.dirname, "../../../../.github/workflows/check-host.yml"), "utf8");
const workflow: unknown = parse(text);
function at(value: unknown, ...keys: readonly (string | number)[]): unknown {
  let item = value;
  for (const key of keys) item = typeof item === "object" && item !== null ? Reflect.get(item, key) : undefined;
  return item;
}

const verify = at(workflow, "jobs", "verify");
const deployed = at(workflow, "jobs", "deployed");
const guard = at(verify, "steps", 1);
const target = `$\{{ inputs.commit }}`;
const earlier = `$\{{ inputs.earlier }}`;

test("only a manual run can reach the account, after verification and installs without secrets", () => {
  expect(Object.keys(Object(at(workflow, "on")))).toEqual(["workflow_dispatch"]);
  expect(at(workflow, "run-name")).toContain(target);
  expect(at(workflow, "permissions")).toEqual({ contents: "read" });
  expect(at(verify, "environment")).toBeUndefined();
  expect(at(verify, "steps", 0, "with")).toEqual({ "persist-credentials": false, "fetch-depth": 0 });
  expect(at(guard, "env")).toEqual({ TARGET: target, EARLIER: earlier });
  expect(at(guard, "continue-on-error")).toBeUndefined();
  expect(at(guard, "if")).toBeUndefined();
  expect(deployed).toMatchObject({
    needs: "verify",
    environment: "host-suite",
    permissions: { contents: "read" },
    concurrency: { group: "host-suite", queue: "max", "cancel-in-progress": false },
  });
  expect(at(deployed, "if")).toBeUndefined();
  expect(at(deployed, "permissions")).toEqual({ contents: "read" });
  const steps = at(deployed, "steps");
  if (!Array.isArray(steps)) throw new Error("missing steps");
  const last = steps.at(-1);
  expect(at(last, "run")).toBe("node packages/host-cloudflare/tools/deployed/main.ts");
  expect(at(last, "env", "CLOUDFLARE_API_TOKEN")).toBe(`$\{{ secrets.CLOUDFLARE_API_TOKEN }}`);
  expect(at(last, "env", "CLOUDFLARE_ACCOUNT_ID")).toBe(`$\{{ secrets.CLOUDFLARE_ACCOUNT_ID }}`);
  expect(text.match(/secrets\./g)).toHaveLength(2);
  expect(at(steps, 3, "run")).toBe("pnpm install --frozen-lockfile");
  expect(at(steps, 4, "run")).toContain("pnpm install --frozen-lockfile");
  for (const step of [guard, ...steps]) {
    expect(at(step, "if")).toBeUndefined();
    expect(at(step, "continue-on-error")).toBeUndefined();
    expect(String(at(step, "run"))).not.toContain("${{");
  }
});

test("the workflow's shell step rejects other refs, side commits, abbreviations, noncommits and reversed updates", () => {
  const cwd = mkdtempSync(join(tmpdir(), "check-commits-"));
  try {
    const git = (...args: readonly string[]) =>
      execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], {
        cwd,
        encoding: "utf8",
      }).trim();
    git("init", "-q", "-b", "main");
    const commit = (message = "test") => {
      git("commit", "--allow-empty", "-qm", message);
      return git("rev-parse", "HEAD");
    };
    const first = commit();
    const second = commit();
    const main = commit();
    git("checkout", "-qb", "side", first);
    const other = commit("side");
    const accepts = (TARGET: string, EARLIER = "", GITHUB_REF = "refs/heads/main") =>
      spawnSync("bash", ["-c", String(at(guard, "run"))], {
        cwd,
        env: { PATH: process.env.PATH, GITHUB_REF, GITHUB_SHA: main, TARGET, EARLIER },
      }).status === 0;
    expect(accepts(main)).toBe(true);
    expect(accepts(second, first)).toBe(true);
    expect(accepts(main, "", "refs/tags/main")).toBe(false);
    for (const invalid of [
      first.slice(0, 12),
      other,
      "HEAD",
      "0".repeat(40),
      git("rev-parse", "HEAD^{tree}"),
      `${first}\n`,
    ]) {
      expect(accepts(invalid)).toBe(false);
      expect(accepts(main, invalid)).toBe(false);
    }
    expect(accepts(second, second)).toBe(false);
    expect(accepts(first, second)).toBe(false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("the job leaves time for deleting a server after setup, an update and the slowest check", () => {
  const steps = at(deployed, "steps");
  if (!Array.isArray(steps)) throw new Error("missing steps");
  const setup = steps
    .slice(0, -1)
    .map((step) => Number(at(step, "timeout-minutes")))
    .reduce((sum, n) => sum + n, 0);
  // One list, at most two stale servers from a release, this run's server and both deletion checks.
  const api = (4 + 2 * LIST_TRIES) * API_CALL_MS + 2 * (LIST_TRIES - 1) * LIST_PAUSE_MS;
  const waits = DEPLOY_LIMIT_MS + SETTLE_WAIT_MS + UPDATE_MS + CHECK_MS;
  expect((Number(at(deployed, "timeout-minutes")) - setup) * 60_000 - api - waits).toBeGreaterThan(5 * 60_000);
});
