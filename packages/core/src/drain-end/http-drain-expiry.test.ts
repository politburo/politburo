import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { drainingWorker, type ReportedSession } from "../../test-support/http/draining-session.ts";
import { type HttpWorld, httpWorld, ORIGIN, resultOf } from "../../test-support/http/http-world.ts";
import { command, made } from "../../test-support/topology/topology-world.ts";
import { deliveryId } from "../delivery-id/delivery-id.ts";
import { DUE_RETRY } from "../due/due.ts";
import { sentAnswer } from "../http-operations/http-operations.ts";
import {
  DRAIN_ENDS_BY_HEADER,
  DRAIN_HEADER,
  DRAIN_LEFT_HEADER,
  DRAIN_READS,
  DRAIN_TOLD,
} from "../http-route/http-route.ts";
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
      return state.status === "returned" ? `returned: ${state.returned.reason}` : state.status;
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

// The send marks its recipient's unread mail to be judged (`unasked`); the ask-lapse tests are about that mark.
async function dueRows(): Promise<readonly unknown[]> {
  return world.core((_core, host) =>
    host.storage.transaction((tx) =>
      tx.query("SELECT kind, due_at FROM due WHERE kind <> 'unasked' ORDER BY kind", []),
    ),
  );
}

/** When the worker's position was last heard from, as `last_heard` keeps it. */
async function heardAt(): Promise<readonly unknown[]> {
  return world.core((_core, host) =>
    host.storage.transaction((tx) =>
      tx.query("SELECT heard_at FROM last_heard WHERE position_id = ?", [worker.position]),
    ),
  );
}

/** The alarm's call: fires the fake wake at `at` and runs `runDue` at that time, as the host does. */
async function alarm(at: number): Promise<void> {
  world.host.wake.fire(made(instant(at)));
  await world.core((core, host, context) => core.runDue(host, { context, passedOver: unexpected }), at);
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

  it("whose own statement storage refuses at every call is moved a retry on, so the marks after it still run", async () => {
    // A returns row the position already holds, written far ahead so no call
    // reads it: the expiry's mark of its returns then breaks the table's key at
    // every try, as a bug in the work would. A mark after it, of a position
    // with no mail, finishes at once whenever it is run.
    const ahead = EXPIRES_AT + 100 * DUE_RETRY;
    await world.core((_core, host) =>
      host.storage.transaction(async (tx) => {
        await tx.exec("INSERT INTO due (kind, stream_id, due_at) VALUES (?, ?, ?)", [
          "returns",
          worker.position,
          ahead,
        ]);
        await tx.exec("INSERT INTO due (kind, stream_id, due_at) VALUES (?, ?, ?)", ["returns", "after", EXPIRES_AT]);
      }),
    );
    const marks = (): Promise<readonly unknown[]> =>
      world.core((_core, host) =>
        host.storage.transaction((tx) =>
          tx.query("SELECT kind, stream_id, due_at FROM due WHERE kind <> 'unasked' ORDER BY kind, stream_id", []),
        ),
      );

    await expect(alarm(EXPIRES_AT)).rejects.toThrow("UNIQUE");
    expect(await marks()).toEqual([
      { kind: "drain", stream_id: worker.position, due_at: EXPIRES_AT + DUE_RETRY },
      { kind: "returns", stream_id: "after", due_at: EXPIRES_AT },
      { kind: "returns", stream_id: worker.position, due_at: ahead },
    ]);
    await expect(alarm(EXPIRES_AT + DUE_RETRY)).rejects.toThrow("UNIQUE");

    expect(await marks()).toEqual([
      { kind: "drain", stream_id: worker.position, due_at: EXPIRES_AT + 2 * DUE_RETRY },
      { kind: "returns", stream_id: worker.position, due_at: ahead },
    ]);
    expect(await positionEvents()).not.toContain("PositionDrainExpired");
  });

  it("a millisecond before the mark finds nothing due and expires nothing", async () => {
    const mail = await send("mail");

    await world.core((core, host, context) => core.runDue(host, { context, passedOver: unexpected }), DRAIN_ENDS_BY);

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
        (core, host, context) =>
          core.runDue({ ...host, storage: failingAt(host.storage, 2) }, { context, passedOver: unexpected }),
        EXPIRES_AT,
      ),
    ).rejects.toThrow("Cut off");
    // The drain's mark is moved a retry on, as a mark whose work storage failed is.
    expect(await dueRows()).toEqual([
      { kind: "drain", due_at: EXPIRES_AT + DUE_RETRY },
      { kind: "returns", due_at: EXPIRES_AT + DUE_RETRY },
    ]);

    await alarm(EXPIRES_AT + DUE_RETRY);

    expect(await statusOf(mail)).toBe("returned: drain_expired");
    expect(await dueRows()).toEqual([]);
  });
  it("cut off just after the expiry's commit, tells the session at the next alarm, which ends a hold only where it outlasts the retry", async () => {
    await send("mail");
    world.host.wake.fire(made(instant(EXPIRES_AT)));
    const told = world.host.notify.sent.length;
    // `runDue` asks wake for a retry first; the expiry asks before its command and again after its commit,
    // before it tells the session.
    let asks = 0;
    await expect(
      world.core(
        (core, host, context) =>
          core.runDue(
            {
              ...host,
              wake: {
                callAt: (at) => {
                  asks += 1;
                  return asks === 3 ? Promise.reject(new Error("Cut off")) : host.wake.callAt(at);
                },
              },
            },
            { context, passedOver: unexpected },
          ),
        EXPIRES_AT,
      ),
    ).rejects.toThrow("Cut off");
    expect((await positionEvents()).slice(-2)).toEqual(["PositionDrainExpired", "PositionRetired"]);
    expect(world.host.notify.sent.slice(told)).not.toContain(worker.position);

    await alarm(EXPIRES_AT + DUE_RETRY);

    expect(world.host.notify.sent.slice(told)).toContain(worker.position);
    expect(await dueRows()).toEqual([]);
  });
});

describe("the alarm at a drain whose expiry's ask of wake throws before it gives a promise", () => {
  beforeEach(() => given());

  it("ends the run as when the ask rejects, and moves the mark a retry on first", async () => {
    await send("mail");
    world.host.wake.fire(made(instant(EXPIRES_AT)));
    // `runDue` asks wake for a retry first, and the expiry's own first ask, before its command, is the second.
    let asks = 0;
    await expect(
      world.core(
        (core, host, context) =>
          core.runDue(
            {
              ...host,
              wake: {
                callAt: (at) => {
                  asks += 1;
                  if (asks === 2) throw new Error("Threw");
                  return host.wake.callAt(at);
                },
              },
            },
            { context, passedOver: unexpected },
          ),
        EXPIRES_AT,
      ),
    ).rejects.toMatchObject({
      message: `A host part failed the work due of kind drain for ${worker.position}, moved a retry on: Threw`,
    });
    expect(await dueRows()).toEqual([{ kind: "drain", due_at: EXPIRES_AT + DUE_RETRY }]);
    expect(await positionEvents()).not.toContain("PositionDrainExpired");
  });
});

describe("the alarm at a drain mark that is not due by its drain", () => {
  async function runDueAt(at: number): Promise<void> {
    await world.core((core, host, context) => core.runDue(host, { context, passedOver: unexpected }), at);
  }

  async function exec(sql: string, values: readonly (string | number)[]): Promise<void> {
    await world.core((_core, host) => host.storage.transaction((tx) => tx.exec(sql, values)));
  }

  it("moves a mark that came before the drain's time to that time, and asks wake for it", async () => {
    await given();
    const mail = await send("mail");
    await exec("UPDATE due SET due_at = ? WHERE kind = 'drain'", [NOW + 1]);
    const asked = world.host.wake.asked.length;

    await runDueAt(NOW + 1);

    expect(await positionEvents()).not.toContain("PositionDrainExpired");
    expect(await dueRows()).toEqual([{ kind: "drain", due_at: EXPIRES_AT }]);
    expect(world.host.wake.asked.slice(asked)).toContain(EXPIRES_AT);

    await alarm(EXPIRES_AT);

    expect(await statusOf(mail)).toBe("returned: drain_expired");
    expect(await dueRows()).toEqual([]);
  });

  it("takes away a mark for a drain its apply gave no limit", async () => {
    await given({});
    await exec("INSERT INTO due (kind, stream_id, due_at) VALUES ('drain', ?, ?)", [worker.position, NOW + 1]);

    await runDueAt(NOW + 1);

    expect(await positionEvents()).not.toContain("PositionDrainExpired");
    expect(await dueRows()).toEqual([]);
  });

  it("takes away a mark for a position that holds its key", async () => {
    await given();
    await exec("INSERT INTO due (kind, stream_id, due_at) VALUES ('drain', ?, ?)", [lead.position, NOW + 1]);

    await runDueAt(NOW + 1);

    expect(await dueRows()).toEqual([{ kind: "drain", due_at: EXPIRES_AT }]);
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
    // The listener's contact is recorded before the expiry refuses its receive, as the caller rule's is.
    expect(await heardAt()).toEqual([{ heard_at: EXPIRES_AT }]);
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

  it("past the limit meets the stop when an owner ends the drain at any point of the call", async () => {
    // An owner's end runs before each transaction of the call in turn, so in some run it falls between
    // the token's check and the expiry, which then finds the drain ended and passes it over.
    let between = false;
    for (let index = 0; index < 8; index += 1) {
      if (index > 0) world.dispose();
      await given();
      const mail = await send("mail");
      const answer = await world.core(async (core, host, context) => {
        let count = 0;
        const storage: Storage = {
          transaction: async (work) => {
            if (count === index) {
              const ended = await core.endDrain(host, {
                command: {
                  commandId: command(`end-${index}`),
                  topology: made(core.topologyName("build")),
                  position: made(positionId(worker.position)),
                  endedBy: { kind: "person", id: "ada" },
                },
                context,
              });
              // Once the expiry has ended the drain, the owner's end finds it retired.
              if (!ended.ok && ended.error.code !== "position_retired") {
                throw new Error(`The owner's end was refused as ${ended.error.code}`);
              }
            }
            count += 1;
            return host.storage.transaction(work);
          },
        };
        const served = await core.serveHttp({
          request: new Request(`${ORIGIN}/v1/heartbeat`, {
            method: "POST",
            headers: { "content-type": "application/json", ...bearer(worker.token) },
            body: "{}",
          }),
          host: { ...host, storage },
          context,
        });
        return { status: served.response.status, body: await served.response.json() };
      }, EXPIRES_AT);

      expect(answer, `owner's end before transaction ${index}`).toEqual(RETIRED);
      // The contact is recorded once the token checks, so an owner's end that left it recorded and no expiry came
      // between the check and the expiry.
      const heard = await world.core((_core, host) =>
        host.storage.transaction((tx) =>
          tx.query("SELECT 1 FROM last_heard WHERE position_id = ? AND heard_at = ?", [worker.position, EXPIRES_AT]),
        ),
      );
      if (!(await positionEvents()).includes("PositionDrainExpired") && heard.length > 0) {
        expect(await statusOf(mail)).toBe("returned: owner_ended");
        between = true;
      }
    }
    expect(between).toBe(true);
  }, 30_000);

  it("long after, when its apply gave no limit, is served as before", async () => {
    await given({});

    expect(
      await world.post("heartbeat", {}, { ...bearer(worker.token), now: NOW + 365 * 24 * 60 * 60 * 1_000 }),
    ).toMatchObject({ status: 200 });
    expect(await positionEvents()).not.toContain("PositionDrainExpired");
    expect(await dueRows()).toEqual([]);
  });
});

// Given the same drain, when the draining session calls with a client that reads the drain header, then the answer
// tells it the drain's last instant and how long is left by the server's clock at that call, up to the limit itself;
// past it the drain has expired and nothing is told; and a client that does not read the header is told nothing (#362).
describe("a draining session told its drain's limit (#362)", () => {
  const reads = { [DRAIN_HEADER]: DRAIN_READS };
  const told = (answer: { readonly headers: Headers }): readonly (string | null)[] =>
    [DRAIN_HEADER, DRAIN_ENDS_BY_HEADER, DRAIN_LEFT_HEADER].map((name) => answer.headers.get(name));

  beforeEach(() => given());

  it("is told the limit and the time left at the call", async () => {
    const beat = await world.post("heartbeat", {}, { ...bearer(worker.token), headers: reads, now: NOW });
    const later = await world.post("heartbeat", {}, { ...bearer(worker.token), headers: reads, now: NOW + 60_000 });

    expect(told(beat)).toEqual([DRAIN_TOLD, String(DRAIN_ENDS_BY), String(DRAIN_ENDS_BY - NOW)]);
    expect(told(later)).toEqual([DRAIN_TOLD, String(DRAIN_ENDS_BY), String(DRAIN_ENDS_BY - NOW - 60_000)]);
  });

  it("is told it on a receive under its listener's mailbox token, as of the receive's answer", async () => {
    const issued = await world.post("issue_mailbox_token", {}, { ...bearer(worker.token), now: NOW });
    const token = z.object({ text: z.string() }).loose().parse(resultOf(issued)).text;

    const received = await world.post(
      "receive",
      { topology: "build", after: 0 },
      { ...bearer(token), headers: reads, now: NOW + 30_000 },
    );

    expect(received.status).toBe(200);
    expect(told(received)).toEqual([DRAIN_TOLD, String(DRAIN_ENDS_BY), String(DRAIN_ENDS_BY - NOW - 30_000)]);
  });

  it("is told no time left at the limit itself, and nothing one past it, where the drain has expired", async () => {
    const atLimit = await world.post("heartbeat", {}, { ...bearer(worker.token), headers: reads, now: DRAIN_ENDS_BY });
    const past = await world.post("heartbeat", {}, { ...bearer(worker.token), headers: reads, now: EXPIRES_AT });

    expect(atLimit.status).toBe(200);
    expect(told(atLimit)).toEqual([DRAIN_TOLD, String(DRAIN_ENDS_BY), "0"]);
    expect({ status: past.status, body: past.body }).toEqual(RETIRED);
    expect(told(past)).toEqual([null, null, null]);
  });

  // How the released CLI, 0.13.0, reads these answers, copied from its published build: the envelope and each
  // answer as objects that pass over a key they do not know, and the drain as the header's whole value. A session
  // still running it is told to hand over as before, and passes over the limit's two headers.
  const RELEASED = {
    envelope: z.object({ result: z.unknown() }),
    received: z.object({
      notices: z.array(z.object({ delivery: z.string(), message: z.string(), cursor: z.int() })),
      returns: z.array(z.object({ delivery: z.string(), message: z.string(), cursor: z.int() })).exactOptional(),
      next: z.int(),
    }),
    heartbeat: z.object({}),
    drainTold: (headers: Headers): boolean => headers.get("politburo-drain") === "hand-over",
  };

  it("gives answers the released CLI, 0.13.0, reads, and tells it the drain as before", async () => {
    const issued = await world.post("issue_mailbox_token", {}, { ...bearer(worker.token), now: NOW });
    const token = z.object({ text: z.string() }).loose().parse(resultOf(issued)).text;
    const beat = await world.post("heartbeat", {}, { ...bearer(worker.token), headers: reads, now: NOW });
    const received = await world.post(
      "receive",
      { topology: "build", after: 0 },
      { ...bearer(token), headers: reads, now: NOW },
    );

    expect(told(beat)[1]).toBe(String(DRAIN_ENDS_BY));
    expect(told(received)[1]).toBe(String(DRAIN_ENDS_BY));
    expect(RELEASED.heartbeat.safeParse(RELEASED.envelope.parse(beat.body).result).success).toBe(true);
    expect(RELEASED.received.safeParse(RELEASED.envelope.parse(received.body).result).success).toBe(true);
    expect([RELEASED.drainTold(beat.headers), RELEASED.drainTold(received.headers)]).toEqual([true, true]);
  });

  it("is told nothing when its client does not say it reads the drain header", async () => {
    const beat = await world.post("heartbeat", {}, { ...bearer(worker.token), now: NOW });

    expect(beat.status).toBe(200);
    expect(told(beat)).toEqual([null, null, null]);
  });

  it("is never told by the hand-over, which ends the drain", async () => {
    const handed = await world.post(
      "hand_over",
      { commandId: "hand-over" },
      { ...bearer(worker.token), headers: reads, now: NOW },
    );

    expect(handed.status).toBe(200);
    expect(told(handed)).toEqual([null, null, null]);
  });
});

// A run that passes over no mark: one passed over is a fault the test did not stage.
function unexpected(mark: { readonly error: unknown }): never {
  throw new Error("A mark was passed over", { cause: mark.error });
}
