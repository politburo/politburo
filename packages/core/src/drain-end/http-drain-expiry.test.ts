import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { drainingWorker, type ReportedSession } from "../../test-support/http/draining-session.ts";
import { type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import { command, made } from "../../test-support/topology/topology-world.ts";
import { deliveryId } from "../delivery-id/delivery-id.ts";
import { DUE_RETRY } from "../due/due.ts";
import { sentAnswer } from "../http-operations/http-operations.ts";
import { positionId } from "../position-id/position-id.ts";
import type { Storage } from "../storage/storage.ts";
import { instant } from "../time/time.ts";

// Given a worker whose position drains with a limit, its last instant
// `DRAIN_ENDS_BY`, and mail from its lead no session collected: when the
// alarm finds the drain's mark due, or the draining session calls past the
// limit, then the drain expires, the position retires, the mail goes back as
// `drain_expired`, and the session meets the stop (#297). A drain ended first
// is passed over, and a drain with no limit never expires.

let world: HttpWorld;
let lead: ReportedSession;
let worker: ReportedSession;
afterEach(() => world.dispose());

/** The world's own time, at which the drain is given and the mail sent. */
const NOW = 10_000;
const DRAIN_ENDS_BY = 100_000;
const EXPIRES_AT = DRAIN_ENDS_BY + 1;
const RETIRED = { status: 409, body: { error: { code: "session_position_retired", stop: true } } };

async function given(options: { readonly drainEndsBy?: number } = { drainEndsBy: DRAIN_ENDS_BY }): Promise<void> {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
  ({ lead, worker } = await drainingWorker(world, { workerSessions: 1, ...options }));
}

async function send(id: string): Promise<string> {
  const sent = sentAnswer.parse(
    resultOf(
      await world.post(
        "send",
        {
          commandId: id,
          topology: "build",
          to: { kind: "position", position: worker.position },
          kind: "direct",
          body: id,
        },
        { authorization: `Bearer ${lead.token}` },
      ),
    ),
  );
  const [delivery] = sent.deliveries;
  if (delivery === undefined) throw new Error("The send made no delivery");
  return delivery;
}

async function statusOf(delivery: string): Promise<string> {
  return world.core((core, host) =>
    host.storage.transaction(async (tx) => {
      const { state } = (await core.load(tx, core.Delivery, made(deliveryId(delivery)))).model;
      return state.status === "returned" ? `returned: ${state.reason}` : state.status;
    }),
  );
}

async function positionEvents(): Promise<readonly string[]> {
  return world.core((core, host) =>
    host.storage.transaction(async (tx) =>
      (await core.readStream(tx, { kind: "position", id: worker.position })).map((event) => event.type),
    ),
  );
}

async function dueRows(): Promise<readonly unknown[]> {
  return world.core((_core, host) =>
    host.storage.transaction((tx) => tx.query("SELECT kind, due_at FROM due ORDER BY kind", [])),
  );
}

/** The alarm's call: fires the fake wake at `at` and runs `runDue` at that time, as the host does. */
async function alarm(at: number): Promise<void> {
  world.host.wake.fire(made(instant(at)));
  await world.core((core, host, context) => core.runDue(host, { context }), at);
}

/** A storage that fails the transaction at `index`, counted from 0, as a restart between two would. */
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

function bearer(token: string): { readonly authorization: string } {
  return { authorization: `Bearer ${token}` };
}

describe("the alarm at a drain's mark", () => {
  beforeEach(() => given());

  it("expires the drain, retires the position and returns its mail as drain_expired", async () => {
    const mail = await send("mail");
    expect(await dueRows()).toEqual([{ kind: "drain", due_at: EXPIRES_AT }]);

    await alarm(EXPIRES_AT);

    expect((await positionEvents()).slice(-2)).toEqual(["PositionDrainExpired", "PositionRetired"]);
    expect(await statusOf(mail)).toBe("returned: drain_expired");
    expect(await dueRows()).toEqual([]);
  });

  it("tells the position's session, so its held receive ends, and the sender of each return", async () => {
    await send("mail");
    const told = world.host.notify.sent.length;

    await alarm(EXPIRES_AT);

    expect(world.host.notify.sent.slice(told)).toEqual([worker.position, lead.position]);
  });

  it("leaves the session the stop on every route, a hand-over's included", async () => {
    await alarm(EXPIRES_AT);

    for (const [operation, body] of [
      ["heartbeat", {}],
      ["hand_over", { commandId: "hand-over" }],
    ] as const) {
      expect(
        await world.post(operation, body, { ...bearer(worker.token), now: EXPIRES_AT + 1 }),
        operation,
      ).toMatchObject(RETIRED);
    }
  });

  it("asks a retry's time of wake before the expiry and after it, as a drain's other ends do", async () => {
    const asked = world.host.wake.asked.length;

    await alarm(EXPIRES_AT);

    expect(world.host.wake.asked.slice(asked)).toEqual([
      EXPIRES_AT + DUE_RETRY,
      EXPIRES_AT + DUE_RETRY,
      EXPIRES_AT + DUE_RETRY,
    ]);
  });

  it("a millisecond before the mark finds nothing due and expires nothing", async () => {
    const mail = await send("mail");

    await world.core((core, host, context) => core.runDue(host, { context }), DRAIN_ENDS_BY);

    expect(await positionEvents()).not.toContain("PositionDrainExpired");
    expect(await statusOf(mail)).toBe("created");
    expect(await dueRows()).toEqual([{ kind: "drain", due_at: EXPIRES_AT }]);
  });

  it("late, or twice, expires the drain once", async () => {
    const mail = await send("mail");
    const late = EXPIRES_AT + 3 * 24 * 60 * 60 * 1_000;

    await alarm(late);
    const log = await world.log();
    await alarm(late + DUE_RETRY);

    expect(await world.log()).toEqual(log);
    expect((await positionEvents()).filter((type) => type === "PositionDrainExpired")).toHaveLength(1);
    expect(await statusOf(mail)).toBe("returned: drain_expired");
  });

  it("after a hand-over passes the drain over, takes its mark away, and leaves the returns the hand-over's", async () => {
    const mail = await send("mail");
    expect(
      await world.post("hand_over", { commandId: "hand-over" }, { ...bearer(worker.token), now: DRAIN_ENDS_BY }),
    ).toMatchObject({ status: 200 });

    await alarm(EXPIRES_AT);

    expect(await positionEvents()).not.toContain("PositionDrainExpired");
    expect(await statusOf(mail)).toBe("returned: hand_over");
    expect(await dueRows()).toEqual([]);
  });

  it("after an owner's end finishes the returns that end left", async () => {
    const mail = await send("mail");
    await expect(
      world.core((core, host, context) =>
        core.endDrain(
          { ...host, storage: failingAt(host.storage, 1) },
          {
            command: {
              commandId: command("end"),
              topology: made(core.topologyName("build")),
              position: made(positionId(worker.position)),
              endedBy: { kind: "person", id: "ada" },
            },
            context,
          },
        ),
      ),
    ).rejects.toThrow("Cut off");
    await world.core((_core, host) =>
      host.storage.transaction((tx) => tx.exec("DELETE FROM due WHERE kind = 'returns'", [])),
    );

    await alarm(EXPIRES_AT);

    expect(await statusOf(mail)).toBe("returned: owner_ended");
    expect(await dueRows()).toEqual([]);
  });

  it("cut off before its returns leaves both marks, and the next alarm finishes the returns", async () => {
    const mail = await send("mail");
    world.host.wake.fire(made(instant(EXPIRES_AT)));

    // `runDue` reads the marks in the first transaction, the expiry's command is the second, and
    // the returns read the mailbox in the third.
    await expect(
      world.core(
        (core, host, context) => core.runDue({ ...host, storage: failingAt(host.storage, 2) }, { context }),
        EXPIRES_AT,
      ),
    ).rejects.toThrow("Cut off");
    expect(await dueRows()).toEqual([
      { kind: "drain", due_at: EXPIRES_AT },
      { kind: "returns", due_at: EXPIRES_AT + DUE_RETRY },
    ]);

    await alarm(EXPIRES_AT + DUE_RETRY);

    expect(await statusOf(mail)).toBe("returned: drain_expired");
    expect(await dueRows()).toEqual([]);
  });
});

describe("a draining session's call", () => {
  it("at the drain's limit is served as before, a hand-over's included", async () => {
    await given();
    const mail = await send("mail");

    expect(
      await world.post("hand_over", { commandId: "hand-over" }, { ...bearer(worker.token), now: DRAIN_ENDS_BY }),
    ).toMatchObject({ status: 200 });

    expect(await positionEvents()).not.toContain("PositionDrainExpired");
    expect(await statusOf(mail)).toBe("returned: hand_over");
  });

  it("past the limit, before any alarm, expires the drain and meets the stop", async () => {
    await given();
    const mail = await send("mail");

    expect(
      await world.post("hand_over", { commandId: "hand-over" }, { ...bearer(worker.token), now: EXPIRES_AT }),
    ).toMatchObject(RETIRED);

    expect((await positionEvents()).slice(-2)).toEqual(["PositionDrainExpired", "PositionRetired"]);
    expect(await statusOf(mail)).toBe("returned: drain_expired");
    expect(await dueRows()).toEqual([]);
  });

  it("past the limit on a route the drain refuses meets the stop, not position_draining", async () => {
    await given();

    expect(
      await world.post(
        "send",
        {
          commandId: "late-send",
          topology: "build",
          to: { kind: "position", position: lead.position },
          kind: "inform",
          body: "late",
        },
        { ...bearer(worker.token), now: EXPIRES_AT },
      ),
    ).toMatchObject(RETIRED);
    expect((await positionEvents()).slice(-2)).toEqual(["PositionDrainExpired", "PositionRetired"]);
  });

  it("by its listener past the limit expires the drain and meets the stop", async () => {
    await given();
    const mail = await send("mail");

    expect(
      await world.post("receive", { topology: "build", after: 0 }, { ...bearer(worker.mailboxToken), now: EXPIRES_AT }),
    ).toMatchObject(RETIRED);

    expect((await positionEvents()).slice(-2)).toEqual(["PositionDrainExpired", "PositionRetired"]);
    expect(await statusOf(mail)).toBe("returned: drain_expired");
  });

  it("by its listener at the limit is served", async () => {
    await given();

    expect(
      await world.post(
        "receive",
        { topology: "build", after: 0 },
        { ...bearer(worker.mailboxToken), now: DRAIN_ENDS_BY },
      ),
    ).toMatchObject({ status: 200 });
    expect(await positionEvents()).not.toContain("PositionDrainExpired");
  });

  it("long after, when its apply gave no limit, is served as before", async () => {
    await given({});

    expect(
      await world.post("heartbeat", {}, { ...bearer(worker.token), now: NOW + 365 * 24 * 60 * 60 * 1_000 }),
    ).toMatchObject({ status: 200 });
    expect(await positionEvents()).not.toContain("PositionDrainExpired");
    expect(await dueRows()).toEqual([]);
  });
});
