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
 * Logs a fault for the deployment's operator: where it was met, and the
 * error's name, message and stack, or only the type of a thrown value that
 * is not an `Error`. Never the request: its headers carry credentials. No
 * message the host or the core throws holds a secret's value, and a `Secret`
 * prints as "redacted" if one ever were passed.
 */
export function logFault(where: string, error: unknown): void {
  const detail =
    error instanceof Error
      ? { name: error.name, message: error.message, stack: error.stack }
      : { thrown: typeof error };
  console.error(`Politburo: a fault in ${where}`, JSON.stringify(detail));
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
