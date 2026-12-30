import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { giveDrain } from "../../test-support/http/draining-session.ts";
import { type Core, type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import { deliveryCreated, sendingAt } from "../../test-support/message/message-world.ts";
import { command, made } from "../../test-support/topology/topology-world.ts";
import { deliveryId } from "../delivery-id/delivery-id.ts";
import { DUE_RETRY, returnsDueAt } from "../due/due.ts";
import type { AssertedBy, NewEvent } from "../event/event.ts";
import type { Host } from "../host/host.ts";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  reportedInAnswer,
} from "../http-operations/http-operations.ts";
import type { JsonObject } from "../json/json.ts";
import type { DeliveryRecipient } from "../message-party/message-party.ts";
import { positionId } from "../position-id/position-id.ts";
import type { Storage } from "../storage/storage.ts";
import { instant } from "../time/time.ts";

// Given mail open to one session of a worker's position, when a later
// session is bound to the position, then the binding marks that mail due to
// go back at once and asks wake for it, and the alarm's run returns it to its
// sender as `session_replaced`, taken when the replaced session had acked its
// receipt, and takes the mark away once it finds none left (#360, part 4).

let world: HttpWorld;
let lead: string;
let worker: string;
beforeEach(async () => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
  const applied = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        {
          commandId: "apply",
          topology: "build",
          baseVersion: 0,
          document: { topology: "build", teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } },
        },
        ADA,
      ),
    ),
  );
  const idOf = (key: string): string => {
    const found = applied.positions.find((each) => each.key === key);
    if (found === undefined) throw new Error(`The apply made no position ${key}`);
    return found.id;
  };
  lead = idOf("payments/lead");
  worker = idOf("payments/worker");
  await reportIn(lead, 1);
  await reportIn(worker, 1);
});
afterEach(() => world.dispose());

const ADA = { person: "ada-credential" } as const;
/** The world's own time, at which its calls are served unless a test says otherwise. */
const NOW = 10_000;

/** An enrolment code issued for `position`, for its `generation`th session. */
async function issueCode(position: string, generation: number): Promise<string> {
  const issued = issuedEnrolmentCodeAnswer.parse(
    resultOf(
      await world.post(
        "issue_enrolment_code",
        { commandId: `issue-${generation}-${position}`, topology: "build", position },
        ADA,
      ),
    ),
  );
  return issued.code;
}

/** Reports a session in to `position` with a code of its own, as its `generation`th. */
async function reportIn(position: string, generation: number): Promise<void> {
  const code = await issueCode(position, generation);
  const reported = reportedInAnswer.parse(
    resultOf(await world.post("report_in", { commandId: `report-${generation}-${position}`, code })),
  );
  if (reported.generation !== generation) throw new Error(`Reported in as ${reported.generation}`);
}

/** How far a given delivery got before the binding: created, handed over, receipt acked or done. */
type Reached = "created" | "handed_over" | "receipt_acked" | "done";

/**
 * Gives a delivery from the lead's first session to the worker, to the
 * session of `generation` or to the position when it is absent, and the
 * events that take it as far as `reached`, as the routes would record them;
 * the inbox is rebuilt from the log on the next call, since given events
 * reach no projector.
 */
async function giveMail(id: string, to: { readonly generation?: number; readonly reached: Reached }): Promise<void> {
  const recipient: DeliveryRecipient =
    to.generation === undefined
      ? { kind: "position", position: made(positionId(worker)) }
      : { kind: "session", position: made(positionId(worker)), generation: to.generation };
  const created = deliveryCreated(id, recipient, `message-${id}`);
  const session = to.generation === undefined ? {} : { generation: to.generation };
  const along: NewEvent[] = [
    {
      ...created,
      payload: { ...created.payload, sender: { kind: "position", position: made(positionId(lead)), generation: 1 } },
    },
  ];
  const by: AssertedBy = { kind: "position", id: worker };
  const step = (
    type: string,
    v: number,
    payload: JsonObject,
    asserted: AssertedBy = { kind: "control_plane" },
  ): NewEvent =>
    ({
      type,
      v,
      stream: { kind: "delivery", id },
      assertedBy: asserted,
      occurredAt: made(instant(6_000)),
      commandId: command(`${type}-${id}`),
      payload,
    }) as const;
  if (to.reached !== "created") along.push(step("DeliveryHandedOver", 1, { route: "receive", ...session }));
  if (to.reached === "receipt_acked" || to.reached === "done") along.push(step("ReceiptAcked", 1, session, by));
  if (to.reached === "done") along.push(step("ProcessingAcked", 2, session, by));
  await world.core((core, host) =>
    host.storage.transaction(async (tx) => {
      const appended = await core.appendEvents(tx, {
        stream: { kind: "delivery", id },
        expectedVersion: 0,
        recordedAt: made(instant(6_000)),
        events: along,
      });
      if (!appended.ok) throw new Error(`Given events did not append: ${appended.error.code}`);
      await tx.exec("DELETE FROM projector_versions WHERE projector = 'inbox'", []);
    }),
  );
}

/** The delivery's state as its model holds it, and when returned, its return's recipient as the log records it. */
async function statusOf(id: string): Promise<string> {
  return world.core((core, host) =>
    host.storage.transaction(async (tx) => {
      const { state } = (await core.load(tx, core.Delivery, made(deliveryId(id)))).model;
      if (state.status !== "returned") return state.status;
      const stream = await core.readStream(tx, { kind: "delivery", id });
      const { recipient } = returnedPayload.parse(stream[stream.length - 1]?.payload);
      return recipient.taken === undefined
        ? `returned: ${recipient.reason}`
        : `returned: ${recipient.reason}, taken ${recipient.taken}`;
    }),
  );
}

// What a test reads of a `DeliveryReturned` payload, the model's own schema being the delivery's to check.
const returnedPayload = z.object({
  recipient: z.object({ reason: z.string(), taken: z.boolean().exactOptional() }),
});

async function sessionReturnsMarks(): Promise<readonly unknown[]> {
  return world.core((_core, host) =>
    host.storage.transaction((tx) => tx.query("SELECT stream_id, due_at FROM due WHERE kind = 'session_returns'", [])),
  );
}

/** The alarm's call: fires the fake wake at `at` and runs `runDue` at that time, as the host does. */
async function alarm(at: number, storage?: (core: Core, host: Host) => Storage): Promise<void> {
  world.host.wake.fire(made(instant(at)));
  await world.core(
    (core, host, context) =>
      core.runDue(storage === undefined ? host : { ...host, storage: storage(core, host) }, {
        context,
        passedOver: (passed) => {
          throw new Error(`A mark was passed over: ${JSON.stringify(passed)}`);
        },
      }),
    at,
  );
}

describe("a binding over mail open to an earlier session", () => {
  it("marks it due at once and asks wake, and the alarm returns it as replaced, taken once receipt was acked", async () => {
    await giveMail("created", { generation: 1, reached: "created" });
    await giveMail("handed", { generation: 1, reached: "handed_over" });
    await giveMail("receipt", { generation: 1, reached: "receipt_acked" });
    await giveMail("done", { generation: 1, reached: "done" });
    await giveMail("the-position", { reached: "created" });
    const asked = world.host.wake.asked.length;

    await reportIn(worker, 2);

    expect(await sessionReturnsMarks()).toEqual([{ stream_id: worker, due_at: NOW }]);
    expect(world.host.wake.asked.slice(asked)).toContain(NOW);

    await alarm(NOW);

    expect(await statusOf("created")).toBe("returned: session_replaced, taken false");
    expect(await statusOf("handed")).toBe("returned: session_replaced, taken false");
    expect(await statusOf("receipt")).toBe("returned: session_replaced, taken true");
    expect(await statusOf("done")).toBe("processing_acked");
    // Handed over to the new session at its report-in, as a position's open mail is.
    expect(await statusOf("the-position")).toBe("handed_over");
    expect(await sessionReturnsMarks()).toEqual([]);
  });

  it("returns replaced mail even if the last session ended outside a drain before the alarm (#577)", async () => {
    await giveMail("receipt", { generation: 1, reached: "receipt_acked" });
    await reportIn(worker, 2);
    expect(await sessionReturnsMarks()).toEqual([{ stream_id: worker, due_at: NOW }]);

    // Give the retirement that a later writer will append. The binding's
    // alarm must still return mail sent to generation 1 when generation 2 ends.
    await world.core((core, host) =>
      host.storage.transaction(async (tx) => {
        const stream = { kind: "position", id: worker };
        const recordedAt = made(instant(NOW));
        const appended = await core.appendEvents(tx, {
          stream,
          expectedVersion: (await core.readStream(tx, stream)).length,
          recordedAt,
          events: [
            {
              stream,
              type: "PositionRetired",
              v: 2,
              commandId: command("retire-worker"),
              occurredAt: recordedAt,
              assertedBy: { kind: "control_plane" },
              payload: { topologyVersion: 1, ended: { by: "hand_over", generation: 2 } },
            },
          ],
        });
        expect(appended.ok).toBe(true);
      }),
    );

    await alarm(NOW);

    expect(await statusOf("receipt")).toBe("returned: session_replaced, taken true");
    expect(await sessionReturnsMarks()).toEqual([]);
  });

  it("marks nothing when no earlier session's mail is open: a first binding's, the position's, or mail done with", async () => {
    await giveMail("the-position", { reached: "handed_over" });
    await giveMail("done", { generation: 1, reached: "done" });

    await reportIn(worker, 2);

    expect(await sessionReturnsMarks()).toEqual([]);
  });

  it("leaves the new session's own mail, and the mark it finds, as they are", async () => {
    await giveMail("first", { generation: 1, reached: "created" });
    await reportIn(worker, 2);
    await giveMail("second", { generation: 2, reached: "created" });
    // A mark already there, due later than the binding, is kept: one run returns all of it.
    await world.core((_core, host) =>
      host.storage.transaction((tx) => tx.exec("UPDATE due SET due_at = ? WHERE kind = 'session_returns'", [NOW + 5])),
    );

    await reportIn(worker, 3);

    expect(await sessionReturnsMarks()).toEqual([{ stream_id: worker, due_at: NOW + 5 }]);
    await alarm(NOW + 5);
    expect(await statusOf("first")).toBe("returned: session_replaced, taken false");
    expect(await statusOf("second")).toBe("returned: session_replaced, taken false");
    expect(await sessionReturnsMarks()).toEqual([]);
  });

  it("returns every earlier session's mail in one run, when two bindings came before it", async () => {
    await giveMail("first", { generation: 1, reached: "receipt_acked" });
    await reportIn(worker, 2);
    await giveMail("second", { generation: 2, reached: "handed_over" });
    await reportIn(worker, 3);
    await giveMail("third", { generation: 3, reached: "created" });

    expect(await sessionReturnsMarks()).toEqual([{ stream_id: worker, due_at: NOW }]);
    await alarm(NOW);

    expect(await statusOf("first")).toBe("returned: session_replaced, taken true");
    expect(await statusOf("second")).toBe("returned: session_replaced, taken false");
    expect(await statusOf("third")).toBe("created");
    expect(await sessionReturnsMarks()).toEqual([]);
  });

  // The run reads, returns, and then looks again in a transaction of its
  // own: a binding between replaces the session whose mail it left, and that
  // binding's mark found the run's there, so only the look keeps it.
  it("moves its mark a retry on when a binding comes between its returns and its look, and returns that mail then", async () => {
    await giveMail("first", { generation: 1, reached: "created" });
    await reportIn(worker, 2);
    await giveMail("second", { generation: 2, reached: "created" });
    const code = await issueCode(worker, 3);
    let transactions = 0;
    // The binding is a call of the run's own, in the run's own call, since
    // two calls at once would lock the store; it is made through the store
    // unwrapped, as another request would make it.
    const between = (core: Core, host: Host): Storage => ({
      transaction: async (work) => {
        transactions += 1;
        // The run's look again is the fourth: the marks' read, its own read, then the one return's.
        if (transactions === 4) {
          const reported = await core.reportIn(host, {
            command: { commandId: command("report-3"), code: new core.Secret(code) },
            context: sendingAt(NOW, "third"),
            returns: "passed_over",
          });
          if (!reported.ok) throw new Error(`The third report-in was refused: ${reported.error.code}`);
        }
        return host.storage.transaction(work);
      },
    });

    await alarm(NOW, between);

    expect(await statusOf("first")).toBe("returned: session_replaced, taken false");
    expect(await statusOf("second")).toBe("created");
    expect(await sessionReturnsMarks()).toEqual([{ stream_id: worker, due_at: NOW + DUE_RETRY }]);

    await alarm(NOW + DUE_RETRY);

    expect(await statusOf("second")).toBe("returned: session_replaced, taken false");
    expect(await sessionReturnsMarks()).toEqual([]);
  });
});

// Given mail of a replaced session and of the session that replaced it, both
// with receipt acked, when that last session hands over and the binding's
// run comes before the hand-over's returns, after them, or between the
// hand-over cut off before its returns and the returns' own run, then each
// delivery goes back once with the reason its own session ended by: the
// replaced session's as `session_replaced`, which a retirement after it does
// not change, and the last session's as `hand_over` (#360, part 4).
describe("an earlier session's mail once its position retires", () => {
  beforeEach(async () => {
    await giveMail("first", { generation: 1, reached: "receipt_acked" });
    await reportIn(worker, 2);
    await giveMail("second", { generation: 2, reached: "receipt_acked" });
    await giveDrain(world, { lead, worker, generation: 2 });
  });

  /** The second session's hand-over, through `storage` when given, as the route runs it. */
  function handOver(storage?: (core: Core, host: Host) => Storage): Promise<unknown> {
    return world.core((core, host, context) =>
      core.handOver(storage === undefined ? host : { ...host, storage: storage(core, host) }, {
        command: { commandId: command("hand-over"), position: made(positionId(worker)), generation: 2 },
        context,
      }),
    );
  }

  const EACH_AS_ENDED = { first: "returned: session_replaced, taken true", second: "returned: hand_over, taken true" };

  async function reasons(): Promise<Record<string, string>> {
    return { first: await statusOf("first"), second: await statusOf("second") };
  }

  it("gives each its own session's ending when the hand-over returns both before the binding's run", async () => {
    await handOver();

    expect(await reasons()).toEqual(EACH_AS_ENDED);
    await alarm(returnsDueAt(made(instant(NOW))));
    expect(await reasons()).toEqual(EACH_AS_ENDED);
    expect(await sessionReturnsMarks()).toEqual([]);
  });

  it("gives each its own session's ending when the binding's run comes before the hand-over", async () => {
    await alarm(NOW);
    expect(await statusOf("first")).toBe(EACH_AS_ENDED.first);
    expect(await statusOf("second")).toBe("receipt_acked");

    await handOver();

    expect(await reasons()).toEqual(EACH_AS_ENDED);
    expect(await sessionReturnsMarks()).toEqual([]);
  });

  it("returns the replaced session's mail at the binding's run after the position retired, before the hand-over's returns run", async () => {
    let transactions = 0;
    // Cut off as a restart would cut it, once the hand-over's command is
    // stored and before the read its returns begin with.
    const cutOff = (_core: Core, host: Host): Storage => ({
      transaction: async (work) => {
        transactions += 1;
        if (transactions === 2) throw new Error("cut off");
        return host.storage.transaction(work);
      },
    });
    await expect(handOver(cutOff)).rejects.toThrow("cut off");
    expect(await statusOf("first")).toBe("receipt_acked");

    // Due at once, before the hand-over's returns, which are due a retry on.
    await alarm(NOW);

    expect(await statusOf("first")).toBe(EACH_AS_ENDED.first);
    expect(await statusOf("second")).toBe("receipt_acked");
    expect(await sessionReturnsMarks()).toEqual([]);

    await alarm(returnsDueAt(made(instant(NOW))));

    expect(await reasons()).toEqual(EACH_AS_ENDED);
  });
});
