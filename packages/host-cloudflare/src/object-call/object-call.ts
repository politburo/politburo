import { faultResponse, logFault, logNotice, unavailableResponse } from "../host-answer/host-answer.ts";
import {
  COLLECTION_LEFT_HEADER,
  HOLD_BODY_HEADER,
  HOLD_FOR_HEADER,
  HOLD_HEADER,
  type HoldEnd,
  holdFor,
  markForHold,
  waitOnSocket,
} from "../receive-hold/receive-hold.ts";
import { readBody } from "../request-body/request-body.ts";
import { WAIT_SPENT_HEADER } from "../wait-spent/wait-spent.ts";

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
 * too. The second try tells the object, in `WAIT_SPENT_HEADER`, how many
 * milliseconds have gone since this call was first taken, so a receive held
 * again waits only what is left of the wait its caller asked for, and not
 * the whole wait again, after which its caller would have gone. The header
 * is removed from the caller's request, so only the Worker sets it, and
 * only on the second try. Any other throw, at either try, is a fault:
 * logged as one and answered 500. A caller that went away before the first
 * try threw is not asked for again. Every command is safe to send again under its command id,
 * and a receive asked again gives the mail after its cursor again, a page at
 * most, done mail included, so a handover a cut-off call recorded stays recorded and the
 * delivery is given again, with no second handover recorded for the same
 * session (#417).
 */
export async function callObject(given: {
  readonly request: Request;
  /** Where the object is to be asked: the request's URL with its path starting at `/v1`. */
  readonly url: URL;
  /** A new stub for the workspace's object, made for each try. */
  readonly stub: () => ObjectStub;
  /** The platform's clock, in milliseconds; it moves across the awaited calls to the object. */
  readonly now: () => number;
}): Promise<Response> {
  const { request, url, stub, now } = given;
  const taken = now();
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
  // Only the Worker may say how much of a wait has gone, or mark a receive to hold.
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  headers.delete(WAIT_SPENT_HEADER);
  headers.delete(HOLD_HEADER);
  headers.delete(HOLD_BODY_HEADER);
  headers.delete(COLLECTION_LEFT_HEADER);
  headers.delete(HOLD_FOR_HEADER);
  headers.delete("upgrade");
  const holdable = method === "POST" && url.pathname === RECEIVE_PATH;
  // A marked ask goes as a GET, its body in a header, since the platform
  // sends a request for a WebSocket so.
  const ask = (sent: Headers, marked: boolean): Promise<Response> =>
    stub().fetch(
      marked
        ? new Request(url, { method: "GET", headers: sent, signal })
        : new Request(url, { method, headers: sent, signal, body: body === null ? null : body.slice() }),
    );
  // Each try is marked as one the object may hold, but the last ask after a
  // hold's end, which is served once, as the hold's last ask was in memory.
  let mark = holdable;
  let askedAgain = false;
  // A cut-off, a throw the platform marks retryable or a held socket closed
  // from the object's side, is asked again once, marked, with the time spent.
  const afterCutOff = (cause: unknown): Response | undefined => {
    if (signal.aborted) {
      logNotice({
        where: "the Worker",
        what: `the workspace's object was cut off during ${operation}, after its caller went away`,
        error: cause,
        ending: "points_to_readme",
      });
      return unavailableResponse();
    }
    if (askedAgain) {
      logNotice({
        where: "the Worker",
        what: `the workspace's object was cut off again during ${operation}; answered 503`,
        error: cause,
        ending: "points_to_readme",
      });
      return unavailableResponse();
    }
    logNotice({
      where: "the Worker",
      what: `the workspace's object was cut off during ${operation}; asking it once more`,
      error: cause,
      ending: "plain",
    });
    // A cut-off can follow a commit. With no reply to vouch for the
    // balance, retry the read but reserve no further returns.
    if (holdable) headers.set(COLLECTION_LEFT_HEADER, "0");
    askedAgain = true;
    mark = holdable;
    return undefined;
  };
  const headersToSend = (): Headers => {
    const sent = new Headers(headers);
    // A clock that went back counts as nothing gone, never as time added.
    if (askedAgain) sent.set(WAIT_SPENT_HEADER, String(Math.max(0, now() - taken)));
    return sent;
  };
  for (;;) {
    const sent = headersToSend();
    const marked = mark && markForHold(sent, body);
    let response: Response;
    try {
      response = await ask(sent, marked);
      // An object still on code that cannot hold over a socket, as one may
      // be for minutes after a deploy, sees the marked ask as the GET it is
      // and answers 405: it is asked once more as the caller asked.
      if (marked && response.status === 405) {
        await response.body?.cancel();
        response = await ask(headersToSend(), false);
      }
    } catch (error) {
      if (afterThrow(error) === "answer") {
        logFault("the Worker", error);
        return faultResponse();
      }
      const answer = afterCutOff(error);
      if (answer !== undefined) return answer;
      continue;
    }
    const socket = response.status === 101 ? response.webSocket : null;
    if (socket === null) return response;
    // A throw here is a bug in the object's answer or the platform's socket,
    // answered as any other fault, with JSON and a line in the log (#481).
    let end: HoldEnd;
    try {
      end = await waitOnSocket(socket, { limit: holdFor(response.headers), signal });
    } catch (error) {
      logFault("the Worker", error);
      return faultResponse();
    }
    if (end === "abandoned") return unavailableResponse();
    // Asked again no more than an `overloaded` throw is, which adds to the load (#481).
    if (end === "overloaded") {
      logFault("the Worker", new Error("the held receive's socket was closed as overloaded"));
      return faultResponse();
    }
    if (end === "cut_off") {
      const answer = afterCutOff(new Error("the held receive's socket was closed from the object's side"));
      if (answer !== undefined) return answer;
      continue;
    }
    const left = response.headers.get(COLLECTION_LEFT_HEADER);
    if (left !== null) headers.set(COLLECTION_LEFT_HEADER, left);
    mark = false;
  }
}

// The receive's path, the one operation whose answer may carry a wait, and
// so the only one the Worker marks for a hold.
const RECEIVE_PATH = "/v1/receive";

// The operation's name for a log line, from the path the Worker passes on,
// only when it is one an operation could have: the rest of a path is the
// caller's text, which the log does not repeat.
function operationOf(url: URL): string {
  const name = url.pathname.slice("/v1/".length);
  return /^[a-z_]{1,64}$/.test(name) ? name : "a request to no operation";
}
