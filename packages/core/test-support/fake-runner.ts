import type { Result } from "../src/result/result.ts";
import type { Runner, RunnerError, RunOutcome, RunRequest } from "../src/runner/runner.ts";

/** What a fake runner answers to a request. */
export type RunAnswer = (request: RunRequest) => Result<RunOutcome, RunnerError>;

/**
 * The fake host's runner: it runs nothing, records each request, and answers
 * with what the test gave it.
 */
export class FakeRunner implements Runner {
  readonly #answer: RunAnswer;
  readonly #requests: RunRequest[] = [];

  constructor(answer: RunAnswer) {
    this.#answer = answer;
  }

  run(request: RunRequest): Promise<Result<RunOutcome, RunnerError>> {
    this.#requests.push(request);
    return Promise.resolve(this.#answer(request));
  }

  /** Every request, in the order made. */
  get requests(): readonly RunRequest[] {
    return [...this.#requests];
  }
}
