import { REQUEST_BODY_MAX_BYTES } from "@politburo/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FAULT_POINTER } from "../host-answer/host-answer.ts";
import {
  COLLECTION_LEFT_HEADER,
  HOLD_BODY_HEADER,
  HOLD_FOR_HEADER,
  HOLD_HEADER,
  HOLD_OVER_SOCKET,
  OVERLOADED_CLOSE,
} from "../receive-hold/receive-hold.ts";
import { WAIT_SPENT_HEADER } from "../wait-spent/wait-spent.ts";
import { afterThrow, callObject, type ObjectStub } from "./object-call.ts";

// The Worker's call to a workspace's object, with stubs of the test's own: the
// platform's marks on a thrown error cannot be made by the local runtime, whose
// reset of an object throws an error without them, so each test here throws
// what the platform documents. A reset of a real object through this call is
// tested with the held receive, in receive-hold/held-receive.test.ts.

const ORIGIN = "https://politburo.invalid";
const RESET = "Durable Object reset because its code was updated.";

/** An error as a stub throws it, with the marks given. */
function thrown(marks: Readonly<Record<string, unknown>>, message = RESET): Error {
  return Object.assign(new Error(message), marks);
}

type Seen = {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
};

/**
 * Stubs that answer in turn: each try makes a new stub, which throws the
 * error given for its try or answers 200. Each request a stub is sent is kept.
 */
function stubs(throws: readonly unknown[]) {
  const seen: Seen[] = [];
  const signals: AbortSignal[] = [];
  let made = 0;
  return {
    seen,
    signals,
    made: (): number => made,
    stub: (): ObjectStub => {
      made += 1;
      const thrownHere = made <= throws.length ? { error: throws[made - 1] } : undefined;
      return {
        fetch: async (request) => {
          signals.push(request.signal);
          seen.push({
            url: request.url,
            method: request.method,
            headers: Object.fromEntries(request.headers),
            body: new Uint8Array(await request.arrayBuffer()),
          });
          if (thrownHere !== undefined) throw thrownHere.error;
          return Response.json({ result: { answered: made } });
        },
      };
    },
  };
}

function receiveRequest(init: { readonly body?: BodyInit; readonly signal?: AbortSignal } = {}): Request {
  return new Request(`${ORIGIN}/w/reset-alpha/v1/receive`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer not-a-real-token" },
    body: init.body ?? JSON.stringify({ topology: "build", after: 3, wait: 50_000 }),
    ...(init.signal === undefined ? {} : { signal: init.signal }),
  });
}

const URL_TO_OBJECT = new URL(`${ORIGIN}/v1/receive`);

/** A clock that does not move, for the tests that are not about the time spent. */
const still = (): number => 0;

async function answerOf(response: Response) {
  return { status: response.status, retryAfter: response.headers.get("retry-after"), body: await response.json() };
}

function spies() {
  return {
    notices: vi.spyOn(console, "info").mockImplementation(() => {}),
    faults: vi.spyOn(console, "error").mockImplementation(() => {}),
  };
}

afterEach(() => vi.restoreAllMocks());

describe("what follows a stub's throw", () => {
  it("is to ask again for an error the platform marks retryable", () => {
    expect(afterThrow(thrown({ retryable: true }))).toBe("ask_again");
    expect(afterThrow(thrown({ retryable: true, overloaded: false, remote: true }))).toBe("ask_again");
  });

  it("is to answer for an overload, even one marked retryable", () => {
    expect(afterThrow(thrown({ retryable: true, overloaded: true }))).toBe("answer");
    expect(afterThrow(thrown({ overloaded: true }))).toBe("answer");
  });

  it("is to answer for an error with no mark, whatever its message says", () => {
    expect(afterThrow(new Error(RESET))).toBe("answer");
    expect(afterThrow(thrown({ remote: true }))).toBe("answer");
    expect(afterThrow(thrown({ retryable: false }))).toBe("answer");
  });

  it("is to answer for a mark that is not the value true, or a thrown value that is not an object", () => {
    expect(afterThrow(thrown({ retryable: "true" }))).toBe("answer");
    expect(afterThrow(thrown({ retryable: 1 }))).toBe("answer");
    expect(afterThrow({ retryable: true })).toBe("ask_again");
    expect(afterThrow("retryable")).toBe("answer");
    expect(afterThrow(null)).toBe("answer");
    expect(afterThrow(undefined)).toBe("answer");
  });
});

describe("the Worker's call to the object", () => {
  it("asks a new stub once more after a retryable throw, sends the request whole and marked again, and returns that answer", async () => {
    const { notices, faults } = spies();
    const tries = stubs([thrown({ retryable: true })]);
    const body = JSON.stringify({ topology: "build", after: 3, wait: 50_000 });

    const request = receiveRequest({ body });
    request.headers.set(COLLECTION_LEFT_HEADER, "9");
    const answer = await answerOf(await callObject({ request, url: URL_TO_OBJECT, stub: tries.stub, now: still }));

    expect(answer).toEqual({ status: 200, retryAfter: null, body: { result: { answered: 2 } } });
    expect(tries.made()).toBe(2);
    // A receive is marked as one the object may hold, so its body goes in a header.
    const expected: Seen = {
      url: URL_TO_OBJECT.href,
      method: "GET",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer not-a-real-token",
        [HOLD_HEADER]: HOLD_OVER_SOCKET,
        [HOLD_BODY_HEADER]: btoa(body),
        upgrade: "websocket",
      },
      body: new Uint8Array(),
    };
    expect(tries.seen).toEqual([
      expected,
      { ...expected, headers: { ...expected.headers, [WAIT_SPENT_HEADER]: "0", [COLLECTION_LEFT_HEADER]: "0" } },
    ]);
    expect(notices).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(notices.mock.calls)).toContain("receive");
    expect(JSON.stringify(notices.mock.calls)).toContain(RESET);
    expect(JSON.stringify(notices.mock.calls)).not.toContain("not-a-real-token");
    expect(faults).not.toHaveBeenCalled();
  });

  it("asks once more as the caller asked when an object still on older code answers the marked ask 405", async () => {
    // An object from before holds over a socket serves only the request as
    // the caller sent it, so the marked ask reaches its core as a GET.
    const seen: { readonly method: string; readonly marked: boolean; readonly body: string }[] = [];
    const older: ObjectStub = {
      fetch: async (request) => {
        seen.push({ method: request.method, marked: request.headers.has(HOLD_HEADER), body: await request.text() });
        if (request.method !== "POST") return Response.json({ error: { code: "method_not_allowed" } }, { status: 405 });
        return Response.json({ result: { messages: [] } });
      },
    };
    const body = JSON.stringify({ topology: "build", after: 3, wait: 50_000 });

    const answer = await answerOf(
      await callObject({ request: receiveRequest({ body }), url: URL_TO_OBJECT, stub: () => older, now: still }),
    );

    expect(answer).toEqual({ status: 200, retryAfter: null, body: { result: { messages: [] } } });
    expect(seen).toEqual([
      { method: "GET", marked: true, body: "" },
      { method: "POST", marked: false, body },
    ]);
  });

  it("sends a 405 to an ask it did not mark as it is, asking once", async () => {
    let made = 0;
    const refusing: ObjectStub = {
      fetch: async () => {
        made += 1;
        return Response.json({ error: { code: "method_not_allowed" } }, { status: 405 });
      },
    };

    const answer = await callObject({
      request: new Request(`${ORIGIN}/w/reset-alpha/v1/receive`, { method: "PUT", body: "{}" }),
      url: URL_TO_OBJECT,
      stub: () => refusing,
      now: still,
    });

    expect([answer.status, made]).toEqual([405, 1]);
  });

  it("asks once only when nothing throws", async () => {
    const { notices } = spies();
    const tries = stubs([]);

    const answer = await answerOf(
      await callObject({ request: receiveRequest(), url: URL_TO_OBJECT, stub: tries.stub, now: still }),
    );

    expect(answer.body).toEqual({ result: { answered: 1 } });
    expect(tries.made()).toBe(1);
    expect(notices).not.toHaveBeenCalled();
  });

  it("sends a body past the core's bound again as the core's bound and one byte, which the core refuses", async () => {
    spies();
    const tries = stubs([thrown({ retryable: true })]);

    await callObject({
      request: receiveRequest({ body: new Uint8Array(REQUEST_BODY_MAX_BYTES + 100).fill(0x20) }),
      url: URL_TO_OBJECT,
      stub: tries.stub,
      now: still,
    });

    expect(tries.seen.map(({ body }) => body.byteLength)).toEqual([
      REQUEST_BODY_MAX_BYTES + 1,
      REQUEST_BODY_MAX_BYTES + 1,
    ]);
  });

  it("leaves out the caller's Content-Length, which a body cut at the bound no longer has", async () => {
    spies();
    const tries = stubs([thrown({ retryable: true })]);
    const size = REQUEST_BODY_MAX_BYTES + 100;
    const request = new Request(`${ORIGIN}/w/reset-alpha/v1/apply_topology`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(size) },
      body: new Uint8Array(size).fill(0x20),
    });
    expect(request.headers.get("content-length")).toBe(String(size));

    await callObject({ request, url: new URL(`${ORIGIN}/v1/apply_topology`), stub: tries.stub, now: still });

    expect(tries.seen.map(({ headers }) => headers)).toEqual([
      { "content-type": "application/json" },
      { "content-type": "application/json", [WAIT_SPENT_HEADER]: "0" },
    ]);
  });

  it("does not ask again for a caller that went away before the first try threw, and logs no fault", async () => {
    const { notices, faults } = spies();
    const going = new AbortController();
    let made = 0;
    const stub = (): ObjectStub => {
      made += 1;
      return {
        fetch: async () => {
          going.abort();
          throw thrown({ retryable: true });
        },
      };
    };

    const answer = await answerOf(
      await callObject({ request: receiveRequest({ signal: going.signal }), url: URL_TO_OBJECT, stub, now: still }),
    );

    expect(answer.status).toBe(503);
    expect(made).toBe(1);
    expect(notices).toHaveBeenCalledTimes(1);
    expect(notices.mock.calls[0]?.at(-1)).toBe(FAULT_POINTER);
    expect(faults).not.toHaveBeenCalled();
  });

  it("passes the caller's signal to both tries, so a caller going away reaches the object either time", async () => {
    spies();
    const going = new AbortController();
    const tries = stubs([thrown({ retryable: true })]);

    await callObject({
      request: receiveRequest({ signal: going.signal }),
      url: URL_TO_OBJECT,
      stub: tries.stub,
      now: still,
    });
    going.abort();

    expect(tries.signals.map((signal) => signal.aborted)).toEqual([true, true]);
  });

  it("answers 503 host_unavailable with Retry-After, no stop, when the second try is cut off too, logged as notices", async () => {
    const { notices, faults } = spies();
    const tries = stubs([thrown({ retryable: true }), thrown({ retryable: true })]);

    const answer = await answerOf(
      await callObject({ request: receiveRequest(), url: URL_TO_OBJECT, stub: tries.stub, now: still }),
    );

    expect(answer).toEqual({ status: 503, retryAfter: "1", body: { error: { code: "host_unavailable" } } });
    expect(tries.made()).toBe(2);
    expect(notices).toHaveBeenCalledTimes(2);
    // Only the line that says the call was answered 503 points to the README:
    // the first try's notice is followed by a second try that may succeed.
    expect(notices.mock.calls[0]?.at(-1)).not.toBe(FAULT_POINTER);
    expect(notices.mock.calls[1]?.at(-1)).toBe(FAULT_POINTER);
    expect(faults).not.toHaveBeenCalled();
  });

  it("does not ask again after an overload, and answers it as a fault", async () => {
    const { notices, faults } = spies();
    const tries = stubs([thrown({ retryable: true, overloaded: true }, "Durable Object is overloaded.")]);

    const answer = await answerOf(
      await callObject({ request: receiveRequest(), url: URL_TO_OBJECT, stub: tries.stub, now: still }),
    );

    expect(answer).toEqual({ status: 500, retryAfter: null, body: { error: { code: "fault" } } });
    expect(tries.made()).toBe(1);
    expect(notices).not.toHaveBeenCalled();
    expect(faults).toHaveBeenCalledTimes(1);
    expect(faults.mock.calls[0]?.at(0)).toBe("Politburo: a fault in the Worker");
    expect(faults.mock.calls[0]?.at(-1)).toBe(FAULT_POINTER);
    expect(JSON.stringify(faults.mock.calls)).toContain('\\"overloaded\\":true');
  });

  it("does not ask again after a throw with no mark, and answers it as a fault", async () => {
    const { notices, faults } = spies();
    const tries = stubs([new Error(RESET)]);

    const answer = await answerOf(
      await callObject({ request: receiveRequest(), url: URL_TO_OBJECT, stub: tries.stub, now: still }),
    );

    expect(answer).toEqual({ status: 500, retryAfter: null, body: { error: { code: "fault" } } });
    expect(tries.made()).toBe(1);
    expect(notices).not.toHaveBeenCalled();
    expect(faults).toHaveBeenCalledTimes(1);
  });

  it("answers a fault when the second try throws without the mark", async () => {
    const { notices, faults } = spies();
    const tries = stubs([thrown({ retryable: true }), thrown({ retryable: true, overloaded: true })]);

    const answer = await answerOf(
      await callObject({ request: receiveRequest(), url: URL_TO_OBJECT, stub: tries.stub, now: still }),
    );

    expect(answer).toEqual({ status: 500, retryAfter: null, body: { error: { code: "fault" } } });
    expect(tries.made()).toBe(2);
    expect(notices).toHaveBeenCalledTimes(1);
    expect(faults).toHaveBeenCalledTimes(1);
  });

  it("names no operation in its notice for a path that is not one an operation could have", async () => {
    const { notices } = spies();
    const tries = stubs([thrown({ retryable: true })]);

    await callObject({
      request: receiveRequest(),
      url: new URL(`${ORIGIN}/v1/Not-An-Operation-SECRETISH`),
      stub: tries.stub,
      now: still,
    });

    expect(JSON.stringify(notices.mock.calls)).not.toContain("SECRETISH");
    expect(JSON.stringify(notices.mock.calls)).toContain("a request to no operation");
  });
});

describe("a hold the object answers with a socket (#481)", () => {
  /**
   * Stubs whose every try answers 101 with a new socket, its hold header set
   * to `holdFor`, or left out when it is undefined; `then` runs on the
   * object's end once the Worker has its answer.
   */
  function holding(holdFor: string | undefined, then: (objectEnd: WebSocket) => void) {
    let made = 0;
    return {
      made: (): number => made,
      stub: (): ObjectStub => ({
        fetch: async () => {
          made += 1;
          const [workerEnd, objectEnd] = Object.values(new WebSocketPair());
          if (workerEnd === undefined || objectEnd === undefined) throw new Error("The pair has no two ends");
          objectEnd.accept();
          setTimeout(() => then(objectEnd), 0);
          return new Response(null, {
            status: 101,
            webSocket: workerEnd,
            headers: holdFor === undefined ? {} : { [HOLD_FOR_HEADER]: holdFor },
          });
        },
      }),
    };
  }

  it("answers a fault as JSON, logged, when the object's hold names no whole milliseconds", async () => {
    const { notices, faults } = spies();
    const tries = holding("soon", () => {});

    const answer = await answerOf(
      await callObject({ request: receiveRequest(), url: URL_TO_OBJECT, stub: tries.stub, now: still }),
    );

    expect(answer).toEqual({ status: 500, retryAfter: null, body: { error: { code: "fault" } } });
    expect(tries.made()).toBe(1);
    expect(notices).not.toHaveBeenCalled();
    expect(faults).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(faults.mock.calls)).toContain(HOLD_FOR_HEADER);
  });

  it("answers a fault as JSON, logged, when the platform's socket throws as the Worker waits on it", async () => {
    const { faults } = spies();
    const accept = vi.spyOn(WebSocket.prototype, "accept").mockImplementationOnce(() => {});
    const tries = holding("1000", () => {});
    // The object's end takes the one quiet accept; the Worker's throws.
    accept.mockImplementationOnce(() => {
      throw new Error("the socket could not be accepted");
    });

    const answer = await answerOf(
      await callObject({ request: receiveRequest(), url: URL_TO_OBJECT, stub: tries.stub, now: still }),
    );

    expect(answer).toEqual({ status: 500, retryAfter: null, body: { error: { code: "fault" } } });
    expect(tries.made()).toBe(1);
    expect(JSON.stringify(faults.mock.calls)).toContain("the socket could not be accepted");
  });

  it("does not ask again when the object closes the socket as overloaded, and answers it as a fault", async () => {
    const { notices, faults } = spies();
    const tries = holding("60000", (objectEnd) => objectEnd.close(OVERLOADED_CLOSE, "overloaded"));

    const answer = await answerOf(
      await callObject({ request: receiveRequest(), url: URL_TO_OBJECT, stub: tries.stub, now: still }),
    );

    expect(answer).toEqual({ status: 500, retryAfter: null, body: { error: { code: "fault" } } });
    expect(tries.made()).toBe(1);
    expect(notices).not.toHaveBeenCalled();
    expect(faults).toHaveBeenCalledTimes(1);
  });

  it("asks once more when the object closes the socket with any other code, as a cut-off", async () => {
    const { notices } = spies();
    const tries = holding("60000", (objectEnd) => objectEnd.close(1011, "reset"));

    const answer = await answerOf(
      await callObject({ request: receiveRequest(), url: URL_TO_OBJECT, stub: tries.stub, now: still }),
    );

    expect(answer.status).toBe(503);
    expect(tries.made()).toBe(2);
    expect(notices).toHaveBeenCalledTimes(2);
  });
});

describe("the time spent, told to the object on the second try", () => {
  /**
   * A clock the stubs move: each try's stub sets it to the time given for
   * its try before it answers or throws, as the platform's clock moves across
   * the awaited call to the object.
   */
  function timed(given: {
    readonly taken: number;
    readonly tries: readonly number[];
    readonly throws: readonly unknown[];
  }) {
    let time = given.taken;
    const tries = stubs(given.throws);
    const stub = (): ObjectStub => {
      const at = given.tries[tries.made()];
      const made = tries.stub();
      return {
        fetch: (request) => {
          if (at !== undefined) time = at;
          return made.fetch(request);
        },
      };
    };
    return { tries, stub, now: (): number => time };
  }

  function spentOf(seen: readonly Seen[]): readonly (string | undefined)[] {
    return seen.map(({ headers }) => headers[WAIT_SPENT_HEADER]);
  }

  it("is the milliseconds since the Worker took the call, and the first try says nothing", async () => {
    spies();
    const { tries, stub, now } = timed({ taken: 1_000, tries: [42_000], throws: [thrown({ retryable: true })] });

    await callObject({ request: receiveRequest(), url: URL_TO_OBJECT, stub, now });

    expect(spentOf(tries.seen)).toEqual([undefined, "41000"]);
  });

  it("drops a value the caller sent, on both tries, so no caller can lengthen or shorten a hold", async () => {
    spies();
    const { tries, stub, now } = timed({ taken: 1_000, tries: [42_000], throws: [thrown({ retryable: true })] });
    const request = receiveRequest();
    request.headers.set(WAIT_SPENT_HEADER, "0");
    const answered = timed({ taken: 1_000, tries: [], throws: [] });
    const once = receiveRequest();
    once.headers.set(WAIT_SPENT_HEADER, "300000");

    await callObject({ request, url: URL_TO_OBJECT, stub, now });
    await callObject({ request: once, url: URL_TO_OBJECT, stub: answered.stub, now: answered.now });

    expect(spentOf(tries.seen)).toEqual([undefined, "41000"]);
    expect(spentOf(answered.tries.seen)).toEqual([undefined]);
  });

  it("is nothing when the clock went back, never time added", async () => {
    spies();
    const { tries, stub, now } = timed({ taken: 5_000, tries: [4_000], throws: [thrown({ retryable: true })] });

    await callObject({ request: receiveRequest(), url: URL_TO_OBJECT, stub, now });

    expect(spentOf(tries.seen)).toEqual([undefined, "0"]);
  });
});
