import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// The check workflow's parts (#530), read as GitHub parses them. Other tools
// wait for the job named `check` alone, so a part that failed or was cancelled
// must fail it: a `check` job skipped, or one that did not wait for a part,
// would read as passed.

const ROOT = join(import.meta.dirname, "..", "..");
const WORKFLOW: unknown = parse(readFileSync(join(ROOT, ".github", "workflows", "check.yml"), "utf8"));

function at(value: unknown, ...path: readonly (string | number)[]): unknown {
  let current = value;
  for (const key of path)
    current = typeof current === "object" && current !== null ? Reflect.get(current, key) : undefined;
  return current;
}

const jobs = (): readonly string[] => {
  const all = at(WORKFLOW, "jobs");
  return typeof all === "object" && all !== null ? Object.keys(all) : [];
};
const steps = (job: string): readonly unknown[] => {
  const listed = at(WORKFLOW, "jobs", job, "steps");
  return Array.isArray(listed) ? listed : [];
};
const run = (step: unknown): string => {
  const command = at(step, "run");
  return typeof command === "string" ? command : "";
};
const stepRunning = (job: string, script: string): unknown => steps(job).find((step) => run(step).includes(script));

describe("the check workflow's parts", () => {
  it("run check.ts and gate the check job alongside the packed CLI and browser", () => {
    const parts = jobs().filter((job) => steps(job).some((step) => run(step).includes("tools/check/check.ts")));
    expect(parts).toEqual(["static", "tests"]);
    expect(at(WORKFLOW, "jobs", "check", "needs")).toEqual([...parts, "packed-cli", "browser"]);
  });

  it("install the pinned browser and require the gallery journeys and screenshots", () => {
    const commands = steps("browser").map(run).filter(Boolean);
    expect(commands).toEqual([
      "pnpm install --frozen-lockfile",
      "pnpm --filter @politburo/check exec playwright install --with-deps --only-shell chromium",
      "command -v ffmpeg || (sudo apt-get update && sudo apt-get install -y ffmpeg)",
      "pnpm --filter @politburo/check browser",
      "test -s test-results/gallery/evidence-*/shown/journey.webm",
    ]);
    expect(at(WORKFLOW, "permissions")).toEqual({ contents: "read" });
    expect(at(WORKFLOW, "jobs", "browser", "permissions")).toBeUndefined();
    expect(at(steps("browser")[0], "with", "persist-credentials")).toBe(false);
    expect(at(WORKFLOW, "jobs", "browser", "continue-on-error")).toBeUndefined();
    const timings = steps("browser").filter((step) => at(step, "with", "name") === "reply-timings");
    expect(timings).toHaveLength(1);
    expect(at(timings[0], "uses")).toBe(at(steps("browser").at(-1), "uses"));
    expect(at(timings[0], "with")).toEqual({
      name: "reply-timings",
      path: "test-results/gallery/*/reply-timings.json",
      "if-no-files-found": "ignore",
      "retention-days": 7,
    });
    for (const step of steps("browser")) {
      expect(at(step, "continue-on-error")).toBeUndefined();
      expect(at(step, "if")).toBe(step === timings[0] ? "failure()" : undefined);
    }
    expect(at(steps("browser").at(-1), "with")).toMatchObject({
      path: [
        "test-results/gallery/gallery-*/*.png",
        ...["png", "gif", "webm"].map((ext) => `test-results/gallery/evidence-*/shown/*.${ext}`),
      ].join("\n"),
      "retention-days": 7,
      "if-no-files-found": "error",
    });
  });

  it("run the check job whatever the parts did, so a failed or cancelled part fails it", () => {
    expect(at(WORKFLOW, "jobs", "check", "if")).toBe("always()");
    const first = steps("check")[0];
    expect(at(first, "env", "RESULTS")).toBe(`$\{{ toJSON(needs.*.result) }}`);
    expect(run(first)).toContain('all(. == "success")');
  });

  it("have the check job see that the parts ran every test file", () => {
    const coverage = stepRunning("check", "tools/check/parts.ts");
    expect(coverage).toBeDefined();
    expect(at(coverage, "if")).toBeUndefined();
  });

  it("say how long the check took with its attempt, whatever else the check job found", () => {
    const time = stepRunning("check", "tools/check/took.ts");
    expect(run(time)).toBe('node tools/check/took.ts "$STARTED" "$STARTED_IN" "$ATTEMPT"');
    expect(at(time, "env", "ATTEMPT")).toBe(`$\{{ github.run_attempt }}`);
    expect(at(time, "env", "STARTED_IN")).toBe(`$\{{ needs.static.outputs.started_in }}`);
    expect(at(WORKFLOW, "jobs", "static", "outputs", "started_in")).toBe(`$\{{ github.run_attempt }}`);
    expect(at(time, "if")).toBe(
      "always() && needs.static.outputs.started != '' && hashFiles('tools/check/took.ts') != ''",
    );
  });

  it("run the static steps when the list of test files failed, and not when the run is cancelled", () => {
    expect(at(stepRunning("static", "tools/check/check.ts --part static"), "if")).toBe("success() || failure()");
  });
});

// GitHub accepts scalar, list and mapping triggers. Require explicit filters
// so no push to evidence/<number> and no ref creation or deletion can run a job.
it("keeps evidence refs outside every workflow trigger", () => {
  const dir = join(ROOT, ".github", "workflows");
  for (const file of readdirSync(dir).filter((name) => /\.ya?ml$/i.test(name))) {
    const events = at(parse(readFileSync(join(dir, file), "utf8")), "on");
    if (!events || typeof events !== "object" || Array.isArray(events))
      throw new Error(`Use explicit workflow triggers in ${file}`);
    for (const event of Object.keys(events)) {
      expect(["pull_request", "workflow_dispatch", "push"], file).toContain(event);
      if (event === "push")
        expect([{ branches: ["main"] }, { tags: ["cli-v*"] }, { tags: ["host-v*"] }], file).toContainEqual(
          at(events, event),
        );
    }
  }
});
