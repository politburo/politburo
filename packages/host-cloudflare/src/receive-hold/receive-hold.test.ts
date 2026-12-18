import { duration, positionId, type Result, type Served, unreachable } from "@politburo/core";
import { describeNotifyContract } from "@politburo/core/contract/notify";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HOLD_LIMIT_DEFAULT,
  HOLD_LIMIT_MAX,
  HOLD_LIMIT_MIN,
  HOLDS_MAX,
  HOLDS_PER_POSITION_MAX,
  holdLimit,
  holdReceive,
  ReceiveHolds,
  startWaiting,
} from "./receive-hold.ts";

// The hold on its own, with asks the test writes, so the order of the asks,
// the limit and the cap are seen exactly. Time is Vitest's fake clock: these
// tests run no Durable Object, so nothing else uses the timers.

afterEach(() => {
  vi.useRealTimers();
});

describeNotifyContract("the workspace object's holds", () => new ReceiveHolds());

// Throwing here is a test's shortcut to a valid value; domain code checks `ok`.
function made<T>(result: Result<T, { readonly code: string }>): T {
  if (!result.ok) throw new Error(`Expected a value, got ${result.error.code}`);
  return result.value;
}

const POSITION = "position-1";

/** What an ask answers: mail, nothing with a wait, or a refusal. */
type Answer = "mail" | "empty" | "refused";

function served(answer: Answer, longest = 300_000): Served {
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

/**
 * Asks that answer in turn from `answers`, counting each, and run `during`
 * (when given) inside the ask whose number it names, as a send from another
 * connection would while the core answers.
 */
function asks(answers: readonly Answer[], during?: { readonly ask: number; readonly run: () => Promise<void> }) {
  let count = 0;
  return {
    count: () => count,
    ask: async (longest?: number): Promise<Served> => {
      count += 1;
      if (during?.ask === count) await during.run();
      const answer = answers[count - 1];
      if (answer === undefined) throw new Error(`Ask ${count} was not expected`);
      return served(answer, longest);
    },
  };
}

const PENDING = Symbol("pending");

/** Whether `promise` has settled by now, without waiting for it to. */
async function settled(promise: Promise<unknown> | undefined): Promise<boolean> {
  return (await Promise.race([promise, Promise.resolve(PENDING)])) !== PENDING;
}

async function text(response: Promise<Response>): Promise<string> {
  return (await response).text();
}

describe("the host's limit on a hold", () => {
  it("is 50 seconds when the setting is absent", () => {
    expect(holdLimit(undefined)).toBe(HOLD_LIMIT_DEFAULT);
    expect(HOLD_LIMIT_DEFAULT).toBe(50_000);
  });

  it("takes a whole number of milliseconds from 1000 to 300000", () => {
    expect([HOLD_LIMIT_MIN, HOLD_LIMIT_MAX]).toEqual([1_000, 300_000]);
    expect(["1000", "1001", "50000", "299999", "300000", "0001000"].map(holdLimit)).toEqual([
      1_000, 1_001, 50_000, 299_999, 300_000, 1_000,
    ]);
  });

  it("is a fault one past either bound, or written as anything but digits", () => {
    for (const setting of ["999", "300001", "0", "", "abc", "1e4", " 5000", "5000 ", "5000.0", "-5000", "+5000"]) {
      expect(() => holdLimit(setting), setting).toThrow("RECEIVE_HOLD_LIMIT_MS");
    }
  });
});

describe("the holds", () => {
  it("end every hold on a position at its notice, and no other", async () => {
    const holds = new ReceiveHolds();
    const taken = [holds.take(POSITION), holds.take(POSITION), holds.take("position-2")];

    await holds.mailWaiting(POSITION);

    expect(await Promise.all(taken.map((hold) => settled(hold?.notice)))).toEqual([true, true, false]);
  });

  it("are not ended by a notice that came before the hold was taken", async () => {
    const holds = new ReceiveHolds();
    await holds.mailWaiting(POSITION);

    const hold = holds.take(POSITION);

    expect(await settled(hold?.notice)).toBe(false);
  });

  it(`take a hold up to ${HOLDS_MAX}, and none past it until one is released`, () => {
    const holds = new ReceiveHolds();
    const taken = Array.from({ length: HOLDS_MAX - 1 }, (_, index) => holds.take(`position-${index}`));
    expect(taken.every((hold) => hold !== undefined)).toBe(true);

    const atTheCap = holds.take(POSITION);
    const pastTheCap = holds.take(POSITION);

    expect(atTheCap).toBeDefined();
    expect(pastTheCap).toBeUndefined();
    expect(holds.size).toBe(HOLDS_MAX);
    taken[0]?.release();
    taken[0]?.release();
    expect(holds.size).toBe(HOLDS_MAX - 1);
    expect(holds.take(POSITION)).toBeDefined();
  });

  it(`take ${HOLDS_PER_POSITION_MAX} holds for one position, and none past it, while other positions take theirs`, () => {
    const holds = new ReceiveHolds();
    const taken = Array.from({ length: HOLDS_PER_POSITION_MAX - 1 }, () => holds.take(POSITION));

    const atTheCap = holds.take(POSITION);
    const pastTheCap = holds.take(POSITION);

    expect([...taken, atTheCap].every((hold) => hold !== undefined)).toBe(true);
    expect(pastTheCap).toBeUndefined();
    expect(holds.take("position-2")).toBeDefined();
    atTheCap?.release();
    atTheCap?.release();
    expect(holds.take(POSITION)).toBeDefined();
    expect(holds.take(POSITION)).toBeUndefined();
  });

  it("count a hold for its position after its notice, until it is released", async () => {
    const holds = new ReceiveHolds();
    const taken = Array.from({ length: HOLDS_PER_POSITION_MAX }, () => holds.take(POSITION));

    await holds.mailWaiting(POSITION);

    expect(holds.take(POSITION)).toBeUndefined();
    taken[0]?.release();
    expect(holds.take(POSITION)).toBeDefined();
  });

  it("count a hold whose notice came until it is released", async () => {
    const holds = new ReceiveHolds();
    const hold = holds.take(POSITION);

    await holds.mailWaiting(POSITION);

    expect(holds.size).toBe(1);
    hold?.release();
    expect(holds.size).toBe(0);
  });

  it("hold nothing for a position once its last hold is released", async () => {
    const holds = new ReceiveHolds();
    const released = holds.take(POSITION);
    released?.release();

    await holds.mailWaiting(POSITION);

    expect(await settled(released?.notice)).toBe(false);
  });
});

describe("waiting on a hold", () => {
  it("ends at the limit, not a millisecond before", async () => {
    vi.useFakeTimers();
    const waiting = startWaiting({ notice: new Promise(() => {}), limit: 2_000, signal: new AbortController().signal });

    await vi.advanceTimersByTimeAsync(1_999);
    expect(await settled(waiting.ended)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(await waiting.ended).toBe("limit");
    waiting.stop();
  });

  it("ends at the notice", async () => {
    const waiting = startWaiting({ notice: Promise.resolve(), limit: 60_000, signal: new AbortController().signal });

    expect(await waiting.ended).toBe("notice");
    waiting.stop();
  });

  it("ends when the caller goes away, or at once when it has gone already", async () => {
    const going = new AbortController();
    const waiting = startWaiting({ notice: new Promise(() => {}), limit: 60_000, signal: going.signal });
    const gone = startWaiting({ notice: new Promise(() => {}), limit: 60_000, signal: AbortSignal.abort() });

    going.abort();

    expect([await waiting.ended, await gone.ended]).toEqual(["abandoned", "abandoned"]);
    waiting.stop();
    gone.stop();
  });

  it("leaves no timer once stopped", () => {
    vi.useFakeTimers();
    const waiting = startWaiting({
      notice: new Promise(() => {}),
      limit: 60_000,
      signal: new AbortController().signal,
    });
    expect(vi.getTimerCount()).toBe(1);

    waiting.stop();

    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("a held receive", () => {
  const LIMIT = 50_000;

  function hold(
    asked: ReturnType<typeof asks>,
    options: {
      readonly holds?: ReceiveHolds;
      readonly signal?: AbortSignal;
      readonly longest?: number;
      readonly spent?: number;
    } = {},
  ) {
    const holds = options.holds ?? new ReceiveHolds();
    let limitRead = 0;
    const response = holdReceive({
      ask: () => asked.ask(options.longest),
      holds,
      limit: () => {
        limitRead += 1;
        return LIMIT;
      },
      spent: options.spent ?? 0,
      signal: options.signal ?? new AbortController().signal,
    });
    return { response, holds, limitRead: () => limitRead };
  }

  it("is answered at once, asked once, when the core gives no wait", async () => {
    const asked = asks(["mail"]);

    const { response, holds, limitRead } = hold(asked);

    expect(await text(response)).toBe("mail");
    expect([asked.count(), holds.size, limitRead()]).toEqual([1, 0, 0]);
  });

  it("is asked again once the hold is taken, and sends that answer when it has mail", async () => {
    const holds = new ReceiveHolds();
    let heldDuringSecond: number | undefined;
    const asked = asks(["empty", "mail"], {
      ask: 2,
      run: async () => {
        heldDuringSecond = holds.size;
      },
    });

    const { response } = hold(asked, { holds });

    expect(await text(response)).toBe("mail");
    expect([asked.count(), heldDuringSecond, holds.size]).toEqual([2, 1, 0]);
  });

  it("does not miss a notice that came while the core answered the second ask", async () => {
    vi.useFakeTimers();
    const holds = new ReceiveHolds();
    const asked = asks(["empty", "empty", "mail"], { ask: 2, run: () => holds.mailWaiting(POSITION) });

    const { response } = hold(asked, { holds });
    await vi.advanceTimersByTimeAsync(0);

    expect([asked.count(), holds.size]).toEqual([3, 0]);
    expect(await text(response)).toBe("mail");
  });

  it("waits for the notice, then asks once more and sends that answer, a refusal included", async () => {
    vi.useFakeTimers();
    const holds = new ReceiveHolds();
    const asked = asks(["empty", "empty", "refused"]);
    const { response } = hold(asked, { holds });
    await vi.advanceTimersByTimeAsync(10_000);
    expect([asked.count(), holds.size]).toEqual([2, 1]);

    await holds.mailWaiting(POSITION);

    const answer = await response;
    expect([answer.status, await answer.text(), asked.count(), holds.size]).toEqual([401, "refused", 3, 0]);
  });

  it("lasts the host's limit when the wait asked for is longer, then asks once more", async () => {
    vi.useFakeTimers();
    const asked = asks(["empty", "empty", "empty"]);
    const { response, holds } = hold(asked, { longest: LIMIT + 1 });

    await vi.advanceTimersByTimeAsync(LIMIT - 1);
    expect([asked.count(), holds.size]).toEqual([2, 1]);
    await vi.advanceTimersByTimeAsync(1);

    expect(await text(response)).toBe("empty");
    expect([asked.count(), holds.size]).toEqual([3, 0]);
  });

  it("lasts the wait asked for when it is shorter than the host's limit", async () => {
    vi.useFakeTimers();
    const asked = asks(["empty", "empty", "empty"]);
    const { response } = hold(asked, { longest: 2_000 });

    await vi.advanceTimersByTimeAsync(1_999);
    expect(asked.count()).toBe(2);
    await vi.advanceTimersByTimeAsync(1);

    expect(await text(response)).toBe("empty");
    expect(asked.count()).toBe(3);
  });

  it("lasts only what is left of the wait asked for once the time spent is taken from it", async () => {
    vi.useFakeTimers();
    const asked = asks(["empty", "empty", "empty"]);
    const { response } = hold(asked, { longest: 2_000, spent: 500 });

    await vi.advanceTimersByTimeAsync(1_499);
    expect(asked.count()).toBe(2);
    await vi.advanceTimersByTimeAsync(1);

    expect(await text(response)).toBe("empty");
    expect(asked.count()).toBe(3);
  });

  it("lasts the host's limit when what is left of the wait is longer", async () => {
    vi.useFakeTimers();
    const asked = asks(["empty", "empty", "empty"]);
    const { response } = hold(asked, { longest: LIMIT + 2_000, spent: 1_000 });

    await vi.advanceTimersByTimeAsync(LIMIT - 1);
    expect(asked.count()).toBe(2);
    await vi.advanceTimersByTimeAsync(1);

    expect(await text(response)).toBe("empty");
    expect(asked.count()).toBe(3);
  });

  it("holds the last millisecond when the time spent is one short of the wait asked for", async () => {
    vi.useFakeTimers();
    const asked = asks(["empty", "empty", "empty"]);
    const { response, holds } = hold(asked, { longest: 2_000, spent: 1_999 });

    await vi.advanceTimersByTimeAsync(0);
    expect([asked.count(), holds.size]).toEqual([2, 1]);
    await vi.advanceTimersByTimeAsync(1);

    expect(await text(response)).toBe("empty");
    expect([asked.count(), holds.size]).toEqual([3, 0]);
  });

  it("is answered at once, asked once and without a hold, when the time spent is the whole wait asked for", async () => {
    const asked = asks(["empty"]);

    const { response, holds, limitRead } = hold(asked, { longest: 2_000, spent: 2_000 });

    expect(await text(response)).toBe("empty");
    expect([asked.count(), holds.size, limitRead()]).toEqual([1, 0, 0]);
  });

  it("is answered at once, asked once and without a hold, when the time spent is past the wait asked for", async () => {
    const asked = asks(["empty"]);

    const { response, holds } = hold(asked, { longest: 2_000, spent: 2_001 });

    expect(await text(response)).toBe("empty");
    expect([asked.count(), holds.size]).toEqual([1, 0]);
  });

  it("is released, and asked nothing more, when its caller goes away", async () => {
    vi.useFakeTimers();
    const going = new AbortController();
    const asked = asks(["empty", "empty"]);
    const { response, holds } = hold(asked, { signal: going.signal });
    await vi.advanceTimersByTimeAsync(1_000);

    going.abort();

    await response;
    expect([asked.count(), holds.size, vi.getTimerCount()]).toEqual([2, 0, 0]);
  });

  it("asks nothing more when its caller went away during the first ask", async () => {
    const gone = new AbortController();
    const asked = asks(["empty"], { ask: 1, run: async () => gone.abort() });

    const { response, holds } = hold(asked, { signal: gone.signal });

    expect(await text(response)).toBe("empty");
    expect([asked.count(), holds.size]).toEqual([1, 0]);
  });

  it("is answered at once with the first answer when the holds are at the cap", async () => {
    const holds = new ReceiveHolds();
    for (let index = 0; index < HOLDS_MAX; index += 1) holds.take(`position-${index}`);
    const asked = asks(["empty"]);

    const { response } = hold(asked, { holds });

    expect(await text(response)).toBe("empty");
    expect([asked.count(), holds.size]).toEqual([1, HOLDS_MAX]);
  });

  it("is released when an ask throws", async () => {
    const asked = asks(["empty"]);

    const { response, holds } = hold(asked);

    await expect(response).rejects.toThrow("Ask 2 was not expected");
    expect(holds.size).toBe(0);
  });
});
