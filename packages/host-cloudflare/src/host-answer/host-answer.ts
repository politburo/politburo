/**
 * The answer to a fault: 500, with a body that is the same for every fault,
 * so nothing of what went wrong, and no value a fault's message might hold,
 * reaches the caller. The code sits in the core's error envelope, so a client
 * reads it as it reads a refusal.
 */
export function faultResponse(): Response {
  return new Response(JSON.stringify({ error: { code: "fault" } }), {
    status: 500,
    headers: { "content-type": "application/json" },
  });
}

/**
 * The answer when the workspace's object was cut off by the platform twice
 * in one request, as a reset does, or the deployment's directory could not
 * answer a person's request: 503 `host_unavailable`, with
 * `Retry-After: 1`. It is the host's code, as `fault` is, in the core's
 * error envelope, and like `fault` it carries no `stop`: asking again a
 * moment later is what the caller should do.
 */
export function unavailableResponse(): Response {
  return new Response(JSON.stringify({ error: { code: "host_unavailable" } }), {
    status: 503,
    headers: { "content-type": "application/json", "retry-after": "1" },
  });
}

/**
 * The sentence that ends every fault line, the same whatever the fault.
 * A platform's limit and a bug reach the host alike, with no mark to tell
 * them apart (issue #222), so the line never claims a cause: it points the
 * person who runs the host at the README's section on what to check when
 * every call fails.
 */
export const FAULT_POINTER =
  "If every call fails like this, see 'When every call fails' in Politburo's README: https://github.com/politburo/politburo#when-every-call-fails";

/**
 * Logs a fault for the deployment's operator: where it was met, and the
 * error's name, message and stack, or only the type of a thrown value that
 * is not an `Error`, with the marks the platform documents on an error a
 * stub throws, when it has them, and the same of its `cause`, when it has
 * one, up to `CAUSES_LOGGED` deep, and then `FAULT_POINTER`. Never the
 * request: its headers carry credentials. No message the host or the core
 * throws holds a secret's value, and a `Secret` prints as "redacted" if one
 * ever were passed.
 */
export function logFault(where: string, error: unknown): void {
  console.error(`Politburo: a fault in ${where}`, JSON.stringify(detailOf(error, "with_stack")), FAULT_POINTER);
}

/**
 * Logs, as a notice rather than a fault, something the platform did that the
 * host answered as it should: what happened, and the error's name, message
 * and marks, without its stack. Never the request. A notice of a call the
 * host answered 503 ends with `FAULT_POINTER` too, since a platform that
 * refuses every call with the mark that asks for a retry is answered so on
 * every call.
 */
export function logNotice(notice: {
  /** Where it was met: the Worker, or the workspace's object for its own calls. */
  readonly where: "the Worker" | "the workspace object";
  readonly what: string;
  readonly error: unknown;
  readonly ending: "points_to_readme" | "plain";
}): void {
  const { where, what, error, ending } = notice;
  const detail = JSON.stringify(detailOf(error, "without_stack"));
  if (ending === "points_to_readme") console.info(`Politburo: a notice from ${where}: ${what}`, detail, FAULT_POINTER);
  else console.info(`Politburo: a notice from ${where}: ${what}`, detail);
}

// The marks the platform documents on an error a Durable Object's stub throws.
const MARKS = ["retryable", "overloaded", "remote"] as const;

// How many causes deep a line follows an error's `cause`, which can name the
// error itself or form a longer cycle.
const CAUSES_LOGGED = 4;

function detailOf(
  error: unknown,
  stack: "with_stack" | "without_stack",
  causes: number = CAUSES_LOGGED,
): Readonly<Record<string, unknown>> {
  if (!(error instanceof Error)) return { thrown: typeof error };
  const marks = Object.fromEntries(
    MARKS.flatMap((mark) => {
      const value: unknown = Reflect.get(error, mark);
      return typeof value === "boolean" ? [[mark, value]] : [];
    }),
  );
  return {
    name: error.name,
    message: error.message,
    ...(stack === "with_stack" ? { stack: error.stack } : {}),
    ...marks,
    // The platform's log records no cause, and an error that wraps another,
    // as the core's due-work runner does for a host part's fault (#330), would
    // otherwise hide the stack and marks of the error it wraps.
    ...(error.cause === undefined || causes === 0 ? {} : { cause: detailOf(error.cause, stack, causes - 1) }),
  };
}

/**
 * The answer to a path that names no workspace's operation, and to a request
 * from anyone but a person to a workspace never opened: 404 `route_unknown`,
 * the code the core gives a path that names no operation.
 */
export function routeUnknown(): Response {
  return new Response(JSON.stringify({ error: { code: "route_unknown" } }), {
    status: 404,
    headers: { "content-type": "application/json" },
  });
}

/**
 * A claim's refusal, answered before the core decides (#470 part 5):
 * `workspace_allowance_reached`, 403, for a person who has made as many
 * workspaces as their number allows, and `workspace_name_taken`, 409, for a
 * name another holds.
 */
export function claimRefused(code: "allowance_reached" | "name_taken"): Response {
  const answer =
    code === "allowance_reached"
      ? { code: "workspace_allowance_reached", status: 403 }
      : { code: "workspace_name_taken", status: 409 };
  return new Response(JSON.stringify({ error: { code: answer.code } }), {
    status: answer.status,
    headers: { "content-type": "application/json" },
  });
}
