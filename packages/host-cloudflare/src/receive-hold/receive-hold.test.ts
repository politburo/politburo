import { duration, positionId, type Result, type Served, unreachable } from "@politburo/core";
import { describeNotifyContract } from "@politburo/core/contract/notify";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type HeldSockets,
  HOLD_BODY_HEADER,
  HOLD_BODY_MAX,
  HOLD_DEADLINE_GRACE_MS,
  HOLD_FOR_HEADER,
  HOLD_HEADER,
  HOLD_OVER_SOCKET,
  HOLDS_MAX,
  HOLDS_PER_POSITION_MAX,
  heldRequestOf,
  holdFor,
  holdReceive,
  markForHold,
  NOTICE_WORD,
  SocketHolds,
  waitOnSocket,
} from "./receive-hold.ts";

// The hold on its own, with asks the test writes, so the order of the asks,
// the limit and the cap are seen exactly. The object's sockets are the
// platform's WebSocketPair, kept by a fake of the object's state that
// accepts each as the platform would; where time matters it is Vitest's
// fake clock, since these tests run no Durable Object.

afterEach(() => {
  vi.useRealTimers();
  clock.now = 1_000_000;
});

/**
 * The object's state as the holds use it: each socket accepted, so what is
 * sent on it reaches its far end, and listed by its tags.
 */
function heldSockets(): HeldSockets {
  const held: { readonly socket: WebSocket; readonly tags: readonly string[] }[] = [];
  return {
    acceptWebSocket: (socket, tags) => {
      socket.accept();
      held.push({ socket, tags });
    },
    getWebSockets: (tag) =>
      held.filter(({ tags }) => tag === undefined || tags.includes(tag)).map(({ socket }) => socket),
    getTags: (socket) => [...(held.find((each) => each.socket === socket)?.tags ?? [])],
  };
}

/** A clock for the holds that stays where a test puts it. */
const clock = { now: 1_000_000 };
const holdsOver = (sockets: HeldSockets): SocketHolds => new SocketHolds(sockets, () => clock.now);

describeNotifyContract("the workspace object's holds", () => holdsOver(heldSockets()));

// Throwing here is a test's shortcut to a valid value; domain code checks `ok`.
function made<T>(result: Result<T, { readonly code: string }>): T {
  if (!result.ok) throw new Error(`Expected a value, got ${result.error.code}`);
  return result.value;
}

const POSITION = "position-1";

/** Takes a hold for `position` as the object would, and gives back its far end, accepted as the Worker accepts it. */
function take(holds: SocketHolds, position: string, until: number = Number.MAX_SAFE_INTEGER): WebSocket {
  const pair = new WebSocketPair();
  holds.accept(pair[1], { position, until });
  pair[0].accept();
  return pair[0];
}

/** The words that reach `socket` from now on. */
function heard(socket: WebSocket): readonly string[] {
  const words: string[] = [];
  socket.addEventListener("message", ({ data }) => {
    words.push(String(data));
  });
  return words;
}

/** Settles once every event already queued has been dispatched. */
function events(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

describe("the holds", () => {
  it("send the notice on each open socket of a position, and on no other", async () => {
    const holds = holdsOver(heldSockets());
    const [first, second, other] = [take(holds, POSITION), take(holds, POSITION), take(holds, "position-2")].map(heard);

    await holds.mailWaiting(POSITION);
    await events();

    expect([first, second, other]).toEqual([[NOTICE_WORD], [NOTICE_WORD], []]);
  });

  it("close a socket whose notice throws, log it as a notice, and still send the notice on the others", async () => {
    const sockets = heldSockets();
    const holds = holdsOver(sockets);
    const before = heard(take(holds, POSITION));
    const refusing = take(holds, POSITION);
    const after = heard(take(holds, POSITION));
    const closes: number[] = [];
    refusing.addEventListener("close", ({ code }) => {
      closes.push(code);
    });
    const objectEnd = sockets.getWebSockets(POSITION)[1];
    if (objectEnd === undefined) throw new Error("The test took no second hold");
    objectEnd.send = () => {
      throw new Error("the platform refused the send");
    };
    const notices = vi.spyOn(console, "info").mockImplementation(() => {});

    await holds.mailWaiting(POSITION);
    await events();

    expect([before, after]).toEqual([[NOTICE_WORD], [NOTICE_WORD]]);
    expect(closes).toEqual([1011]);
    expect(holds.open(POSITION)).toBe(2);
    expect(notices).toHaveBeenCalledTimes(1);
    expect(String(notices.mock.calls[0]?.[0])).toContain("refused its notice");
  });

  it("log a socket that refuses its close after its notice threw, and go on", async () => {
    const sockets = heldSockets();
    const holds = holdsOver(sockets);
    take(holds, POSITION);
    const objectEnd = sockets.getWebSockets(POSITION)[0];
    if (objectEnd === undefined) throw new Error("The test took no hold");
    objectEnd.send = () => {
      throw new Error("the platform refused the send");
    };
    objectEnd.close = () => {
      throw new Error("the platform refused the close");
    };
    const notices = vi.spyOn(console, "info").mockImplementation(() => {});

    await expect(holds.mailWaiting(POSITION)).resolves.toBeUndefined();

    expect(notices.mock.calls.map(([text]) => String(text))).toEqual([
      expect.stringContaining("refused its notice"),
      expect.stringContaining("refused its close"),
    ]);
  });

  it("free a position's four places at their deadline, closing the sockets, and not a millisecond before (#481)", async () => {
    const holds = holdsOver(heldSockets());
    const until = clock.now + 1_000;
    const ends = [0, 1, 2, 3].map(() => take(holds, POSITION, until));
    const closes: number[] = [];
    for (const end of ends) {
      end.addEventListener("close", ({ code }) => {
        closes.push(code);
      });
    }

    clock.now = until - 1;
    expect(holds.open(POSITION)).toBe(HOLDS_PER_POSITION_MAX);
    clock.now = until;
    expect(holds.open(POSITION)).toBe(0);
    await events();

    expect(closes).toEqual([1001, 1001, 1001, 1001]);
  });

  it("pass over a socket past its deadline whose close throws, and still notify and count the others (#481)", async () => {
    const sockets = heldSockets();
    const holds = holdsOver(sockets);
    take(holds, POSITION, clock.now + 1_000);
    const healthy = heard(take(holds, POSITION));
    const [stale] = sockets.getWebSockets(POSITION);
    if (stale === undefined) throw new Error("The test took no hold");
    stale.close = () => {
      throw new Error("the platform refused the close");
    };
    const notices = vi.spyOn(console, "info").mockImplementation(() => {});
    clock.now += 1_000;

    await expect(holds.mailWaiting(POSITION)).resolves.toBeUndefined();
    await events();

    expect(healthy).toEqual([NOTICE_WORD]);
    expect([holds.open(), holds.open(POSITION)]).toEqual([1, 1]);
    expect(String(notices.mock.calls[0]?.[0])).toContain("past its deadline refused its close");
  });

  it("keep the place of a socket accepted with no deadline, by code from before it, until it closes", () => {
    const sockets = heldSockets();
    const holds = holdsOver(sockets);
    const pair = new WebSocketPair();
    sockets.acceptWebSocket(pair[1], [POSITION]);

    clock.now = Number.MAX_SAFE_INTEGER;

    expect(holds.open(POSITION)).toBe(1);
  });

  it("count the open sockets, in all and for one position", () => {
    const holds = holdsOver(heldSockets());
    take(holds, POSITION);
    take(holds, POSITION);
    take(holds, "position-2");

    expect([holds.open(), holds.open(POSITION), holds.open("position-2"), holds.open("position-3")]).toEqual([
      3, 2, 1, 0,
    ]);
  });

  it("count no socket the object has closed, and send it nothing", async () => {
    const sockets = heldSockets();
    const holds = holdsOver(sockets);
    const kept = heard(take(holds, POSITION));
    const closed = heard(take(holds, POSITION));
    const [, objectEnd] = sockets.getWebSockets(POSITION);
    objectEnd?.close(1000, "the Worker ended the hold");

    await holds.mailWaiting(POSITION);
    await events();

    expect([holds.open(), holds.open(POSITION)]).toEqual([1, 1]);
    expect([kept, closed]).toEqual([[NOTICE_WORD], []]);
  });
});

describe("a held receive, in the object", () => {
  const LIMIT = 50_000;

  /** What an ask answers: mail, nothing with a wait, or a refusal. */
  type Answer = "mail" | "empty" | "refused";

  function served(answer: Answer, longest: number): Served {
    switch (answer) {
      case "mail":
        return { response: new Response("mail") };
      case "empty":
        return {
          response: new Response("empty"),
          wait: { position: made(positionId(POSITION)), longest: made(duration(longest)) },
        };
      case "refused":
        return { response: new Response("refused", { status: 401 }) };
      default:
        return unreachable(answer);
    }
  }

  function hold(
    answers: readonly Answer[],
    options: {
      readonly holds?: SocketHolds;
      readonly signal?: AbortSignal;
      readonly longest?: number;
      readonly spent?: number;
      readonly mayHold?: boolean;
      /** Run inside the ask whose number it names, as a send from another connection would while the core answers. */
      readonly during?: { readonly ask: number; readonly run: () => Promise<void> };
      /** How long each ask takes on the object's clock, in milliseconds, by its number; none takes any time unnamed. */
      readonly takes?: readonly number[];
      /** The host's limit, read as the object reads it; a function that throws stands for a mistyped setting. */
      readonly limit?: () => number;
    } = {},
  ) {
    const holds = options.holds ?? holdsOver(heldSockets());
    let count = 0;
    let limitRead = 0;
    let clock = 1_000_000;
    const response = holdReceive({
      ask: async () => {
        count += 1;
        clock += options.takes?.[count - 1] ?? 0;
        if (options.during?.ask === count) await options.during.run();
        const answer = answers[count - 1];
        if (answer === undefined) throw new Error(`Ask ${count} was not expected`);
        return served(answer, options.longest ?? 300_000);
      },
      holds,
      limit: () => {
        limitRead += 1;
        return options.limit === undefined ? LIMIT : options.limit();
      },
      spent: options.spent ?? 0,
      now: () => clock,
      mayHold: options.mayHold ?? true,
      signal: options.signal ?? new AbortController().signal,
    });
    return { response, holds, asked: () => count, limitRead: () => limitRead };
  }

  /** The answer's text, or, for one that holds, how long it says to hold. */
  async function outcome(response: Promise<Response>): Promise<string> {
    const answer = await response;
    if (answer.status !== 101) return answer.text();
    return `hold for ${answer.headers.get(HOLD_FOR_HEADER)}`;
  }

  it("throws for a mistyped limit each time it is asked, before any socket is made, so none is left open", async () => {
    const sockets = heldSockets();
    const holds = holdsOver(sockets);
    for (let ask = 0; ask < HOLDS_PER_POSITION_MAX + 2; ask += 1) {
      const { response, asked } = hold(["empty", "empty"], {
        holds,
        limit: () => {
          throw new Error("RECEIVE_HOLD_LIMIT_MS is no whole milliseconds");
        },
      });
      await expect(response).rejects.toThrow("RECEIVE_HOLD_LIMIT_MS");
      expect(asked()).toBe(1);
    }
    expect([holds.open(), sockets.getWebSockets().length]).toEqual([0, 0]);
  });

  it("keeps the hold's deadline with its socket: the host's limit and a grace past the accept", async () => {
    const sockets = heldSockets();
    const { response } = hold(["empty", "empty"], { holds: holdsOver(sockets), takes: [5, 0] });

    expect(await outcome(response)).toMatch(/^hold for /);
    const [socket] = sockets.getWebSockets(POSITION);
    if (socket === undefined) throw new Error("The hold took no socket");
    expect(sockets.getTags(socket)).toEqual([POSITION, `until:${1_000_005 + LIMIT + HOLD_DEADLINE_GRACE_MS}`]);
  });

  it("is answered at once, asked once, when the core gives no wait", async () => {
    const { response, holds, asked, limitRead } = hold(["mail"]);

    expect(await outcome(response)).toBe("mail");
    expect([asked(), holds.open(), limitRead()]).toEqual([1, 0, 0]);
  });

  it("is answered at once, asked once and without a hold, when the Worker did not mark it", async () => {
    const { response, holds, asked } = hold(["empty"], { mayHold: false });

    expect(await outcome(response)).toBe("empty");
    expect([asked(), holds.open()]).toEqual([1, 0]);
  });

  it("is asked again once the hold is taken, and sends that answer, closing the socket, when it has mail", async () => {
    const holds = holdsOver(heldSockets());
    let heldDuringSecond: number | undefined;
    const { response, asked } = hold(["empty", "mail"], {
      holds,
      during: {
        ask: 2,
        run: async () => {
          heldDuringSecond = holds.open(POSITION);
        },
      },
    });

    expect(await outcome(response)).toBe("mail");
    expect([asked(), heldDuringSecond, holds.open()]).toEqual([2, 1, 0]);
  });

  it("leaves no socket in the object's state, not even one closing, when the second ask has mail", async () => {
    const sockets = heldSockets();
    const holds = holdsOver(sockets);

    for (let round = 0; round < 3; round += 1) {
      expect(await outcome(hold(["empty", "mail"], { holds }).response)).toBe("mail");
    }
    await events();

    expect(sockets.getWebSockets().map(({ readyState }) => readyState)).toEqual([
      WebSocket.CLOSED,
      WebSocket.CLOSED,
      WebSocket.CLOSED,
    ]);
  });

  it("answers 101 with the Worker's end and how long to hold, when the second ask is empty too", async () => {
    const { response, holds, asked } = hold(["empty", "empty"]);

    const answer = await response;

    expect([answer.status, answer.webSocket === null, answer.headers.get(HOLD_FOR_HEADER)]).toEqual([
      101,
      false,
      String(LIMIT),
    ]);
    expect([asked(), holds.open(POSITION)]).toEqual([2, 1]);
  });

  it("does not miss a notice that came while the core answered the second ask: it waits on the socket", async () => {
    const holds = holdsOver(heldSockets());
    const { response } = hold(["empty", "empty"], {
      holds,
      during: { ask: 2, run: () => holds.mailWaiting(POSITION) },
    });

    const workerEnd = (await response).webSocket;
    if (workerEnd === null) throw new Error("Expected the Worker's end");

    expect(await waitOnSocket(workerEnd, { limit: 5_000, signal: new AbortController().signal })).toBe("notice");
  });

  it("sends a refused second ask as it is, and holds nothing", async () => {
    const { response, holds } = hold(["empty", "refused"]);

    expect(await outcome(response)).toBe("refused");
    expect(holds.open()).toBe(0);
  });

  it("holds for what is left of the wait asked for once the time spent is taken from it, or the host's limit, whichever is shorter", async () => {
    const cases = [
      { longest: 300_000, spent: 0, holds: LIMIT },
      { longest: 10_000, spent: 0, holds: 10_000 },
      { longest: 10_000, spent: 4_000, holds: 6_000 },
      { longest: 300_000, spent: 4_000, holds: LIMIT },
      { longest: 10_000, spent: 9_999, holds: 1 },
    ];
    for (const { longest, spent, holds } of cases) {
      expect(await outcome(hold(["empty", "empty"], { longest, spent }).response), `${longest} ${spent}`).toBe(
        `hold for ${holds}`,
      );
    }
  });

  it("is answered at once, asked once and without a hold, when the time spent is the whole wait asked for or past it", async () => {
    for (const spent of [10_000, 10_001]) {
      const { response, holds, asked } = hold(["empty"], { longest: 10_000, spent });

      expect(await outcome(response)).toBe("empty");
      expect([asked(), holds.open()]).toEqual([1, 0]);
    }
  });

  it("takes the time both asks took off the hold, so a slow second ask never makes it outlast the wait asked for", async () => {
    const cases = [
      { longest: 10_000, spent: 0, takes: [0, 3_000], holds: 7_000 },
      { longest: 10_000, spent: 0, takes: [2_000, 3_000], holds: 5_000 },
      { longest: 10_000, spent: 4_000, takes: [1_000, 1_000], holds: 4_000 },
      { longest: 10_000, spent: 0, takes: [0, 9_999], holds: 1 },
      { longest: 300_000, spent: 0, takes: [1_000, 3_000], holds: LIMIT },
      // A clock that went back between the reads counts as nothing gone, never as time added.
      { longest: 10_000, spent: 0, takes: [-500, 0], holds: 10_000 },
      { longest: 10_000, spent: 2_000, takes: [0, -3_000], holds: 8_000 },
    ];
    for (const { longest, spent, takes, holds } of cases) {
      expect(await outcome(hold(["empty", "empty"], { longest, spent, takes }).response), JSON.stringify(takes)).toBe(
        `hold for ${holds}`,
      );
    }
  });

  it("closes both ends and sends the second answer over HTTP, holding nothing, when the second ask leaves no time", async () => {
    for (const takes of [
      [0, 10_000],
      [4_000, 6_001],
    ]) {
      const sockets = heldSockets();
      const { response, asked } = hold(["empty", "empty"], { holds: holdsOver(sockets), longest: 10_000, takes });

      const answer = await response;
      await events();

      expect([answer.status, await answer.text(), asked()]).toEqual([200, "empty", 2]);
      expect(sockets.getWebSockets().map(({ readyState }) => readyState)).toEqual([WebSocket.CLOSED]);
    }
  });

  it("is answered at once, asked once, when the first ask took the whole wait", async () => {
    const { response, holds, asked } = hold(["empty"], { longest: 10_000, takes: [10_000] });

    expect(await outcome(response)).toBe("empty");
    expect([asked(), holds.open()]).toEqual([1, 0]);
  });

  it("asks nothing more when its caller went away during the first ask", async () => {
    const gone = new AbortController();
    const { response, holds, asked } = hold(["empty"], {
      signal: gone.signal,
      during: { ask: 1, run: async () => gone.abort() },
    });

    expect(await outcome(response)).toBe("empty");
    expect([asked(), holds.open()]).toEqual([1, 0]);
  });

  it("sends the second answer, and keeps no socket, when its caller went away during the second ask", async () => {
    const gone = new AbortController();
    const { response, holds, asked } = hold(["empty", "empty"], {
      signal: gone.signal,
      during: { ask: 2, run: async () => gone.abort() },
    });

    expect(await outcome(response)).toBe("empty");
    expect([asked(), holds.open()]).toEqual([2, 0]);
  });

  it(`is held as the ${HOLDS_MAX}th, and answered at once with the first answer past it`, async () => {
    const holds = holdsOver(heldSockets());
    for (let index = 0; index < HOLDS_MAX - 1; index += 1) take(holds, `position-${index + 2}`);

    expect(await outcome(hold(["empty", "empty"], { holds }).response)).toBe(`hold for ${LIMIT}`);
    const past = hold(["empty"], { holds });
    expect(await outcome(past.response)).toBe("empty");
    expect([past.asked(), holds.open()]).toEqual([1, HOLDS_MAX]);
  });

  it(`is held as its position's ${HOLDS_PER_POSITION_MAX}th, and answered at once past it, while other positions take theirs`, async () => {
    const holds = holdsOver(heldSockets());
    for (let index = 0; index < HOLDS_PER_POSITION_MAX - 1; index += 1) take(holds, POSITION);
    take(holds, "position-2");

    expect(await outcome(hold(["empty", "empty"], { holds }).response)).toBe(`hold for ${LIMIT}`);
    const past = hold(["empty"], { holds });
    expect(await outcome(past.response)).toBe("empty");
    expect([past.asked(), holds.open(POSITION), holds.open()]).toEqual([
      1,
      HOLDS_PER_POSITION_MAX,
      HOLDS_PER_POSITION_MAX + 1,
    ]);
  });

  it(`takes the ${HOLDS_PER_POSITION_MAX}th place of a socket the object has closed`, async () => {
    const sockets = heldSockets();
    const holds = holdsOver(sockets);
    for (let index = 0; index < HOLDS_PER_POSITION_MAX; index += 1) take(holds, POSITION);
    sockets.getWebSockets(POSITION)[0]?.close(1000, "the Worker ended the hold");

    expect(await outcome(hold(["empty", "empty"], { holds }).response)).toBe(`hold for ${LIMIT}`);
    expect(holds.open(POSITION)).toBe(HOLDS_PER_POSITION_MAX);
  });

  it("closes both ends of the socket, and throws, when the second ask throws", async () => {
    const sockets = heldSockets();
    const { response, holds } = hold(["empty"], { holds: holdsOver(sockets) });

    await expect(response).rejects.toThrow("Ask 2 was not expected");
    await events();
    expect(holds.open()).toBe(0);
    expect(sockets.getWebSockets().map(({ readyState }) => readyState)).toEqual([WebSocket.CLOSED]);
  });
});

describe("how long the Worker holds, as the object's answer says", () => {
  it("is the whole milliseconds the object wrote", () => {
    expect(["1", "50000", "300000"].map((value) => holdFor(new Headers({ [HOLD_FOR_HEADER]: value })))).toEqual([
      1, 50_000, 300_000,
    ]);
  });

  it("is a fault when the object wrote none, or anything but digits", () => {
    expect(() => holdFor(new Headers())).toThrow(HOLD_FOR_HEADER);
    // Headers trims a value, so a space is no test here.
    for (const value of ["", "1e3", "-1", "1.5", "0x10"]) {
      expect(() => holdFor(new Headers({ [HOLD_FOR_HEADER]: value })), value).toThrow(HOLD_FOR_HEADER);
    }
  });
});

describe("a receive the Worker marks for a hold", () => {
  const BODY = new TextEncoder().encode(JSON.stringify({ topology: "build", after: 3, wait: 1_000, note: "\u00e9" }));

  it("reaches the core as the POST it was, with its body and none of the marks", async () => {
    const headers = new Headers({ "content-type": "application/json", authorization: "Bearer token" });

    expect(markForHold(headers, BODY)).toBe(true);
    const { request, mayHold } = heldRequestOf(new Request("https://object/v1/receive", { method: "GET", headers }));

    expect(mayHold).toBe(true);
    expect(request.method).toBe("POST");
    expect(new Uint8Array(await request.arrayBuffer())).toEqual(BODY);
    expect([...request.headers.keys()].sort()).toEqual(["authorization", "content-type"]);
  });

  it(`is marked with a body of ${HOLD_BODY_MAX} bytes, and not with one a byte longer, nor with none`, () => {
    const marks = [new Uint8Array(HOLD_BODY_MAX), new Uint8Array(HOLD_BODY_MAX + 1), null].map((body) => {
      const headers = new Headers();
      return [markForHold(headers, body), headers.get(HOLD_HEADER), headers.get("upgrade")];
    });

    expect(marks).toEqual([
      [true, HOLD_OVER_SOCKET, "websocket"],
      [false, null, null],
      [false, null, null],
    ]);
  });

  it("is served as it came when it carries no mark, and may not be held", () => {
    const given = new Request("https://object/v1/receive", { method: "POST", body: "{}" });

    const { request, mayHold } = heldRequestOf(given);

    expect([request === given, mayHold]).toEqual([true, false]);
  });

  it("is a fault when marked without its body, or as anything but a GET", () => {
    const marked = { [HOLD_HEADER]: HOLD_OVER_SOCKET };
    expect(() => heldRequestOf(new Request("https://object/v1/receive", { method: "GET", headers: marked }))).toThrow(
      "marked a receive",
    );
    expect(() =>
      heldRequestOf(
        new Request("https://object/v1/receive", {
          method: "POST",
          headers: { ...marked, [HOLD_BODY_HEADER]: "e30=" },
          body: "{}",
        }),
      ),
    ).toThrow("marked a receive");
  });
});

describe("the Worker waiting on a held socket", () => {
  function pair(): { readonly worker: WebSocket; readonly object: WebSocket } {
    const made = new WebSocketPair();
    made[1].accept();
    return { worker: made[0], object: made[1] };
  }

  /** The close the object's end hears, once it comes. */
  function closeOf(socket: WebSocket): Promise<number> {
    return new Promise((resolve) => socket.addEventListener("close", ({ code }) => resolve(code)));
  }

  it("ends at the notice, and closes the socket", async () => {
    const { worker, object } = pair();
    const closed = closeOf(object);
    const ended = waitOnSocket(worker, { limit: 5_000, signal: new AbortController().signal });

    object.send(NOTICE_WORD);

    expect(await ended).toBe("notice");
    expect(await closed).toBe(1000);
  });

  it("ends at the limit, not a millisecond before, closes the socket and leaves no timer", async () => {
    vi.useFakeTimers();
    const { worker, object } = pair();
    const closed = closeOf(object);
    let end: string | undefined;
    const ended = waitOnSocket(worker, { limit: 1_000, signal: new AbortController().signal }).then((value) => {
      end = value;
    });

    await vi.advanceTimersByTimeAsync(999);
    expect(end).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await ended;

    expect([end, vi.getTimerCount()]).toEqual(["limit", 0]);
    vi.useRealTimers();
    expect(await closed).toBe(1000);
  });

  it("ends when the caller goes away, or at once when it has gone already, and leaves no timer", async () => {
    vi.useFakeTimers();
    const going = new AbortController();
    const ended = waitOnSocket(pair().worker, { limit: 5_000, signal: going.signal });
    going.abort();
    const gone = waitOnSocket(pair().worker, { limit: 5_000, signal: going.signal });

    expect([await ended, await gone, vi.getTimerCount()]).toEqual(["abandoned", "abandoned", 0]);
  });

  it("ends as a cut-off when the object's side closes the socket", async () => {
    const { worker, object } = pair();
    const ended = waitOnSocket(worker, { limit: 5_000, signal: new AbortController().signal });

    object.close(1012, "the object restarts");

    expect(await ended).toBe("cut_off");
  });
});
