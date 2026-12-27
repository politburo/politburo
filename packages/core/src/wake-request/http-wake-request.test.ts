import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import { made } from "../../test-support/topology/topology-world.ts";
import { DUE_RETRY, markDue } from "../due/due.ts";
import type { StoredEvent } from "../event/event.ts";
import type { Host } from "../host/host.ts";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  reportedInAnswer,
  sentAnswer,
} from "../http-operations/http-operations.ts";
import { CONTACT_GRANULARITY, PRESENCE_WINDOW } from "../last-heard/last-heard.ts";
import { positionId } from "../position-id/position-id.ts";
import { noProviders, providerCode, WAKE_ANSWER_WAIT, wakeMethod } from "../providers/providers.ts";
import type { PassedOver } from "../run-due/run-due.ts";
import type { Storage } from "../storage/storage.ts";
import { instant } from "../time/time.ts";
import { TELL_AFTER, UNREAD_GAP } from "../unattended/unattended.ts";
import { askWake, expireWakeAnswer, wakeWait } from "./wake-request.ts";

// Given a lead and a worker whose session reported in and was not heard from
// again, when mail sent to the worker lies unattended until its asks lapse,
// then the lapse, recorded with no session present, marks the position
// `wake`; the alarm's run of that mark asks the host which methods it offers,
// records `WakeRequested` for the first before calling the provider, and then
// the answer, `WakeAccepted` or `WakeRejected`; a request with no answer is
// recorded `WakeExpired` once it has waited `WAKE_ANSWER_WAIT`, and the
// provider is never called twice (#14, step 3).

type Session = { readonly position: string; readonly token: string; readonly mailboxToken: string };

const ADA = { person: "ada-credential" } as const;
const TEAMS = { payments: { lead: { role: "lead" }, worker: { role: "worker" }, helper: { role: "worker" } } };
const NOW = 10_000;
/** The first instant mail sent at {@link NOW} to a session that never asked has been unattended for {@link TELL_AFTER}. */
const MAIL_DUE = NOW + UNREAD_GAP + 1 + TELL_AFTER;
/** When the request made at {@link MAIL_DUE} has waited {@link WAKE_ANSWER_WAIT}. */
const ANSWER_DUE = MAIL_DUE + WAKE_ANSWER_WAIT;
const METHOD = made(wakeMethod("routine-builders"));

let world: HttpWorld;
let lead: Session;
let worker: Session;
let helperId: string;
beforeEach(async () => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
  const applied = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: "apply", topology: "build", baseVersion: 0, document: { topology: "build", teams: TEAMS } },
        ADA,
      ),
    ),
  );
  const idOf = (key: string): string => {
    const found = applied.positions.find((each) => each.key === key);
    if (found === undefined) throw new Error(`The apply made no position ${key}`);
    return found.id;
  };
  lead = await reportIn(idOf("payments/lead"));
  worker = await reportIn(idOf("payments/worker"));
  helperId = idOf("payments/helper");
});
afterEach(() => world.dispose());

async function reportIn(position: string): Promise<Session> {
  const issued = issuedEnrolmentCodeAnswer.parse(
    resultOf(
      await world.post("issue_enrolment_code", { commandId: `issue-${position}`, topology: "build", position }, ADA),
    ),
  );
  const reported = reportedInAnswer.parse(
    resultOf(await world.post("report_in", { commandId: `report-${position}`, code: issued.code }, {})),
  );
  return { position, token: reported.token, mailboxToken: reported.mailboxToken.text };
}

async function sendToWorker(): Promise<void> {
  sentAnswer.parse(
    resultOf(
      await world.post(
        "send",
        {
          commandId: "mail",
          topology: "build",
          to: { kind: "position", position: worker.position },
          kind: "direct",
          body: "mail",
        },
        { authorization: `Bearer ${lead.token}`, now: NOW },
      ),
    ),
  );
}

/**
 * A run of `runDue` at `at`, with the host as `change` gives it, giving what
 * it passed over: the alarm's call when wake waits for `at` or earlier, and
 * otherwise a run before it, as a host that calls early or twice makes one.
 */
async function alarm(at: number, change: (host: Host) => Host = (host) => host): Promise<readonly PassedOver[]> {
  const passed: PassedOver[] = [];
  const waiting = world.host.wake.waiting;
  if (waiting !== undefined && waiting <= at) world.host.wake.fire(made(instant(at)));
  await world.core(
    (core, host, context) => core.runDue(change(host), { context, passedOver: (mark) => passed.push(mark) }),
    at,
  );
  return passed;
}

/** The lapse, recorded by the alarm at its mark, and nothing yet of its wake mark, due in the same instant. */
async function lapsed(): Promise<void> {
  await sendToWorker();
  expect(await alarm(MAIL_DUE)).toEqual([]);
  expect((await wakeEvents()).length).toBe(0);
}

async function wakeEvents(): Promise<readonly StoredEvent[]> {
  return (await world.log()).filter((event) => event.type.startsWith("Wake"));
}

const markRows = z.array(z.strictObject({ stream_id: z.string(), due_at: z.number() }));

async function marks(
  kind: "wake" | "wake_answer" | "drain",
): Promise<readonly { stream_id: string; due_at: number }[]> {
  const rows = await world.core((_core, host) =>
    host.storage.transaction((tx) => tx.query("SELECT stream_id, due_at FROM due WHERE kind = ?", [kind])),
  );
  return markRows.parse(rows);
}

function failingAt(storage: Storage, index: number): Storage {
  let count = 0;
  return {
    transaction: (work) => {
      const at = count;
      count += 1;
      return at === index ? Promise.reject(new Error("Cut off")) : storage.transaction(work);
    },
  };
}

describe("a lapse with no session present", () => {
  it("marks the position to be woken, due at once", async () => {
    await lapsed();

    expect(await marks("wake")).toEqual([{ stream_id: worker.position, due_at: MAIL_DUE }]);
  });

  it("records the request before the provider is called, and then the answer that took it", async () => {
    await lapsed();
    world.host.providers.offer([METHOD]);
    const seenAtCall: string[][] = [];
    world.host.providers.answerWith(async () => {
      seenAtCall.push((await wakeEvents()).map((event) => event.type));
      return { kind: "accepted" };
    });

    expect(await alarm(MAIL_DUE)).toEqual([]);

    expect(world.host.providers.offered).toEqual([
      {
        position: worker.position,
        topology: "build",
        key: "payments/worker",
        team: "payments",
        role: "worker",
        generation: 1,
      },
    ]);
    expect(seenAtCall).toEqual([["WakeRequested"]]);
    const [requested, accepted, ...rest] = await wakeEvents();
    expect(rest).toEqual([]);
    expect(requested).toMatchObject({
      type: "WakeRequested",
      assertedBy: { kind: "control_plane" },
      occurredAt: MAIL_DUE,
      payload: { generation: 1, method: METHOD },
    });
    const request = requested?.type === "WakeRequested" ? requested.payload.request : undefined;
    expect(world.host.providers.requested).toEqual([{ ...world.host.providers.offered[0], request, method: METHOD }]);
    expect(accepted).toMatchObject({
      type: "WakeAccepted",
      assertedBy: { kind: "provider", id: METHOD },
      payload: { request },
    });
    expect(await marks("wake")).toEqual([]);
    expect(await marks("wake_answer")).toEqual([]);
  });

  it("gives way to an earlier request's answer mark, as a clock set back leaves one", async () => {
    await lapsed();
    world.host.providers.offer([METHOD]);
    world.host.providers.answerWith(() => Promise.reject(new Error("The provider is down")));
    await world.core((_core, host) =>
      host.storage.transaction((tx) =>
        markDue(tx, {
          kind: "wake_answer",
          position: made(positionId(worker.position)),
          at: made(instant(ANSWER_DUE + WAKE_ANSWER_WAIT)),
        }),
      ),
    );

    expect((await alarm(MAIL_DUE)).map(({ kind }) => kind)).toEqual(["wake"]);

    expect((await wakeEvents()).map((event) => event.type)).toEqual(["WakeRequested"]);
    expect(await marks("wake_answer")).toEqual([{ stream_id: worker.position, due_at: ANSWER_DUE }]);
  });

  it("records a refusal with the provider's code", async () => {
    await lapsed();
    world.host.providers.offer([METHOD]);
    world.host.providers.answerWith(() =>
      Promise.resolve({ kind: "rejected", code: made(providerCode("quota_reached")) }),
    );

    await alarm(MAIL_DUE);

    expect((await wakeEvents()).map((event) => [event.type, event.payload])).toEqual([
      ["WakeRequested", expect.anything()],
      ["WakeRejected", { request: expect.any(String), reason: { kind: "refused", code: "quota_reached" } }],
    ]);
  });

  it("records a method that does not apply as a refusal not applicable, asserted by whoever judged it", async () => {
    await lapsed();
    world.host.providers.offer([METHOD]);
    world.host.providers.answerWith(() => Promise.resolve({ kind: "not_applicable", judgedBy: "provider" }));

    await alarm(MAIL_DUE);

    expect((await wakeEvents()).at(-1)).toMatchObject({
      type: "WakeRejected",
      assertedBy: { kind: "provider", id: METHOD },
      payload: { reason: { kind: "not_applicable" } },
    });
  });

  it("records an adapter's own judgement that a method does not apply as the control plane's, not the provider's", async () => {
    await lapsed();
    world.host.providers.offer([METHOD]);
    world.host.providers.answerWith(() => Promise.resolve({ kind: "not_applicable", judgedBy: "adapter" }));

    await alarm(MAIL_DUE);

    expect((await wakeEvents()).at(-1)).toMatchObject({
      type: "WakeRejected",
      assertedBy: { kind: "control_plane" },
      payload: { reason: { kind: "not_applicable" } },
    });
  });

  it("asks no wake again for the same lapse, once its request is recorded", async () => {
    await lapsed();
    world.host.providers.offer([METHOD]);
    await alarm(MAIL_DUE);
    // A wake mark written again, as a server rolled back to might have left it.
    await world.core((_core, host) =>
      host.storage.transaction((tx) =>
        tx.exec("INSERT INTO due (kind, stream_id, due_at) VALUES ('wake', ?, ?)", [worker.position, MAIL_DUE + 1]),
      ),
    );

    expect(await alarm(MAIL_DUE + 1)).toEqual([]);

    expect(world.host.providers.requested.length).toBe(1);
    expect((await wakeEvents()).map((event) => event.type)).toEqual(["WakeRequested", "WakeAccepted"]);
    expect(await marks("wake")).toEqual([]);
  });

  it("asks no wake for a session that asked for its mail since its lapse", async () => {
    await lapsed();
    world.host.providers.offer([METHOD]);
    resultOf(
      await world.post(
        "receive",
        { topology: "build", after: 0 },
        { authorization: `Bearer ${worker.mailboxToken}`, now: MAIL_DUE },
      ),
    );

    await alarm(MAIL_DUE);

    expect(world.host.providers.offered).toEqual([]);
    expect(await wakeEvents()).toEqual([]);
    expect(await marks("wake")).toEqual([]);
  });
});

describe("a session that came back", () => {
  it("is not woken when it asked for its mail while the offers were pending", async () => {
    await lapsed();
    world.host.providers.offerWith(async () => {
      resultOf(
        await world.post(
          "receive",
          { topology: "build", after: 0 },
          { authorization: `Bearer ${worker.mailboxToken}`, now: MAIL_DUE },
        ),
      );
      return [METHOD];
    });

    expect(await alarm(MAIL_DUE)).toEqual([]);

    expect(world.host.providers.offered.length).toBe(1);
    expect(world.host.providers.requested).toEqual([]);
    expect(await wakeEvents()).toEqual([]);
    expect(await marks("wake")).toEqual([]);
  });

  it("is not woken while it is present, heard from while the offers were pending, and is once it is not", async () => {
    await lapsed();
    let heard = false;
    world.host.providers.offerWith(async () => {
      if (!heard) {
        heard = true;
        resultOf(await world.post("heartbeat", {}, { authorization: `Bearer ${worker.token}`, now: MAIL_DUE }));
      }
      return [METHOD];
    });

    expect(await alarm(MAIL_DUE)).toEqual([]);

    expect(world.host.providers.requested).toEqual([]);
    expect(await wakeEvents()).toEqual([]);
    // A heartbeat puts the wake off to the end of the presence window; it does not end it.
    const gone = MAIL_DUE + PRESENCE_WINDOW + CONTACT_GRANULARITY + 1;
    expect(await marks("wake")).toEqual([{ stream_id: worker.position, due_at: gone }]);

    expect(await alarm(gone - 1)).toEqual([]);
    expect(world.host.providers.requested).toEqual([]);
    expect(await alarm(gone)).toEqual([]);
    expect((await wakeEvents()).map((event) => event.type)).toEqual(["WakeRequested", "WakeAccepted"]);
  });

  it("is not woken by the retry of a run cut off before its request, when it was heard from in between", async () => {
    await lapsed();
    world.host.providers.offer([METHOD]);
    await expect(
      world.core(
        (_core, host, context) =>
          askWake(
            { ...host, storage: failingAt(host.storage, 2) },
            { position: made(positionId(worker.position)), context, wait: wakeWait(host) },
          ),
        MAIL_DUE,
      ),
    ).rejects.toThrow("Cut off");
    resultOf(await world.post("heartbeat", {}, { authorization: `Bearer ${worker.token}`, now: MAIL_DUE + 1 }));

    await alarm(MAIL_DUE + 1);

    expect(world.host.providers.requested).toEqual([]);
    expect(await wakeEvents()).toEqual([]);
    expect(await marks("wake")).toEqual([
      { stream_id: worker.position, due_at: MAIL_DUE + 1 + PRESENCE_WINDOW + CONTACT_GRANULARITY + 1 },
    ]);
  });

  it("takes the mark away in one run on a host with no method, though a session heard from would put it off", async () => {
    await lapsed();
    resultOf(await world.post("heartbeat", {}, { authorization: `Bearer ${worker.token}`, now: MAIL_DUE }));

    expect(await alarm(MAIL_DUE)).toEqual([]);

    // Asked once which methods it offers, and none: the default costs one alarm call for the lapse, and no more.
    expect(world.host.providers.offered.map(({ position }) => position)).toEqual([worker.position]);
    expect(await wakeEvents()).toEqual([]);
    expect(await marks("wake")).toEqual([]);
  });

  it("is not woken once it asks for its mail, after a heartbeat put the wake off", async () => {
    await lapsed();
    world.host.providers.offer([METHOD]);
    resultOf(await world.post("heartbeat", {}, { authorization: `Bearer ${worker.token}`, now: MAIL_DUE }));
    await alarm(MAIL_DUE);
    const gone = MAIL_DUE + PRESENCE_WINDOW + CONTACT_GRANULARITY + 1;
    expect(await marks("wake")).toEqual([{ stream_id: worker.position, due_at: gone }]);
    resultOf(
      await world.post(
        "receive",
        { topology: "build", after: 0 },
        { authorization: `Bearer ${worker.mailboxToken}`, now: MAIL_DUE + 60_000 },
      ),
    );

    await alarm(gone);

    expect(world.host.providers.requested).toEqual([]);
    expect(await wakeEvents()).toEqual([]);
    expect(await marks("wake")).toEqual([]);
  });
});

describe("a position drained while its wake was judged", () => {
  it("records no request, and takes the wake mark away with the refusal", async () => {
    await lapsed();
    world.host.providers.offer([METHOD]);
    // The run's second reading judges a wake due; an apply that drains the worker lands before its request.
    const drained = async (): Promise<void> => {
      resultOf(
        await world.post(
          "apply_topology",
          {
            commandId: "drain",
            topology: "build",
            baseVersion: 1,
            document: { topology: "build", teams: { payments: { lead: { role: "lead" } } } },
          },
          { ...ADA, now: MAIL_DUE },
        ),
      );
    };

    const run = await world.core(
      (_core, host, context) =>
        askWake(
          { ...host, storage: afterAt(host.storage, { index: 1, run: drained }) },
          { position: made(positionId(worker.position)), context, wait: wakeWait(host) },
        ),
      MAIL_DUE,
    );

    expect(run).toEqual({ kind: "none" });
    expect(world.host.providers.requested).toEqual([]);
    expect(await wakeEvents()).toEqual([]);
    expect(await marks("wake")).toEqual([]);
  });
});

describe("a run's wait for the providers", () => {
  it("records no request once it is spent before the request, and leaves the wake mark where it was", async () => {
    await lapsed();
    world.host.providers.offer([METHOD]);

    expect(
      await world.core(
        (_core, host, context) =>
          askWake(
            {
              ...host,
              storage: afterAt(host.storage, { index: 1, run: async () => world.host.providers.waitPassed() }),
            },
            { position: made(positionId(worker.position)), context, wait: wakeWait(host) },
          ),
        MAIL_DUE,
      ),
    ).toEqual({ kind: "put_off" });

    expect(world.host.providers.requested).toEqual([]);
    expect(await wakeEvents()).toEqual([]);
    expect(await marks("wake")).toEqual([{ stream_id: worker.position, due_at: MAIL_DUE }]);
  });

  it("does not call the provider once it is spent as the request is stored, and the request expires", async () => {
    await lapsed();
    world.host.providers.offer([METHOD]);

    await expect(
      world.core(
        (_core, host, context) =>
          askWake(
            {
              ...host,
              storage: afterAt(host.storage, { index: 2, run: async () => world.host.providers.waitPassed() }),
            },
            { position: made(positionId(worker.position)), context, wait: wakeWait(host) },
          ),
        MAIL_DUE,
      ),
    ).rejects.toThrow("was spent before their request");

    expect(world.host.providers.requested).toEqual([]);
    expect((await wakeEvents()).map((event) => event.type)).toEqual(["WakeRequested"]);
    expect(await marks("wake")).toEqual([]);
    expect(await marks("wake_answer")).toEqual([{ stream_id: worker.position, due_at: ANSWER_DUE }]);
  });
});

describe("a lapse with its session present", () => {
  it("asks for no wake", async () => {
    world.host.providers.offer([METHOD]);
    await sendToWorker();
    // Heard from a minute before the lapse, so at work, but not asking for its mail.
    resultOf(await world.post("heartbeat", {}, { authorization: `Bearer ${worker.token}`, now: MAIL_DUE - 60_000 }));

    await alarm(MAIL_DUE);
    // Looked at before a second run, which would take away a mark the lapse should not have made.
    expect(await marks("wake")).toEqual([]);
    await alarm(MAIL_DUE);

    const lapse = (await world.log()).find((event) => event.type === "PositionAskLapsed");
    expect(lapse?.payload).toMatchObject({ present: true });
    expect(await marks("wake")).toEqual([]);
    expect(world.host.providers.offered).toEqual([]);
    expect(await wakeEvents()).toEqual([]);
  });
});

describe("a host with no providers", () => {
  it("records no wake event and takes the mark away, with the fake's default as with noProviders", async () => {
    await lapsed();

    await alarm(MAIL_DUE, (host) => ({ ...host, providers: noProviders }));

    expect(await wakeEvents()).toEqual([]);
    expect(await marks("wake")).toEqual([]);
    expect(await marks("wake_answer")).toEqual([]);
  });
});

describe("a request with no answer", () => {
  it("is passed over as its wake mark's own failure when the provider throws, and expires at the wait, not before", async () => {
    await lapsed();
    world.host.providers.offer([METHOD]);
    world.host.providers.answerWith(() => Promise.reject(new Error("The provider is down")));

    const passed = await alarm(MAIL_DUE);

    expect(passed.map(({ kind, position }) => ({ kind, position }))).toEqual([
      { kind: "wake", position: worker.position },
    ]);
    expect((await wakeEvents()).map((event) => event.type)).toEqual(["WakeRequested"]);
    expect(await marks("wake")).toEqual([]);
    expect(await marks("wake_answer")).toEqual([{ stream_id: worker.position, due_at: ANSWER_DUE }]);

    expect(await alarm(ANSWER_DUE - 1)).toEqual([]);
    expect((await wakeEvents()).map((event) => event.type)).toEqual(["WakeRequested"]);

    expect(await alarm(ANSWER_DUE)).toEqual([]);
    const expired = (await wakeEvents()).at(-1);
    expect(expired).toMatchObject({
      type: "WakeExpired",
      assertedBy: { kind: "control_plane" },
      occurredAt: ANSWER_DUE,
      payload: { waited: WAKE_ANSWER_WAIT },
    });
    expect(await marks("wake_answer")).toEqual([]);
    // Not tried again: the request that may have been made counts as made.
    await alarm(ANSWER_DUE + WAKE_ANSWER_WAIT);
    expect(world.host.providers.requested.length).toBe(1);
  });

  it("is passed over once the wait passes when the provider never answers, and expires at the wait", async () => {
    await lapsed();
    world.host.providers.offer([METHOD]);
    const asked = new Promise<void>((resolve) => {
      world.host.providers.answerWith(() => {
        resolve();
        return new Promise(() => {});
      });
    });

    const running = alarm(MAIL_DUE);
    await asked;
    world.host.providers.waitPassed();
    const passed = await running;

    expect(passed.map(({ kind, position }) => ({ kind, position }))).toEqual([
      { kind: "wake", position: worker.position },
    ]);
    // One wait for the run, asked for before the offers and shared by the request.
    expect(world.host.providers.waits).toEqual([WAKE_ANSWER_WAIT]);
    expect((await wakeEvents()).map((event) => event.type)).toEqual(["WakeRequested"]);
    expect(await marks("wake")).toEqual([]);
    expect(await marks("wake_answer")).toEqual([{ stream_id: worker.position, due_at: ANSWER_DUE }]);

    expect(await alarm(ANSWER_DUE)).toEqual([]);
    expect((await wakeEvents()).map((event) => event.type)).toEqual(["WakeRequested", "WakeExpired"]);
    expect(world.host.providers.requested.length).toBe(1);
  });

  it("is passed over once the wait passes when the offers never come, and is asked for by the next run", async () => {
    await lapsed();
    const offered = new Promise<void>((resolve) => {
      world.host.providers.offerWith(() => {
        resolve();
        return new Promise(() => {});
      });
    });

    const running = alarm(MAIL_DUE);
    await offered;
    world.host.providers.waitPassed();

    expect((await running).map(({ kind }) => kind)).toEqual(["wake"]);
    expect(await wakeEvents()).toEqual([]);
    const left = await marks("wake");
    // Moved a retry past the wait, so a provider that hangs is not called again as soon as the run ends.
    expect(left).toEqual([{ stream_id: worker.position, due_at: MAIL_DUE + WAKE_ANSWER_WAIT + DUE_RETRY }]);

    world.host.providers.offerWith(() => Promise.resolve([METHOD]));
    expect(await alarm(left[0]?.due_at ?? MAIL_DUE)).toEqual([]);
    expect((await wakeEvents()).map((event) => event.type)).toEqual(["WakeRequested", "WakeAccepted"]);
  });

  it("holds back the work after several hanging wakes by one wait, and asks for them again past it", async () => {
    await sendToWorker();
    resultOf(
      await world.post(
        "send",
        {
          commandId: "to-lead",
          topology: "build",
          to: { kind: "position", position: lead.position },
          kind: "inform",
          body: "mail",
        },
        { authorization: `Bearer ${worker.token}`, now: NOW },
      ),
    );
    expect(await alarm(MAIL_DUE)).toEqual([]);
    // Due after both wakes, a drain's mark: it is the lead's, which does not drain, so its run only takes it away.
    await world.core((_core, host) =>
      host.storage.transaction((tx) =>
        markDue(tx, { kind: "drain", position: made(positionId(lead.position)), at: made(instant(MAIL_DUE + 1)) }),
      ),
    );
    // Marks due together run in the order of their positions, so the one whose provider hangs is the first.
    const [hanging, healthy] = [lead.position, worker.position].sort();
    if (hanging === undefined || healthy === undefined) throw new Error("Two positions are expected");
    const offered = new Promise<void>((resolve) => {
      world.host.providers.offerWith((target) => {
        if (target.position !== hanging) return Promise.resolve([METHOD]);
        resolve();
        return new Promise(() => {});
      });
    });

    const running = alarm(MAIL_DUE + 1);
    await offered;
    world.host.providers.waitPassed();
    const passed = await running;

    // The second wake's offers are never begun, as the run's one wait is spent, and the drain runs in the same run.
    expect(passed.map(({ kind, position }) => [kind, position])).toEqual([["wake", hanging]]);
    expect(world.host.providers.offered.map(({ position }) => position)).toEqual([hanging]);
    expect(world.host.providers.waits).toEqual([WAKE_ANSWER_WAIT]);
    expect(await marks("drain")).toEqual([]);
    // The wake never begun is left where it was, due already and before the one that hung, which the next run asks.
    expect([...(await marks("wake"))].sort((a, b) => a.due_at - b.due_at)).toEqual([
      { stream_id: healthy, due_at: MAIL_DUE },
      { stream_id: hanging, due_at: MAIL_DUE + 1 + WAKE_ANSWER_WAIT + DUE_RETRY },
    ]);

    expect(await alarm(MAIL_DUE + 2)).toEqual([]);
    expect(world.host.providers.requested.map(({ position }) => position)).toEqual([healthy]);
    expect(await marks("wake")).toEqual([{ stream_id: hanging, due_at: MAIL_DUE + 1 + WAKE_ANSWER_WAIT + DUE_RETRY }]);
  });

  it("asks for a healthy wake behind two that hang at a later run, ahead of them both", async () => {
    const helper = await reportIn(helperId);
    await sendToWorker();
    for (const [commandId, from, to, kind] of [
      ["to-lead", worker, lead.position, "inform"],
      ["to-helper", lead, helper.position, "direct"],
    ] as const) {
      resultOf(
        await world.post(
          "send",
          { commandId, topology: "build", to: { kind: "position", position: to }, kind, body: "mail" },
          { authorization: `Bearer ${from.token}`, now: NOW },
        ),
      );
    }
    expect(await alarm(MAIL_DUE)).toEqual([]);
    // Marks due together run in the order of their positions, so the healthy one is put last.
    const sorted = [lead.position, worker.position, helper.position].sort();
    const healthy = sorted[2];
    if (healthy === undefined) throw new Error("Three positions are expected");
    let hung = (): void => {};
    world.host.providers.offerWith((target) => {
      if (target.position === healthy) return Promise.resolve([METHOD]);
      hung();
      return new Promise(() => {});
    });
    const hangs = async (at: number): Promise<readonly PassedOver[]> => {
      const called = new Promise<void>((resolve) => {
        hung = resolve;
      });
      const running = alarm(at);
      await called;
      world.host.providers.waitPassed();
      return running;
    };

    // Each run waits on one that hangs, which moves past the wait, and leaves the rest where they were.
    expect((await hangs(MAIL_DUE + 1)).map(({ position }) => position)).toEqual([sorted[0]]);
    expect((await hangs(MAIL_DUE + 2)).map(({ position }) => position)).toEqual([sorted[1]]);
    expect(world.host.providers.requested).toEqual([]);
    expect(await marks("wake")).toContainEqual({ stream_id: healthy, due_at: MAIL_DUE });

    expect(await alarm(MAIL_DUE + 3)).toEqual([]);
    expect(world.host.providers.requested.map(({ position }) => position)).toEqual([healthy]);
    expect(world.host.providers.offered.map(({ position }) => position)).toEqual([...sorted]);
  });

  it("moves its mark to the wait, and asks the host to call then, when the mark is run early", async () => {
    await lapsed();
    world.host.providers.offer([METHOD]);
    world.host.providers.answerWith(() => Promise.reject(new Error("The provider is down")));
    await alarm(MAIL_DUE);
    const waiting = world.host.wake.waiting;
    if (waiting !== undefined) world.host.wake.fire(waiting);

    const run = await world.core(
      (_core, host, context) => expireWakeAnswer(host, { position: made(positionId(worker.position)), context }),
      ANSWER_DUE - 1,
    );

    expect(run).toEqual({ kind: "moved", until: ANSWER_DUE });
    expect(world.host.wake.waiting).toBe(ANSWER_DUE);
    expect(await marks("wake_answer")).toEqual([{ stream_id: worker.position, due_at: ANSWER_DUE }]);
    expect((await wakeEvents()).map((event) => event.type)).toEqual(["WakeRequested"]);
  });

  it("is recorded expired, and never asked again, when the run is cut off after the provider's call", async () => {
    await lapsed();
    world.host.providers.offer([METHOD]);
    // The run's transactions: its reading, its reading again after the offers, the request's command, then the
    // answer's command.
    await expect(
      world.core(
        (_core, host, context) =>
          askWake(
            { ...host, storage: failingAt(host.storage, 3) },
            { position: made(positionId(worker.position)), context, wait: wakeWait(host) },
          ),
        MAIL_DUE,
      ),
    ).rejects.toThrow("Cut off");
    expect(world.host.providers.requested.length).toBe(1);

    await alarm(MAIL_DUE + 1);
    await alarm(ANSWER_DUE);
    await alarm(ANSWER_DUE + 1);

    expect(world.host.providers.requested.length).toBe(1);
    expect((await wakeEvents()).map((event) => event.type)).toEqual(["WakeRequested", "WakeExpired"]);
  });

  it("is asked for once, by the next run, when the run is cut off before the request is recorded", async () => {
    await lapsed();
    world.host.providers.offer([METHOD]);
    await expect(
      world.core(
        (_core, host, context) =>
          askWake(
            { ...host, storage: failingAt(host.storage, 2) },
            { position: made(positionId(worker.position)), context, wait: wakeWait(host) },
          ),
        MAIL_DUE,
      ),
    ).rejects.toThrow("Cut off");
    expect(world.host.providers.requested).toEqual([]);

    await alarm(MAIL_DUE + 1);
    await alarm(MAIL_DUE + 2);

    expect(world.host.providers.requested.length).toBe(1);
    expect((await wakeEvents()).map((event) => event.type)).toEqual(["WakeRequested", "WakeAccepted"]);
  });
});

// `storage`, with `run` run once the transaction at `index` has committed and before the next begins.
function afterAt(storage: Storage, at: { readonly index: number; readonly run: () => Promise<void> }): Storage {
  let count = 0;
  return {
    transaction: async (work) => {
      const index = count;
      count += 1;
      const done = await storage.transaction(work);
      if (index === at.index) await at.run();
      return done;
    },
  };
}
