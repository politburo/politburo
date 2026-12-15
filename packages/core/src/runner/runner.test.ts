import { describe, expect, expectTypeOf, it } from "vitest";
import { describeRunnerContract } from "../../test-support/runner-contract.ts";
import { Secret } from "../secret/secret.ts";
import { duration } from "../time/time.ts";
import { type RunRequest, unavailableRunner } from "./runner.ts";

describeRunnerContract("the plain default, unavailableRunner", () => unavailableRunner);

const TIMEOUT = duration(30_000);
if (!TIMEOUT.ok) throw new Error("test values did not parse");

const PUSH: RunRequest = {
  argv: ["notice", "--to", "alpha"],
  env: { SIGN_IN_TOKEN: new Secret("tok-4f9a") },
  timeout: TIMEOUT.value,
};

describe("unavailableRunner", () => {
  it("refuses every request as runner_not_available", async () => {
    expect(await unavailableRunner.run(PUSH)).toEqual({ ok: false, error: { code: "runner_not_available" } });
  });
});

describe("RunRequest", () => {
  it("shows every value of its environment as redacted when serialised", () => {
    expect(JSON.parse(JSON.stringify(PUSH))).toEqual({
      argv: ["notice", "--to", "alpha"],
      env: { SIGN_IN_TOKEN: "redacted" },
      timeout: 30_000,
    });
  });

  it("needs a program to run", () => {
    // @ts-expect-error argv names at least the program
    const empty: RunRequest = { ...PUSH, argv: [] };
    expectTypeOf(empty.argv[0]).toEqualTypeOf<string>();
  });

  it("takes an environment value only as a secret", () => {
    // @ts-expect-error a bare string could be printed by accident
    const bare: RunRequest = { ...PUSH, env: { SIGN_IN_TOKEN: "tok-4f9a" } };
    expect(bare.env).toBeDefined();
  });
});
