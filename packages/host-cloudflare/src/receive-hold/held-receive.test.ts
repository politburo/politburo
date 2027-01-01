import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import {
  ASK_GRANULARITY,
  appendEvents,
  appliedTopologyAnswer,
  CONTACT_GRANULARITY,
  fetchedAnswer,
  issuedEnrolmentCodeAnswer,
  type LastHeard,
  lastHeardFrom,
  PROJECTORS,
  positionId,
  projectEvents,
  RECEIVE_WAIT_MAX,
  RETURNS_HEADER,
  readLog,
  receivedAnswer,
  reportedInAnswer,
  type StoredEvent,
  sentAnswer,
} from "@politburo/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { holdLimit } from "../hold-limit/hold-limit.ts";
import { callObject, type ObjectStub } from "../object-call/object-call.ts";
import { WAIT_SPENT_HEADER } from "../wait-spent/wait-spent.ts";
import type { WorkspaceObject } from "../workspace-object/workspace-object.ts";
import {
  HOLD_BODY_HEADER,
  HOLD_FOR_HEADER,
  HOLD_HEADER,
  HOLD_OVER_SOCKET,
  HOLDS_MAX,
  HOLDS_PER_POSITION_MAX,
  markForHold,
} from "./receive-hold.ts";

// The waiting receive through the Worker, in the Workers runtime against a
// real Durable Object: a listener's receive is held by the object while
// other requests, on other connections, are served. The tests inspect the
// log, seed overdue deliveries inside the object and poll the number of
// holds from their own timers to know when to act.

const ORIGIN = "https://politburo.invalid";

// The host's limit as the tests set it, a few seconds, so a hold that reaches
// it ends in a test's time. The default, 50 seconds, and the setting's bounds
// are tested on the hold alone, with a fake clock.
const TEST_LIMIT = holdLimit(env.RECEIVE_HOLD_LIMIT_MS);
const TEAM = { topology: "build", teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } };

type Answer = { readonly status: number; readonly body: unknown };

function ownerToken(): string {
  if (env.OWNER_TOKEN === undefined) throw new Error("The test configuration sets OWNER_TOKEN");
  return env.OWNER_TOKEN;
}

async function post(
  workspace: string,
  request: {
    readonly operation: string;
    readonly authorization: string | undefined;
    readonly body: unknown;
    readonly signal?: AbortSignal;
    readonly headers?: Readonly<Record<string, string>>;
  },
): Promise<Answer> {
  const { operation, authorization, body, signal, headers } = request;
  const response = await exports.default.fetch(
    new Request(`${ORIGIN}/w/${workspace}/v1/${operation}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...headers,
        ...(authorization === undefined ? {} : { authorization }),
      },
      body: JSON.stringify(body),
      ...(signal === undefined ? {} : { signal }),
    }),
  );
  return { status: response.status, body: await response.json() };
}

function resultOf(answer: Answer): unknown {
  const body = answer.body;
  if (answer.status !== 200 || typeof body !== "object" || body === null || !("result" in body)) {
    throw new Error(`Expected a result, got ${answer.status} ${JSON.stringify(body)}`);
  }
  return body.result;
}

function stubOf(workspace: string): DurableObjectStub<WorkspaceObject> {
  return env.WORKSPACE.getByName(workspace);
}

/** How many receives the workspace's object holds now. */
function holdsOf(workspace: string): Promise<number> {
  return runInDurableObject(stubOf(workspace), async ({ holds }: WorkspaceObject) => holds.open());
}

/** Settles once the workspace's object holds `count` receives. */
async function held(workspace: string, count: number): Promise<void> {
  while ((await holdsOf(workspace)) !== count) await new Promise((resolve) => setTimeout(resolve, 10));
}

function log(workspace: string): Promise<readonly StoredEvent[]> {
  return runInDurableObject(stubOf(workspace), ({ storage }: WorkspaceObject) =>
    storage.transaction((tx) => readLog(tx, { after: 0, limit: 1000 })),
  );
}

/** When the workspace last heard from the position's session, read inside its object. */
function lastHeard(workspace: string, position: string): Promise<LastHeard | undefined> {
  const id = positionId(position);
  if (!id.ok) throw new Error(`Not a position's id: ${position}`);
  return runInDurableObject(stubOf(workspace), ({ storage }: WorkspaceObject) =>
    storage.transaction((tx) => lastHeardFrom(tx, id.value)),
  );
}

/**
 * A workspace with a topology of two positions, and a session reported in
 * at each: the lead sends, the worker's listener receives.
 */
async function world(workspace: string) {
  const owner = `Owner ${ownerToken()}`;
  const applied = appliedTopologyAnswer.parse(
    resultOf(
      await post(workspace, {
        operation: "apply_topology",
        authorization: owner,
        body: { commandId: "apply", topology: "build", baseVersion: 0, document: TEAM },
      }),
    ),
  );
  // First apply queues an immediate membership report. Spend that wake
  // before measuring a hold's alarms or seeding overdue collections. The
  // shared alarm can otherwise return deliveries independently of receive.
  await runDurableObjectAlarm(stubOf(workspace));
  const positionOf = (key: string): string => {
    const found = applied.positions.find((position) => position.key === key);
    if (found === undefined) throw new Error(`No position ${key}`);
    return found.id;
  };
  const reportIn = async (position: string, name: string) => {
    const { code } = issuedEnrolmentCodeAnswer.parse(
      resultOf(
        await post(workspace, {
          operation: "issue_enrolment_code",
          authorization: owner,
          body: { commandId: `issue-${name}`, topology: "build", position },
        }),
      ),
    );
    return reportedInAnswer.parse(
      resultOf(
        await post(workspace, { operation: "report_in", authorization: undefined, body: { commandId: name, code } }),
      ),
    );
  };
  const workerPosition = positionOf("payments/worker");
  const lead = await reportIn(positionOf("payments/lead"), "lead");
  const worker = await reportIn(workerPosition, "worker");
  let sends = 0;
  return {
    worker,
    workerPosition,
    reportIn,
    /** The lead's listener asks for its mail, returns included, waiting as long as `wait` says. */
    listenAsLead: (wait: number) =>
      post(workspace, {
        operation: "receive",
        authorization: `Bearer ${lead.mailboxToken.text}`,
        body: { topology: "build", after: lead.mail.next, wait },
        headers: { [RETURNS_HEADER]: "reads" },
      }),
    /** An owner applies the topology without the worker, terminating its session. */
    terminateWorker: () =>
      post(workspace, {
        operation: "apply_topology",
        authorization: owner,
        body: {
          commandId: "terminate",
          topology: "build",
          baseVersion: 1,
          document: { topology: "build", teams: { payments: { lead: { role: "lead" } } } },
          terminate: ["payments/worker"],
        },
      }),
    /**
     * The worker's listener asks for its mail through the Worker's call to the
     * object, with stubs that give a throw the marks given, as the deployed
     * platform marks the error of an object reset. The local runtime's reset
     * throws with no mark, so the test adds it. With `object` "throws" every
     * call throws so, without reaching the object.
     */
    listenMarked: async (
      marks: Readonly<Record<string, boolean>>,
      wait: number,
      object: "reached" | "throws" | "lost" = "reached",
      after = worker.mail.next,
    ) => {
      let made = 0;
      const stub = (): ObjectStub => {
        made += 1;
        const real = stubOf(workspace);
        return {
          fetch: (request) =>
            (object === "throws"
              ? Promise.reject(new Error("the object was reset"))
              : real.fetch(request).then(async (response) => {
                  if (object === "lost" && made === 1) {
                    await response.body?.cancel();
                    throw new Error("lost the committed answer");
                  }
                  return response;
                })
            ).catch((error: unknown) => {
              throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), marks);
            }),
        };
      };
      const response = await callObject({
        request: new Request(`${ORIGIN}/w/${workspace}/v1/receive`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${worker.mailboxToken.text}` },
          body: JSON.stringify({ topology: "build", after, wait }),
        }),
        url: new URL(`${ORIGIN}/v1/receive`),
        stub,
        now: () => Date.now(),
      });
      return {
        stubs: made,
        status: response.status,
        retryAfter: response.headers.get("retry-after"),
        body: await response.json(),
      };
    },
    /** The worker's listener asks for its mail after the cursor, waiting as long as `wait` says. */
    listen: (request: { readonly wait: number; readonly signal?: AbortSignal; readonly after?: number }) =>
      post(workspace, {
        operation: "receive",
        authorization: `Bearer ${worker.mailboxToken.text}`,
        body: { topology: "build", after: request.after ?? worker.mail.next, wait: request.wait },
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      }),
    /**
     * The worker's listener asks for its mail with the header that says how
     * much of the wait has gone, set to `spent`: to the Worker, as a caller
     * from outside would, or to the object itself, marked as one it may hold,
     * as only the Worker asks. An answer that holds is closed at once and
     * gives how long the Worker was to hold it.
     */
    listenSpent: async (request: {
      readonly wait: number;
      readonly spent: string;
      readonly to: "worker" | "object";
    }) => {
      const { wait, spent, to } = request;
      const body = JSON.stringify({ topology: "build", after: worker.mail.next, wait });
      const headers = new Headers({
        "content-type": "application/json",
        authorization: `Bearer ${worker.mailboxToken.text}`,
        [WAIT_SPENT_HEADER]: spent,
      });
      if (to === "worker") {
        const response = await exports.default.fetch(
          new Request(`${ORIGIN}/w/${workspace}/v1/receive`, { method: "POST", headers, body }),
        );
        return { status: response.status, body: await response.json() };
      }
      markForHold(headers, new TextEncoder().encode(body));
      const response = await stubOf(workspace).fetch(new Request(`${ORIGIN}/v1/receive`, { method: "GET", headers }));
      if (response.webSocket === null) return { status: response.status, body: await response.json() };
      response.webSocket.accept();
      response.webSocket.close(1000, "the test read how long to hold");
      return { status: response.status, body: null, holdFor: response.headers.get(HOLD_FOR_HEADER) };
    },
    /** The lead sends a message to the worker's position. */
    send: async () => {
      sends += 1;
      return sentAnswer.parse(
        resultOf(
          await post(workspace, {
            operation: "send",
            authorization: `Bearer ${lead.token}`,
            body: {
              commandId: `send-${sends}`,
              topology: "build",
              to: { kind: "position", position: workerPosition },
              kind: "direct",
              body: `Message ${sends}`,
            },
          }),
        ),
      );
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a waiting receive through the Worker", () => {
  it("keeps the recipient count opt-in per held receive", async () => {
    const workspace = "held-multicast";
    const { worker, listen } = await world(workspace);
    const legacy = listen({ wait: RECEIVE_WAIT_MAX });
    const current = post(workspace, {
      operation: "receive",
      authorization: `Bearer ${worker.mailboxToken.text}`,
      body: { topology: "build", after: worker.mail.next, wait: RECEIVE_WAIT_MAX },
      headers: { "politburo-multicast": "reads" },
    });
    await held(workspace, 2);
    const sent = sentAnswer.parse(
      resultOf(
        await post(workspace, {
          operation: "send",
          authorization: `Owner ${ownerToken()}`,
          headers: { "politburo-sessions": "reads", "politburo-returns": "reads" },
          body: {
            commandId: "broadcast",
            topology: "build",
            to: { kind: "team", team: "payments" },
            kind: "inform",
            body: "Update",
          },
        }),
      ),
    );
    expect(sent.deliveries).toHaveLength(2);
    const old = resultOf(await legacy);
    const {
      notices: [notice],
      next,
    } = receivedAnswer.parse(old);
    if (!notice) throw new Error("Missing held delivery");
    const entry = { message: sent.message, delivery: notice.delivery, cursor: notice.cursor };
    expect(old).toEqual({ notices: [entry], next });
    expect(resultOf(await current)).toEqual({ notices: [{ ...entry, otherRecipients: 1 }], next });
    const fetchCopy = async (headers: Readonly<Record<string, string>>) =>
      resultOf(
        await post(workspace, {
          operation: "fetch",
          authorization: `Bearer ${worker.token}`,
          body: { topology: "build", delivery: notice.delivery },
          headers,
        }),
      );
    const original = await fetchCopy({});
    expect(original).not.toHaveProperty("otherRecipients");
    expect(await fetchCopy({ "politburo-multicast": "reads" })).toEqual({
      ...fetchedAnswer.parse(original),
      otherRecipients: 1,
    });
  });

  it("is held, and answered by a message sent from another connection", async () => {
    const workspace = "held-alpha";
    const { listen, send } = await world(workspace);
    const started = performance.now();
    const listening = listen({ wait: RECEIVE_WAIT_MAX });
    await held(workspace, 1);

    const sent = await send();

    const received = receivedAnswer.parse(resultOf(await listening));
    expect(received.notices).toEqual([
      { delivery: sent.deliveries[0], message: sent.message, cursor: expect.any(Number) },
    ]);
    // Answered by the notice, not by the final ask at the limit, which would find the mail too.
    expect(performance.now() - started).toBeLessThan(TEST_LIMIT);
    expect(await holdsOf(workspace)).toBe(0);
  }, 20_000);

  it("answers a send once and stores it once when its notice throws on the held socket (#481)", async () => {
    const workspace = "held-notice-throws";
    const { listen, send } = await world(workspace);
    const notices = vi.spyOn(console, "info").mockImplementation(() => {});
    const started = performance.now();
    const listening = listen({ wait: RECEIVE_WAIT_MAX });
    await held(workspace, 1);
    await runInDurableObject(stubOf(workspace), (_object: WorkspaceObject, state) => {
      for (const socket of state.getWebSockets()) {
        socket.send = () => {
          throw new Error("the platform refused the send");
        };
      }
    });

    const sent = await send();

    // The 1011 close is a cut-off, so the Worker makes its marked ask again,
    // which finds the mail at once: well before the limit, where a hold left
    // open would only have been answered by the final ask.
    const received = receivedAnswer.parse(resultOf(await listening));
    expect(received.notices.map(({ message }) => message)).toEqual([sent.message]);
    expect(performance.now() - started).toBeLessThan(TEST_LIMIT);
    const stored = (await log(workspace)).filter(({ type }) => type === "MessageStored");
    expect(stored).toHaveLength(1);
    expect(notices.mock.calls.map(([text]) => String(text))).toContainEqual(
      expect.stringContaining("refused its notice"),
    );
  }, 20_000);

  it("ends every hold on the position at one notice", async () => {
    const workspace = "held-beta";
    const { listen, send } = await world(workspace);
    const listening = [listen({ wait: RECEIVE_WAIT_MAX }), listen({ wait: RECEIVE_WAIT_MAX })];
    await held(workspace, 2);

    const sent = await send();

    const answers = await Promise.all(listening);
    expect(
      answers.map((answer) => receivedAnswer.parse(resultOf(answer)).notices.map(({ message }) => message)),
    ).toEqual([[sent.message], [sent.message]]);
  }, 20_000);

  it("returns empty at the wait asked for when it is shorter than the host's limit", async () => {
    const workspace = "held-gamma";
    const { listen, worker } = await world(workspace);
    const started = performance.now();

    const answer = await listen({ wait: 1_000 });

    const took = performance.now() - started;
    expect(receivedAnswer.parse(resultOf(answer))).toEqual({ notices: [], next: worker.mail.next });
    expect(took).toBeGreaterThanOrEqual(1_000);
    expect(took).toBeLessThan(TEST_LIMIT);
    expect(await holdsOf(workspace)).toBe(0);
  }, 20_000);

  it("records the contact and the ask at the hold's end, once they move the times kept by their granularities", async () => {
    const workspace = "held-gamma-heard";
    const { listen, worker, workerPosition } = await world(workspace);
    // The platform's clock moves only across I/O, so this is read after the report-in.
    const started = Date.now();
    // A contact writes only once it moves its time kept by a minute, and an
    // ask by five, so each time kept is set back by its own granularity to
    // just before the hold's end: the asks at its start, which come at once,
    // are too early to write, and the ask after the wait is the first that can.
    await runInDurableObject(stubOf(workspace), ({ storage }: WorkspaceObject) =>
      storage.transaction((tx) =>
        tx.exec("UPDATE last_heard SET heard_at = ?, asked_at = ? WHERE position_id = ?", [
          started + 1_000 - CONTACT_GRANULARITY,
          started + 1_000 - ASK_GRANULARITY,
          workerPosition,
        ]),
      ),
    );
    const reported = await lastHeard(workspace, workerPosition);

    const answer = await listen({ wait: 1_000 });

    expect(receivedAnswer.parse(resultOf(answer)).notices).toEqual([]);
    const heard = await lastHeard(workspace, workerPosition);
    expect(heard).toEqual({
      position: workerPosition,
      generation: worker.generation,
      at: expect.any(Number),
      askedAt: expect.any(Number),
    });
    // The first ask came at once; only the ask after the wait can be this late.
    expect(heard?.at ?? 0).toBeGreaterThanOrEqual(started + 1_000);
    expect(heard?.askedAt).toBe(heard?.at);
    expect(heard?.at ?? 0).toBeGreaterThan(reported?.at ?? Number.POSITIVE_INFINITY);
  }, 20_000);

  it("returns empty at the host's limit when the wait asked for is longer", async () => {
    const workspace = "held-delta";
    const { listen, worker } = await world(workspace);
    const started = performance.now();

    const answer = await listen({ wait: RECEIVE_WAIT_MAX });

    expect(receivedAnswer.parse(resultOf(answer))).toEqual({ notices: [], next: worker.mail.next });
    expect(performance.now() - started).toBeGreaterThanOrEqual(TEST_LIMIT);
    expect(await holdsOf(workspace)).toBe(0);
  }, 20_000);

  it("sends a refused re-ask as it is: a session replaced while it waited is told to stop", async () => {
    const workspace = "held-epsilon";
    const { send, reportIn, workerPosition, worker } = await world(workspace);
    const listening = post(workspace, {
      operation: "receive",
      authorization: `Bearer ${worker.token}`,
      body: { topology: "build", after: worker.mail.next, wait: RECEIVE_WAIT_MAX },
    });
    await held(workspace, 1);

    await reportIn(workerPosition, "worker-again");
    await send();

    expect(await listening).toEqual({ status: 401, body: { error: { code: "session_replaced", stop: true } } });
  }, 20_000);

  it("is released when its caller goes away, and nothing is served on its behalf", async () => {
    const workspace = "held-zeta";
    const { listen, send } = await world(workspace);
    const going = new AbortController();
    const started = performance.now();
    const listening = listen({ wait: RECEIVE_WAIT_MAX, signal: going.signal }).catch((error: unknown) => error);
    await held(workspace, 1);

    going.abort();
    await held(workspace, 0);
    await send();

    // Released by the caller going away, not by the limit.
    expect(performance.now() - started).toBeLessThan(TEST_LIMIT);
    expect(await listening).toBeInstanceOf(Error);
    const types = (await log(workspace)).map((event) => event.type);
    expect(types.slice(-2)).toEqual(["MessageStored", "DeliveryCreated"]);
    expect(types).not.toContain("DeliveryHandedOver");
  }, 20_000);

  // A reset closes the object's end of a held socket, which the Worker reads
  // as a cut-off whatever mark the platform gives a throw, since a close
  // carries none: so even the local runtime's reset (`state.abort`), whose
  // throw has no `retryable` mark, is asked again once.
  it("is asked again when its object restarts while it is held, and the new instance holds it until the mail comes", async () => {
    const workspace = "held-eta";
    const { listen, send } = await world(workspace);
    const notices = vi.spyOn(console, "info").mockImplementation(() => {});
    const faults = vi.spyOn(console, "error").mockImplementation(() => {});
    const started = performance.now();
    const listening = listen({ wait: RECEIVE_WAIT_MAX });
    await held(workspace, 1);

    // The platform resets the object, as a restart does: its calls in flight end with an error.
    await expect(
      runInDurableObject(stubOf(workspace), (_instance: WorkspaceObject, state) => state.abort("restarted")),
    ).rejects.toThrow("restarted");
    await held(workspace, 1);
    const sent = await send();

    expect(receivedAnswer.parse(resultOf(await listening)).notices.map(({ message }) => message)).toEqual([
      sent.message,
    ]);
    expect(performance.now() - started).toBeLessThan(TEST_LIMIT);
    expect(JSON.stringify(notices.mock.calls)).toContain("asking it once more");
    expect(faults).not.toHaveBeenCalled();
  }, 20_000);
});

/** Resets the workspace's object, as the platform does when a deploy's new code reaches it: its calls in flight throw. */
async function reset(workspace: string): Promise<void> {
  await expect(
    runInDurableObject(stubOf(workspace), (_instance: WorkspaceObject, state) => state.abort("reset")),
  ).rejects.toThrow("reset");
}

describe("a held receive ended by an apply's notice, after its commit (#259)", () => {
  it("ends the terminated session's hold well before the limit, its answer the stop", async () => {
    const workspace = "held-terminated";
    const { listen, terminateWorker } = await world(workspace);
    const started = performance.now();
    const listening = listen({ wait: RECEIVE_WAIT_MAX });
    await held(workspace, 1);

    expect((await terminateWorker()).status).toBe(200);

    const answer = await listening;
    expect(answer).toEqual({ status: 409, body: { error: { code: "session_position_retired", stop: true } } });
    // Well before the limit: the hold's last ask, at the limit, would give the stop too.
    expect(performance.now() - started).toBeLessThan(TEST_LIMIT / 2);
    expect(await holdsOf(workspace)).toBe(0);
  }, 20_000);

  it("ends the hold of a sender whose delivery goes back well before the limit, its answer the return", async () => {
    const workspace = "held-returned";
    const { listenAsLead, send, terminateWorker } = await world(workspace);
    const sent = await send();
    const started = performance.now();
    const listening = listenAsLead(RECEIVE_WAIT_MAX);
    await held(workspace, 1);

    expect((await terminateWorker()).status).toBe(200);

    const answer = await listening;
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      result: { returns: [{ delivery: sent.deliveries[0], message: sent.message }] },
    });
    expect(performance.now() - started).toBeLessThan(TEST_LIMIT / 2);
    expect(await holdsOf(workspace)).toBe(0);
  }, 20_000);
});

describe("a held receive in a workspace the deployment's owner closes (#455, part 2)", () => {
  it("is refused at its next ask as workspace_closed, told as a stop, and held no more", async () => {
    const workspace = "held-closed";
    const { listen } = await world(workspace);
    const listening = listen({ wait: RECEIVE_WAIT_MAX });
    await held(workspace, 1);

    const closed = await post(workspace, {
      operation: "close_workspace",
      authorization: `Owner ${ownerToken()}`,
      body: { commandId: "close" },
    });
    expect(closed.status).toBe(200);

    expect(await listening).toEqual({ status: 403, body: { error: { code: "workspace_closed", stop: true } } });
    expect(await holdsOf(workspace)).toBe(0);
  }, 20_000);
});

describe("a held receive cut off by a reset the platform marks retryable", () => {
  it("is asked again of the new instance, which holds it until the mail comes", async () => {
    const workspace = "reset-alpha";
    const { listenMarked, send } = await world(workspace);
    const notices = vi.spyOn(console, "info").mockImplementation(() => {});
    const faults = vi.spyOn(console, "error").mockImplementation(() => {});
    const started = performance.now();
    const listening = listenMarked({ retryable: true }, RECEIVE_WAIT_MAX);
    await held(workspace, 1);

    await reset(workspace);
    await held(workspace, 1);
    const sent = await send();

    const answer = await listening;
    expect(answer.status).toBe(200);
    // One call for each ask: the first, the one after the cut-off, and the last after the notice.
    expect(answer.stubs).toBe(3);
    expect(receivedAnswer.parse(resultOf(answer)).notices.map(({ message }) => message)).toEqual([sent.message]);
    // Answered by the notice to the second hold, not at its limit.
    expect(performance.now() - started).toBeLessThan(TEST_LIMIT);
    expect(notices).toHaveBeenCalledTimes(1);
    expect(faults).not.toHaveBeenCalled();
  }, 20_000);

  // The wait asked for is shorter than the test's hold limit, so the hold
  // ends at what is left of it. Cut off a while into its hold, a second hold
  // of the whole wait again would end a pause past the wait first asked for.
  it("ends empty inside the wait first asked for, the second hold taking only what is left", async () => {
    const workspace = "reset-wait-alpha";
    const { listenMarked, worker } = await world(workspace);
    vi.spyOn(console, "info").mockImplementation(() => {});
    const wait = 2_000;
    const pause = 1_200;
    const margin = 900;
    expect(wait).toBeLessThan(TEST_LIMIT);
    const started = performance.now();
    const listening = listenMarked({ retryable: true }, wait);
    await held(workspace, 1);
    await new Promise((resolve) => setTimeout(resolve, pause));

    await reset(workspace);

    const answer = await listening;
    const took = performance.now() - started;
    expect(answer.stubs).toBe(3);
    expect(receivedAnswer.parse(resultOf(answer))).toEqual({ notices: [], next: worker.mail.next });
    expect(took).toBeGreaterThanOrEqual(wait);
    expect(took).toBeLessThan(wait + margin);
    expect(await holdsOf(workspace)).toBe(0);
  }, 20_000);

  it("still ends with the mail that comes during the second hold, inside the wait first asked for", async () => {
    const workspace = "reset-wait-beta";
    const { listenMarked, send } = await world(workspace);
    vi.spyOn(console, "info").mockImplementation(() => {});
    const wait = 2_500;
    const started = performance.now();
    const listening = listenMarked({ retryable: true }, wait);
    await held(workspace, 1);
    await new Promise((resolve) => setTimeout(resolve, 500));

    await reset(workspace);
    await held(workspace, 1);
    const sent = await send();

    const answer = await listening;
    expect(answer.stubs).toBe(3);
    expect(receivedAnswer.parse(resultOf(answer)).notices.map(({ message }) => message)).toEqual([sent.message]);
    expect(performance.now() - started).toBeLessThan(wait);
  }, 20_000);

  it("is answered 503 host_unavailable when the second try is cut off too", async () => {
    const workspace = "reset-beta";
    const { listenMarked, listen, send } = await world(workspace);
    const notices = vi.spyOn(console, "info").mockImplementation(() => {});
    const faults = vi.spyOn(console, "error").mockImplementation(() => {});
    const listening = listenMarked({ retryable: true }, RECEIVE_WAIT_MAX);
    await held(workspace, 1);

    await reset(workspace);
    await held(workspace, 1);
    await reset(workspace);

    expect(await listening).toEqual({
      stubs: 2,
      status: 503,
      retryAfter: "1",
      body: { error: { code: "host_unavailable" } },
    });
    expect(notices).toHaveBeenCalledTimes(2);
    expect(faults).not.toHaveBeenCalled();
    const sent = await send();
    const received = receivedAnswer.parse(resultOf(await listen({ wait: RECEIVE_WAIT_MAX })));
    expect(received.notices.map(({ message }) => message)).toEqual([sent.message]);
  }, 20_000);

  it("is not asked again when the platform marks it overloaded, and is answered as a fault", async () => {
    const workspace = "reset-gamma";
    const { listenMarked } = await world(workspace);
    const notices = vi.spyOn(console, "info").mockImplementation(() => {});
    const faults = vi.spyOn(console, "error").mockImplementation(() => {});
    // A reset of a held receive reaches the Worker as its socket's close,
    // which carries no mark, so the throw here comes before any hold.
    const listening = listenMarked({ retryable: true, overloaded: true }, RECEIVE_WAIT_MAX, "throws");

    expect(await listening).toEqual({
      stubs: 1,
      status: 500,
      retryAfter: null,
      body: { error: { code: "fault" } },
    });
    expect(await holdsOf(workspace)).toBe(0);
    expect(notices).not.toHaveBeenCalled();
    expect(faults).toHaveBeenCalledTimes(1);
  }, 20_000);
});

describe("the time spent on a wait, as the Worker tells the object", () => {
  it("leaves the object holding only what is left of the wait asked for", async () => {
    const workspace = "spent-alpha";
    const { listenSpent } = await world(workspace);

    const answer = await listenSpent({ wait: 2_000, spent: "1000", to: "object" });

    // The object's two asks take some milliseconds off what is left too
    // (#480). The bound below is loose, so a busy machine cannot fail it; the
    // exact sums are held with a clock of the test's own, in receive-hold.test.ts.
    expect([answer.status, answer.body]).toEqual([101, null]);
    expect(Number(answer.holdFor)).toBeGreaterThan(500);
    expect(Number(answer.holdFor)).toBeLessThanOrEqual(1_000);
  }, 20_000);

  it("takes the time its asks took, on the object's own clock, off the hold", async () => {
    const workspace = "spent-delta";
    const { listenSpent } = await world(workspace);
    // Each read of the clock from here on finds 100 ms more gone than the
    // last, as asks that slow would: the object reads it at least twice.
    const real = Date.now.bind(Date);
    let reads = 0;
    vi.spyOn(Date, "now").mockImplementation(() => {
      reads += 1;
      return real() + reads * 100;
    });

    const answer = await listenSpent({ wait: 2_000, spent: "1000", to: "object" });

    expect([answer.status, answer.body]).toEqual([101, null]);
    expect(Number(answer.holdFor)).toBeLessThanOrEqual(900);
  }, 20_000);

  it("has the object answer at once, without a hold, when the whole wait has gone", async () => {
    const workspace = "spent-beta";
    const { listenSpent, worker } = await world(workspace);
    const started = performance.now();

    const answer = await listenSpent({ wait: 2_000, spent: "2000", to: "object" });

    expect(receivedAnswer.parse(resultOf(answer))).toEqual({ notices: [], next: worker.mail.next });
    expect(performance.now() - started).toBeLessThan(1_000);
  }, 20_000);

  it("changes nothing when a caller sends it to the Worker: the hold lasts the wait asked for", async () => {
    const workspace = "spent-gamma";
    const { listenSpent, worker } = await world(workspace);
    const started = performance.now();

    const answers = [
      await listenSpent({ wait: 1_000, spent: "1000", to: "worker" }),
      await listenSpent({ wait: 1_000, spent: "not a number", to: "worker" }),
    ];

    for (const answer of answers) {
      expect(receivedAnswer.parse(resultOf(answer))).toEqual({ notices: [], next: worker.mail.next });
    }
    expect(performance.now() - started).toBeGreaterThanOrEqual(2_000);
  }, 20_000);
});

describe("the cap on holds", () => {
  /**
   * Takes `count` holds in the workspace's object on positions no receive
   * waits for. Their far ends are never accepted, as no Worker holds them, so
   * nothing is ever sent on them: a send on such a socket waits for ever.
   */
  function fill(workspace: string, count: number): Promise<void> {
    return runInDurableObject(stubOf(workspace), async ({ holds }: WorkspaceObject) => {
      for (let index = 0; index < count; index += 1)
        holds.accept(new WebSocketPair()[1], { position: `elsewhere-${index}`, until: Date.now() + 600_000 });
    });
  }

  it(`holds a receive that is the ${HOLDS_MAX}th`, async () => {
    const workspace = "cap-alpha";
    const { listen, send } = await world(workspace);
    await fill(workspace, HOLDS_MAX - 1);
    const listening = listen({ wait: RECEIVE_WAIT_MAX });
    await held(workspace, HOLDS_MAX);

    const sent = await send();

    expect(receivedAnswer.parse(resultOf(await listening)).notices.map(({ message }) => message)).toEqual([
      sent.message,
    ]);
    await evictDurableObject(stubOf(workspace));
  }, 20_000);

  it("answers a receive past the cap at once, empty, without a hold", async () => {
    const workspace = "cap-beta";
    const { listen, worker } = await world(workspace);
    await fill(workspace, HOLDS_MAX);

    const answer = await listen({ wait: RECEIVE_WAIT_MAX });

    expect(receivedAnswer.parse(resultOf(answer))).toEqual({ notices: [], next: worker.mail.next });
    expect(await holdsOf(workspace)).toBe(HOLDS_MAX);
    await evictDurableObject(stubOf(workspace));
  }, 20_000);

  it(`holds a receive that is its position's ${HOLDS_PER_POSITION_MAX}th, and answers one past that at once`, async () => {
    const workspace = "cap-gamma";
    const { listen, send, worker } = await world(workspace);
    const started = performance.now();
    const before = Array.from({ length: HOLDS_PER_POSITION_MAX - 1 }, () => listen({ wait: RECEIVE_WAIT_MAX }));
    await held(workspace, HOLDS_PER_POSITION_MAX - 1);
    const atTheCap = listen({ wait: RECEIVE_WAIT_MAX });
    await held(workspace, HOLDS_PER_POSITION_MAX);

    const pastTheCap = await listen({ wait: RECEIVE_WAIT_MAX });
    const sent = await send();

    expect(receivedAnswer.parse(resultOf(pastTheCap))).toEqual({ notices: [], next: worker.mail.next });
    for (const answer of await Promise.all([...before, atTheCap])) {
      expect(receivedAnswer.parse(resultOf(answer)).notices.map(({ message }) => message)).toEqual([sent.message]);
    }
    // Answered by the notice, not by the final ask at the limit, which would find the mail too.
    expect(performance.now() - started).toBeLessThan(TEST_LIMIT);
    await evictDurableObject(stubOf(workspace));
  }, 20_000);

  it(`takes the ${HOLDS_PER_POSITION_MAX}th place of a hold whose caller went away, and answers one past that at once`, async () => {
    const workspace = "cap-delta";
    const { listen, send, worker } = await world(workspace);
    const started = performance.now();
    const going = new AbortController();
    const leaving = listen({ wait: RECEIVE_WAIT_MAX, signal: going.signal }).catch(() => "gone");
    const before = Array.from({ length: HOLDS_PER_POSITION_MAX - 1 }, () => listen({ wait: RECEIVE_WAIT_MAX }));
    await held(workspace, HOLDS_PER_POSITION_MAX);
    going.abort();
    await leaving;
    await held(workspace, HOLDS_PER_POSITION_MAX - 1);

    const atTheCap = listen({ wait: RECEIVE_WAIT_MAX });
    await held(workspace, HOLDS_PER_POSITION_MAX);
    const pastTheCap = await listen({ wait: RECEIVE_WAIT_MAX });
    const sent = await send();

    expect(receivedAnswer.parse(resultOf(pastTheCap))).toEqual({ notices: [], next: worker.mail.next });
    for (const answer of await Promise.all([...before, atTheCap])) {
      expect(receivedAnswer.parse(resultOf(answer)).notices.map(({ message }) => message)).toEqual([sent.message]);
    }
    // Answered by the notice, not by the final ask at the limit, which would find the mail too.
    expect(performance.now() - started).toBeLessThan(TEST_LIMIT);
    await evictDurableObject(stubOf(workspace));
  }, 20_000);
});

describe("a hold while its object sleeps", () => {
  it("is answered within a second of a send from the object's next instance", async () => {
    const workspace = "sleep-alpha";
    const { listen, send } = await world(workspace);
    const listening = listen({ wait: RECEIVE_WAIT_MAX });
    await held(workspace, 1);

    await evictDurableObject(stubOf(workspace));
    const started = Date.now();
    const sent = await send();
    const answer = await listening;

    expect(Date.now() - started).toBeLessThan(1_000);
    expect(receivedAnswer.parse(resultOf(answer)).notices.map(({ message }) => message)).toEqual([sent.message]);
    expect(await holdsOf(workspace)).toBe(0);
    await evictDurableObject(stubOf(workspace));
  }, 20_000);

  it("leaves the object no alarm while it holds", async () => {
    const workspace = "sleep-beta";
    const { listen } = await world(workspace);
    const going = new AbortController();
    const listening = listen({ wait: RECEIVE_WAIT_MAX, signal: going.signal }).catch(() => "gone");
    await held(workspace, 1);

    const alarm = await runInDurableObject(stubOf(workspace), (_object: WorkspaceObject, state) =>
      state.storage.getAlarm(),
    );

    expect(alarm).toBeNull();
    going.abort();
    await listening;
    await evictDurableObject(stubOf(workspace));
  }, 20_000);
});

describe("a receive that carries the Worker's marks from outside", () => {
  it("is held by its own body, not the one the marks carry, and answered over HTTP", async () => {
    const workspace = "forged-alpha";
    const { send, worker } = await world(workspace);
    const forged = btoa(JSON.stringify({ topology: "build", after: worker.mail.next, wait: 0 }));
    const started = performance.now();

    const listening = post(workspace, {
      operation: "receive",
      authorization: `Bearer ${worker.mailboxToken.text}`,
      body: { topology: "build", after: worker.mail.next, wait: RECEIVE_WAIT_MAX },
      headers: { [HOLD_HEADER]: HOLD_OVER_SOCKET, [HOLD_BODY_HEADER]: forged },
    });
    await held(workspace, 1);
    const sent = await send();
    const answer = await listening;

    expect(answer.status).toBe(200);
    expect(receivedAnswer.parse(resultOf(answer)).notices.map(({ message }) => message)).toEqual([sent.message]);
    // Answered by the notice, not by the final ask at the limit, which would find the mail too.
    expect(performance.now() - started).toBeLessThan(TEST_LIMIT);
    await evictDurableObject(stubOf(workspace));
  }, 20_000);

  it("is answered over HTTP, and held nowhere, when it asks to upgrade as well", async () => {
    const workspace = "forged-gamma";
    const { worker } = await world(workspace);

    const answer = await post(workspace, {
      operation: "receive",
      authorization: `Bearer ${worker.mailboxToken.text}`,
      body: { topology: "build", after: worker.mail.next, wait: RECEIVE_WAIT_MAX },
      headers: { [HOLD_HEADER]: HOLD_OVER_SOCKET, [HOLD_BODY_HEADER]: btoa("{}"), upgrade: "websocket" },
    });

    // The runtime sends a fetch that asks to upgrade as a GET, which no route takes.
    expect(answer).toEqual({ status: 405, body: { error: { code: "method_not_allowed" } } });
    expect(await holdsOf(workspace)).toBe(0);
    await evictDurableObject(stubOf(workspace));
  }, 20_000);

  it("is answered over HTTP when it is not a receive, and held nowhere", async () => {
    const workspace = "forged-beta";
    const { worker } = await world(workspace);

    const answer = await post(workspace, {
      operation: "send",
      authorization: `Bearer ${worker.mailboxToken.text}`,
      body: { commandId: "forged-send" },
      headers: { [HOLD_HEADER]: HOLD_OVER_SOCKET, [HOLD_BODY_HEADER]: btoa("{}"), upgrade: "websocket" },
    });

    expect(answer.status).not.toBe(101);
    expect(await holdsOf(workspace)).toBe(0);
    await evictDurableObject(stubOf(workspace));
  }, 20_000);
});

describe("a held socket the platform reports to the object (#481)", () => {
  /**
   * Accepts a hold inside the workspace's object, ends it as `end` does, and
   * says whether the object's end is still open and how many places its
   * position holds before and after. The Worker's end stays unaccepted, since
   * a pair cannot have one end accepted by the object and the other plainly.
   */
  function heldThenEnded(workspace: string, end: (object: WorkspaceObject, socket: WebSocket) => void) {
    return runInDurableObject(stubOf(workspace), (object: WorkspaceObject) => {
      const [, objectEnd] = Object.values(new WebSocketPair());
      if (objectEnd === undefined) throw new Error("The pair has no two ends");
      object.holds.accept(objectEnd, { position: "reported", until: Date.now() + 600_000 });
      const before = object.holds.open("reported");
      end(object, objectEnd);
      return { before, after: object.holds.open("reported"), open: objectEnd.readyState === WebSocket.OPEN };
    });
  }

  it("answers a real close frame from the Worker after a held receive (#679)", async () => {
    const workspace = "held-close-reply";
    const { worker } = await world(workspace);
    const headers = new Headers({
      "content-type": "application/json",
      authorization: `Bearer ${worker.mailboxToken.text}`,
    });
    const body = JSON.stringify({ topology: "build", after: worker.mail.next, wait: RECEIVE_WAIT_MAX });
    markForHold(headers, new TextEncoder().encode(body));
    const response = await stubOf(workspace).fetch(new Request(`${ORIGIN}/v1/receive`, { headers }));
    const socket = response.webSocket;
    if (!socket) throw new Error("Expected a held receive");
    const closed = new Promise<CloseEvent>((resolve) => socket.addEventListener("close", resolve));
    socket.accept();
    socket.close(1000, "limit");
    expect((await closed).code).toBe(1000);
    expect(await holdsOf(workspace)).toBe(0);
  });

  it("closes a socket the platform reports broken, which then holds no place", async () => {
    expect(await heldThenEnded("socket-error", (object, socket) => object.webSocketError(socket))).toEqual({
      before: 1,
      after: 0,
      open: false,
    });
  });

  it("holds no place for a socket past its deadline on the object's own clock", async () => {
    const counted = await runInDurableObject(stubOf("socket-deadline"), (object: WorkspaceObject) => {
      const [, objectEnd] = Object.values(new WebSocketPair());
      if (objectEnd === undefined) throw new Error("The pair has no two ends");
      object.holds.accept(objectEnd, { position: "reported", until: Date.now() - 1 });
      return object.holds.open("reported");
    });

    expect(counted).toBe(0);
  });

  it("closes its end of a socket the Worker closed, which then holds no place", async () => {
    expect(await heldThenEnded("socket-close", (object, socket) => object.webSocketClose(socket))).toEqual({
      before: 1,
      after: 0,
      open: false,
    });
  });
});

// Seed overdue deliveries directly to avoid waiting for the minimum 15 minutes.
// The ordinary delivery supplies the stamp and sits behind the cursor.
async function overdue(workspace: string, count: number) {
  const team = await world(workspace);
  await team.send();
  const creation = (await log(workspace)).find((e) => e.type === "DeliveryCreated");
  if (creation === undefined) throw new Error("Expected a creation");
  const seed = (start: number, size: number) =>
    runInDurableObject(stubOf(workspace), ({ storage }) =>
      storage.transaction(async (tx) => {
        for (let i = start; i < start + size; i++) {
          const stream = { kind: "delivery", id: `late-${i}` };
          const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = creation;
          const appended = await appendEvents(tx, {
            stream,
            expectedVersion: 0,
            recordedAt,
            events: [{ ...event, stream, payload: { ...event.payload, collectBy: creation.occurredAt } }],
          });
          if (!appended.ok) throw new Error(appended.error.code);
          await projectEvents(tx, { projectors: PROJECTORS, events: appended.value });
          await tx.exec("INSERT INTO due (kind,stream_id,due_at) VALUES ('collection',?,?)", [
            stream.id,
            creation.occurredAt + 1,
          ]);
        }
      }),
    );
  await seed(0, count);
  return { ...team, after: creation.sequence, seed };
}
const remaining = (workspace: string) =>
  runInDurableObject(stubOf(workspace), ({ storage }) =>
    storage.transaction((tx) => tx.query("SELECT stream_id FROM due WHERE kind = 'collection'", [])),
  );

it.each([16, 17])("caps immediate and held receives independently with %i late deliveries", async (count) => {
  for (const wait of [0, 1500]) {
    const workspace = `cap-${count}-${wait}`;
    const { listen, after } = await overdue(workspace, count);
    const answer = await listen({ wait, after });
    expect(resultOf(answer)).toMatchObject({ notices: [] });
    expect((await log(workspace)).filter((e) => e.type === "DeliveryReturned")).toHaveLength(16);
    expect(await remaining(workspace)).toHaveLength(count - 16);
    if (count > 16) {
      await listen({ wait: 0, after });
      expect(await remaining(workspace)).toHaveLength(0);
    }
  }
});

it("spends only the last return on wake and still delivers fresh mail", async () => {
  const workspace = "partial-cap";
  const { listen, after, seed, send } = await overdue(workspace, 15);
  const waiting = listen({ wait: RECEIVE_WAIT_MAX, after });
  await held(workspace, 1);
  await seed(15, 2);
  const fresh = await send();
  const answer = receivedAnswer.parse(resultOf(await waiting));
  expect(answer.notices.map((n) => n.delivery)).toEqual(fresh.deliveries);
  expect(await remaining(workspace)).toHaveLength(1);
});
it("retries a lost answer without spending a second batch", async () => {
  const workspace = "retry-cap";
  const { listenMarked, after, send } = await overdue(workspace, 17);
  const fresh = await send();
  const answer = await listenMarked({ retryable: true }, 0, "lost", after);
  expect(answer.stubs).toBe(2);
  expect(receivedAnswer.parse(resultOf(answer)).notices.map((n) => n.delivery)).toEqual(fresh.deliveries);
  expect(await remaining(workspace)).toHaveLength(1);
});
