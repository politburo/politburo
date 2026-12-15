import { describe, expect, it } from "vitest";
import { parsePlainJsonObject } from "../src/json/plain-json.ts";
import type { Result } from "../src/result/result.ts";
import type { Runner, RunnerError, RunOutcome, RunRequest } from "../src/runner/runner.ts";
import { Secret } from "../src/secret/secret.ts";
import { duration } from "../src/time/time.ts";
import { unreachable } from "../src/unreachable/unreachable.ts";

const TIMEOUT = duration(10_000);
if (!TIMEOUT.ok) throw new Error("test values did not parse");

/** A request any runner can be given: a program that exits at once. */
const SHORT_RUN: RunRequest = {
  argv: ["true"],
  env: { TOKEN: new Secret("tok-4f9a") },
  timeout: TIMEOUT.value,
};

const ANSWERS = /^(exited|timed_out|runner_not_available)$/;

/**
 * Tests any implementation of `Runner`, the plain default included. Whether a
 * runner can run a process is the host's choice, so the contract asks only
 * that it answers with an outcome or a known error, as plain JSON, and does
 * not throw for a request it was given.
 */
export function describeRunnerContract(name: string, open: () => Runner): void {
  describe(`${name}: runner contract`, () => {
    it("answers with an outcome or runner_not_available", async () => {
      const runner = open();

      const result = await runner.run(SHORT_RUN);

      expect(answerOf(result)).toMatch(ANSWERS);
    });

    it("answers in plain JSON", async () => {
      const runner = open();

      const result = await runner.run(SHORT_RUN);

      expect(parsePlainJsonObject(result)).toEqual({ ok: true, value: result });
    });

    it("answers each of two requests started together", async () => {
      const runner = open();

      const results = await Promise.all([runner.run(SHORT_RUN), runner.run(SHORT_RUN)]);

      expect(results.map(answerOf)).toEqual([expect.stringMatching(ANSWERS), expect.stringMatching(ANSWERS)]);
    });
  });
}

function answerOf(result: Result<RunOutcome, RunnerError>): string {
  if (!result.ok) return result.error.code;
  const outcome = result.value;
  switch (outcome.kind) {
    case "exited":
    case "timed_out":
      return outcome.kind;
    default:
      return unreachable(outcome);
  }
}
