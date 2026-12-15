import { describe, expect, it } from "vitest";
import { err, ok } from "../src/result/result.ts";
import type { RunRequest } from "../src/runner/runner.ts";
import { Secret } from "../src/secret/secret.ts";
import { type Duration, duration } from "../src/time/time.ts";
import { FakeRunner } from "./fake-runner.ts";
import { describeRunnerContract } from "./runner-contract.ts";

const EXITED = { kind: "exited", exitCode: 0, stdout: "sent\n", stderr: "" } as const;

describeRunnerContract("fake runner that runs", () => new FakeRunner(() => ok(EXITED)));
describeRunnerContract(
  "fake runner with nowhere to run",
  () => new FakeRunner(() => err({ code: "runner_not_available" })),
);

const parsed = duration(30_000);
if (!parsed.ok) throw new Error("test values did not parse");
const TIMEOUT: Duration = parsed.value;

function request(...argv: readonly [string, ...string[]]): RunRequest {
  return { argv, env: { TOKEN: new Secret("tok-4f9a") }, timeout: TIMEOUT };
}

describe("fake runner", () => {
  it("answers each request with what the test gave it", async () => {
    const runner = new FakeRunner((asked) =>
      ok({ kind: "exited", exitCode: asked.argv.length, stdout: asked.argv.join(" "), stderr: "" }),
    );

    expect(await runner.run(request("notice", "--to", "alpha"))).toEqual(
      ok({ kind: "exited", exitCode: 3, stdout: "notice --to alpha", stderr: "" }),
    );
  });

  it("records each request, in the order made", async () => {
    const runner = new FakeRunner(() => ok(EXITED));
    const first = request("first");
    const second = request("second");

    await runner.run(first);
    await runner.run(second);

    expect(runner.requests).toEqual([first, second]);
  });
});
