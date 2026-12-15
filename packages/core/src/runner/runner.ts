import { err, type Result } from "../result/result.ts";
import type { Secret } from "../secret/secret.ts";
import type { Duration } from "../time/time.ts";

/**
 * One short-lived process to run. `argv` is the program and its arguments,
 * passed as they are: there is no shell, so nothing is expanded. The process
 * gets `env` and nothing else from the runner's environment. Every value in
 * `env` is a `Secret`, since what a process is given is usually a credential,
 * so a request logged or serialised shows each one as "redacted".
 */
export type RunRequest = {
  readonly argv: readonly [string, ...string[]];
  readonly env: Readonly<Record<string, Secret<string>>>;
  /** How long the process may run before the runner stops it. */
  readonly timeout: Duration;
};

/**
 * How a process ended, with what it wrote. Plain JSON. A process that exits
 * with a code other than zero has an outcome too: what the code means is for
 * the caller to judge, not the runner.
 */
export type RunOutcome =
  | { readonly kind: "exited"; readonly exitCode: number; readonly stdout: string; readonly stderr: string }
  | { readonly kind: "timed_out"; readonly stdout: string; readonly stderr: string };

/** This host has nowhere to run a process. */
export type RunnerError = { readonly code: "runner_not_available" };

/**
 * Runs a short-lived process and returns its outcome. Optional: only a wake
 * method that pushes a notice through a provider's own CLI needs it, and a
 * host that cannot run a process uses {@link unavailableRunner}. The core
 * never calls a provider through it directly; a provider adapter does.
 *
 * It resolves once the process has ended, by itself or by the runner stopping
 * it at its timeout. A runner that is there but cannot start the process,
 * such as when the program is missing, throws: that is a fault in the host's
 * set-up, not an outcome.
 */
export interface Runner {
  run(request: RunRequest): Promise<Result<RunOutcome, RunnerError>>;
}

/** The plain default: no process can run here, so every request is refused. */
export const unavailableRunner: Runner = {
  run: () => Promise.resolve(err({ code: "runner_not_available" })),
};
