import { faultResponse, logFault, logNotice, unavailableResponse } from "../host-answer/host-answer.ts";
import { readBody } from "../request-body/request-body.ts";

/** What the Worker needs of a workspace's object: its `fetch`, through a stub. */
export interface ObjectStub {
  fetch(request: Request): Promise<Response>;
}

/**
 * What to do after a stub's `fetch` threw: ask a new stub once more, or
 * answer. Only an error the platform marks `retryable` is asked again, and
 * never one it also marks `overloaded`, since asking again adds to the load
 * that caused it. The marks are the properties the platform documents on the
 * error it throws; its message is never read.
 */
export function afterThrow(error: unknown): "ask_again" | "answer" {
  if (typeof error !== "object" || error === null) return "answer";
  if (!("retryable" in error) || error.retryable !== true) return "answer";
  if ("overloaded" in error && error.overloaded === true) return "answer";
  return "ask_again";
}

/**
 * Passes a request to the workspace's object and returns its answer.
 *
 * The body is read first, no further than the core would read it, so the
 * request can be sent whole a second time: a stream is read once. Each try
 * sends a request built afresh from those bytes, with the caller's `signal`,
 * so a caller going away still reaches the object on either try.
 *
 * When the stub throws an error the platform marks as safe to retry (see
 * {@link afterThrow}), such as the reset that cuts a held receive off when a
 * deploy's new code reaches the object, the request is sent once more
 * through a new stub, since the platform may leave a stub that threw broken.
 * That is logged as a notice, not a fault. If the second try throws as well,
 * the answer is 503 `host_unavailable` with `Retry-After`, logged as a notice
 * too. Any other throw, at either try, is a fault: logged as one and
 * answered 500. A caller that went away before the first try threw is not
 * asked for again. Every command is safe to send again under its command id,
 * and a receive asked again hands over what is still outstanding, so a
 * handover a cut-off call recorded stays recorded and is handed over again.
 */
export async function callObject(given: {
  readonly request: Request;
  /** Where the object is to be asked: the request's URL with its path starting at `/v1`. */
  readonly url: URL;
  /** A new stub for the workspace's object, made for each try. */
  readonly stub: () => ObjectStub;
}): Promise<Response> {
  const { request, url, stub } = given;
  const operation = operationOf(url);
  let body: Uint8Array | null;
  try {
    body = await readBody(request);
  } catch (error) {
    logFault("the Worker", error);
    return faultResponse();
  }
  const { method, signal } = request;
  // The body sent may be shorter than the one given, cut at the core's bound
  // and a byte, so its length is left for the runtime to set.
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  const ask = (): Promise<Response> =>
    stub().fetch(new Request(url, { method, headers, signal, body: body === null ? null : body.slice() }));
  try {
    return await ask();
  } catch (first) {
    if (afterThrow(first) === "answer") {
      logFault("the Worker", first);
      return faultResponse();
    }
    // A caller already gone hears nothing, and a try with its aborted signal
    // would only throw again.
    if (signal.aborted) {
      logNotice(`the workspace's object was cut off during ${operation}, after its caller went away`, first);
      return unavailableResponse();
    }
    logNotice(`the workspace's object was cut off during ${operation}; asking it once more`, first);
    try {
      return await ask();
    } catch (second) {
      if (afterThrow(second) === "answer") {
        logFault("the Worker", second);
        return faultResponse();
      }
      logNotice(`the workspace's object was cut off again during ${operation}; answered 503`, second);
      return unavailableResponse();
    }
  }
}

// The operation's name for a log line, from the path the Worker passes on,
// only when it is one an operation could have: the rest of a path is the
// caller's text, which the log does not repeat.
function operationOf(url: URL): string {
  const name = url.pathname.slice("/v1/".length);
  return /^[a-z_]{1,64}$/.test(name) ? name : "a request to no operation";
}
