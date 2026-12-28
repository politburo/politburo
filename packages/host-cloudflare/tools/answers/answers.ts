// How the host's runs against a Worker read its answers: the smoke run and
// the release suite. Web-standard APIs alone, since both run in the Workers
// runtime as well as from Node. Nothing here prints: a reason holds no
// credential, and the caller hides the host before printing one.

/** An answer as a run reads it: its status and its JSON body. */
export type Answer = { readonly status: number; readonly body: unknown; readonly headers: Headers };

/** A step's check failed: the reason says what was expected and what came, and holds no credential. */
export class StepFailed extends Error {}

/** An answer that is not JSON, such as a platform's own error page. */
export class NotJson extends StepFailed {
  readonly status: number;

  constructor(operation: string, status: number) {
    super(`the answer to ${operation} is not JSON (status ${status})`);
    this.status = status;
  }
}

/** A schema the route's answer parses by: the core's exported answer schemas have this shape. */
export type AnswerSchema<T> = {
  readonly safeParse: (value: unknown) => { readonly success: true; readonly data: T } | { readonly success: false };
};

export function errorCode(body: unknown): string | undefined {
  const code = fieldOf(fieldOf(body, "error"), "code");
  return typeof code === "string" ? code : undefined;
}

/** Whether the refusal tells its session to stop. */
export function stopOf(body: unknown): unknown {
  return fieldOf(fieldOf(body, "error"), "stop");
}

export function fieldOf(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined;
}

/** An answer as a record and a reason name it: its status, and its error code when it has one. */
export function describe(answer: Pick<Answer, "status" | "body">): string {
  const code = errorCode(answer.body);
  return code === undefined ? `${answer.status}` : `${answer.status} ${code}`;
}

/** The answer's result, which must parse by the route's own answer schema; anything else fails the step. */
export function resultOf<T>(answer: Pick<Answer, "status" | "body">, schema: AnswerSchema<T>): T {
  if (answer.status !== 200 || !Object.hasOwn(Object(answer.body), "result")) {
    throw new StepFailed(`expected 200 with a result, got ${describe(answer)}`);
  }
  const parsed = schema.safeParse(fieldOf(answer.body, "result"));
  if (!parsed.success) throw new StepFailed("the result does not have the route's shape");
  return parsed.data;
}

export function check(condition: boolean, reason: string): void {
  if (!condition) throw new StepFailed(reason);
}

/**
 * Why a step failed, as a record says it: a check's own reason, or the
 * error's name and message and its cause's code. The cause's message is left
 * out: Node's `fetch` names the host and address there.
 */
export function reasonOf(error: unknown): string {
  if (error instanceof StepFailed) return error.message;
  if (!(error instanceof Error)) return String(error);
  const code = error.cause instanceof Error ? fieldOf(error.cause, "code") : undefined;
  return `${error.name}: ${error.message}${typeof code === "string" ? ` (${code})` : ""}`;
}

/** A reason with the base URL's host taken out, since a platform's error message can name it, which names the deployment. */
export function withoutHost(reason: string, base: URL): string {
  return [base.host, base.hostname].reduce((text, host) => text.replaceAll(host, "<host>"), reason);
}
