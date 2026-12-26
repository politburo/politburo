import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { drainingWorker, type ReportedSession } from "../../test-support/http/draining-session.ts";
import { type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import { command, made } from "../../test-support/topology/topology-world.ts";
import { deliveryId } from "../delivery-id/delivery-id.ts";
import { DUE_PAGE, DUE_RETRY, earliestDue, readDue } from "../due/due.ts";
import { sentAnswer } from "../http-operations/http-operations.ts";
import { positionId } from "../position-id/position-id.ts";
import type { PassedOver } from "../run-due/run-due.ts";
import type { SqlValue, Storage, StorageRow, StorageTransaction } from "../storage/storage.ts";
import { instant } from "../time/time.ts";
import { TELL_AFTER, UNREAD_GAP } from "../unattended/unattended.ts";
import { noWake } from "../wake/wake.ts";

// Given a worker whose position drains, with mail from its lead no session
// collected, when its drain ends, then the end marks its returns due a retry
// after it and asks wake for that time; a run of the returns that gets
// through takes the mark away, and one cut off leaves it, so the alarm's call
// of `runDue` finishes the returns, however late or often it comes (#297).

let world: HttpWorld;
let lead: ReportedSession;
let worker: ReportedSession;
beforeEach(async () => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
  ({ lead, worker } = await drainingWorker(world));
});
afterEach(() => world.dispose());

/** The world's own time, at which its calls are served unless a test says otherwise. */
const NOW = 10_000;
const DUE_AT = NOW + DUE_RETRY;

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

// The send marks its recipient's unread mail to be judged (`unasked`); the ask-lapse tests are about that mark.
async function dueRows(): Promise<readonly unknown[]> {
  return world.core((_core, host) =>
    host.storage.transaction((tx) => tx.query("SELECT * FROM due WHERE kind <> 'unasked'", [])),
  );
}

/**
 * Takes away the `unasked` mark the send wrote, for a test of how a run asks
 * wake, which a mark due later would otherwise have it ask for too.
 */
async function withoutUnaskedMark(): Promise<number> {
  await world.core((_core, host) =>
    host.storage.transaction((tx) => tx.exec("DELETE FROM due WHERE kind = 'unasked'", [])),
  );
  return world.host.wake.asked.length;
}

/** What wake was asked for since the send, whose own ask is for its recipient's `unasked` mark. */
function askedSince(asked: number): readonly number[] {
  return world.host.wake.asked.slice(asked);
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

// The hand-over's command is the first transaction, and the read of the
// mailbox the second: cut off there, the position retires with its mail not
// yet returned and its mark left.
async function handOverCutOff(): Promise<void> {
  await expect(
    world.core((core, host, context) =>
      core.handOver(
        { ...host, storage: failingAt(host.storage, 1) },
        {
          command: { commandId: command("hand-over"), position: made(positionId(worker.position)), generation: 1 },
          context,
        },
      ),
    ),
  ).rejects.toThrow("Cut off");
}

/** The alarm's call: fires the fake wake at `at` and runs `runDue` at that time, as the host does. */
async function alarm(at: number): Promise<void> {
  world.host.wake.fire(made(instant(at)));
  await world.core((core, host, context) => core.runDue(host, { context, passedOver: unexpected }), at);
}

describe("mail to a draining session", () => {
  it("is marked to be judged as a bound session's is, since its asks can lapse until the drain ends", async () => {
    await send("mail");

    const marks = await world.core((_core, host) =>
      host.storage.transaction((tx) => tx.query("SELECT stream_id, due_at FROM due WHERE kind = 'unasked'", [])),
    );

    expect(marks).toEqual([{ stream_id: worker.position, due_at: NOW + UNREAD_GAP + 1 + TELL_AFTER }]);
  });
});

describe("a drain's end", () => {
  it("marks its returns due a retry after it, asks wake for that time, and takes the mark away once returned", async () => {
    const mail = await send("mail");
    const asked = world.host.wake.asked.length;

    expect(
      await world.post("hand_over", { commandId: "hand-over" }, { authorization: `Bearer ${worker.token}` }),
    ).toMatchObject({
      status: 200,
    });

    expect(askedSince(asked)).toEqual([DUE_AT, DUE_AT]);
    expect(await dueRows()).toEqual([]);
    expect(await statusOf(mail)).toBe("returned: hand_over");
  });

  it("by an owner does the same", async () => {
    const mail = await send("mail");
    const asked = world.host.wake.asked.length;

    expect(
      await world.post(
        "end_drain",
        { commandId: "end", topology: "build", position: worker.position },
        { person: "ada-credential" },
      ),
    ).toMatchObject({ status: 200 });

    expect(askedSince(asked)).toEqual([DUE_AT, DUE_AT]);
    expect(await dueRows()).toEqual([]);
    expect(await statusOf(mail)).toBe("returned: owner_ended");
  });

  it("cut off before its returns leaves the mark, at a retry after the end", async () => {
    await send("mail");

    await handOverCutOff();

    expect(await dueRows()).toEqual([{ kind: "returns", stream_id: worker.position, due_at: DUE_AT }]);
  });

  // Asked before the command, so a command cut off between its commit and
  // anything after has asked: a command cut off before it commits costs one
  // alarm that finds nothing, which an ask only after it would not.
  it("asks wake for the mark's time before its command, so one cut off before it commits has asked", async () => {
    await expect(
      world.core((core, host, context) =>
        core.handOver(
          { ...host, storage: failingAt(host.storage, 0) },
          {
            command: { commandId: command("hand-over"), position: made(positionId(worker.position)), generation: 1 },
            context,
          },
        ),
      ),
    ).rejects.toThrow("Cut off");

    expect(await dueRows()).toEqual([]);
    expect(world.host.wake.asked).toEqual([DUE_AT]);
  });

  // Wake keeps one time, so an earlier time waiting absorbs the ask made
  // before the command; its alarm, coming before the command commits, finds
  // no mark and asks for nothing. The ask after the command is what is left.
  it("asks wake again once its command is stored, so a mark whose first ask an earlier alarm spent is still called for", async () => {
    await send("mail");
    await world.host.wake.callAt(made(instant(DUE_AT - 5_000)));
    await expect(
      world.core((core, host, context) => {
        let count = 0;
        const storage: Storage = {
          transaction: (work) => {
            const at = count;
            count += 1;
            if (at === 0) world.host.wake.fire(made(instant(DUE_AT - 5_000)));
            return at === 1 ? Promise.reject(new Error("Cut off")) : host.storage.transaction(work);
          },
        };
        return core.handOver(
          { ...host, storage },
          {
            command: { commandId: command("hand-over"), position: made(positionId(worker.position)), generation: 1 },
            context,
          },
        );
      }),
    ).rejects.toThrow("Cut off");

    expect(await dueRows()).toHaveLength(1);
    expect(world.host.wake.waiting).toBe(DUE_AT);
  });

  it("refused as already ended marks nothing more", async () => {
    await handOverCutOff();

    expect(
      await world.post(
        "end_drain",
        { commandId: "end", topology: "build", position: worker.position },
        { person: "ada-credential" },
      ),
    ).toMatchObject({ status: 409, body: { error: { code: "position_retired" } } });

    expect(await dueRows()).toEqual([]);
  });

  it("under a host with no wake returns the mail all the same", async () => {
    const mail = await send("mail");
    const asked = world.host.wake.asked.length;

    const handed = await world.core((core, host, context) =>
      core.handOver(
        { ...host, wake: noWake },
        {
          command: { commandId: command("hand-over"), position: made(positionId(worker.position)), generation: 1 },
          context,
        },
      ),
    );

    expect(handed).toMatchObject({ ok: true });
    expect(askedSince(asked)).toEqual([]);
    expect(await statusOf(mail)).toBe("returned: hand_over");
  });
});

describe("the alarm's call", () => {
  it("finishes returns a drain's end left, asks a retry first, and asks nothing once done", async () => {
    const mail = await send("mail");
    const asked = await withoutUnaskedMark();
    await handOverCutOff();

    await alarm(DUE_AT);

    expect(await statusOf(mail)).toBe("returned: hand_over");
    expect(await dueRows()).toEqual([]);
    expect(askedSince(asked)).toEqual([DUE_AT, DUE_AT, DUE_AT + DUE_RETRY]);

    // The retry it asked for finds nothing, and asks nothing more: no chain of calls for ever.
    const log = await world.log();
    await alarm(DUE_AT + DUE_RETRY);
    expect(askedSince(asked)).toEqual([DUE_AT, DUE_AT, DUE_AT + DUE_RETRY]);
    expect(world.host.wake.waiting).toBeUndefined();
    expect(await world.log()).toEqual(log);
  });

  it("tells the sender's position of each return it makes, as the drain's end would", async () => {
    const mail = await send("mail");
    await handOverCutOff();
    const told = world.host.notify.sent.length;

    await alarm(DUE_AT);

    expect(await statusOf(mail)).toBe("returned: hand_over");
    expect(world.host.notify.sent.slice(told)).toEqual([lead.position]);
  });

  it("finishes them when it comes late", async () => {
    const mail = await send("mail");
    await handOverCutOff();

    await alarm(DUE_AT + 3 * 24 * 60 * 60 * 1_000);

    expect(await statusOf(mail)).toBe("returned: hand_over");
    expect(await dueRows()).toEqual([]);
  });

  // A later server rolled back from may have given mail a state this one
  // does not know: the return stops at it and the mark stays, moved a retry
  // on, so the mail goes back once the server that knows the state runs it
  // (#360). Passed over, the return would take the mark away for good.
  it("keeps the mark of returns that meet mail in a state this code does not know", async () => {
    const mail = await send("mail");
    await handOverCutOff();
    await world.core((_core, host) =>
      host.storage.transaction((tx) =>
        tx.exec("UPDATE inbox SET state = 'a_later_state' WHERE delivery_id = ?", [mail]),
      ),
    );
    const passed: PassedOver[] = [];

    world.host.wake.fire(made(instant(DUE_AT)));
    await world.core(
      (core, host, context) => core.runDue(host, { context, passedOver: (mark) => passed.push(mark) }),
      DUE_AT,
    );

    expect(passed.map((mark) => [mark.kind, mark.position])).toEqual([["returns", worker.position]]);
    expect(await dueRows()).toEqual([expect.objectContaining({ kind: "returns", due_at: DUE_AT + DUE_RETRY })]);
  });

  it("delivered twice returns each delivery once", async () => {
    const mail = await send("mail");
    await handOverCutOff();
    await alarm(DUE_AT);
    const log = await world.log();

    world.host.wake.fireAgain(made(instant(DUE_AT)));
    await world.core((core, host, context) => core.runDue(host, { context, passedOver: unexpected }), DUE_AT);

    expect(await world.log()).toEqual(log);
    expect(log.filter((event) => event.type === "DeliveryReturned").map((event) => event.stream.id)).toEqual([mail]);
  });

  it("before the mark's time returns nothing and asks again for the mark's time", async () => {
    const mail = await send("mail");
    const asked = await withoutUnaskedMark();
    await handOverCutOff();

    await world.core((core, host, context) => core.runDue(host, { context, passedOver: unexpected }), DUE_AT - 1);

    expect(await statusOf(mail)).toBe("created");
    expect(await dueRows()).toHaveLength(1);
    expect(askedSince(asked)).toEqual([DUE_AT, DUE_AT, DUE_AT]);
  });

  // Wake keeps one time: a later mark's ask while an earlier time waits
  // changes nothing, so the call at the earlier time, which finds the earlier
  // mark already taken away, must ask for the later one or no call comes.
  it("that finds nothing due asks for a later mark whose ask an earlier time absorbed", async () => {
    await world.core((_core, host) =>
      host.storage.transaction((tx) =>
        tx.exec("INSERT INTO due (kind, stream_id, due_at) VALUES (?, ?, ?)", ["returns", "later", DUE_AT + 5_000]),
      ),
    );
    await world.host.wake.callAt(made(instant(DUE_AT)));
    await world.host.wake.callAt(made(instant(DUE_AT + 5_000)));

    await alarm(DUE_AT);

    expect(world.host.wake.waiting).toBe(DUE_AT + 5_000);
  });

  it("with no mark at all asks nothing", async () => {
    await world.host.wake.callAt(made(instant(DUE_AT)));

    await alarm(DUE_AT);

    expect(world.host.wake.asked).toEqual([DUE_AT]);
    expect(world.host.wake.waiting).toBeUndefined();
  });

  it("cut off partway leaves the mark for the retry it asked for", async () => {
    const mail = await send("mail");
    await handOverCutOff();
    world.host.wake.fire(made(instant(DUE_AT)));

    // `runDue` reads the marks in the first transaction, and the returns read the mailbox in the second.
    await expect(
      world.core(
        (core, host, context) =>
          core.runDue({ ...host, storage: failingAt(host.storage, 1) }, { context, passedOver: unexpected }),
        DUE_AT,
      ),
    ).rejects.toThrow("Cut off");
    expect(await dueRows()).toHaveLength(1);
    expect(world.host.wake.waiting).toBe(DUE_AT + DUE_RETRY);

    await alarm(DUE_AT + DUE_RETRY);

    expect(await statusOf(mail)).toBe("returned: hand_over");
    expect(await dueRows()).toEqual([]);
  });

  it("in a workspace where nothing is due writes nothing and asks nothing", async () => {
    const before = await world.everyValue();

    await world.core((core, host, context) => core.runDue(host, { context, passedOver: unexpected }), DUE_AT);

    expect(await world.everyValue()).toEqual(before);
    expect(world.host.wake.asked).toEqual([]);
  });
});

describe("the alarm's call over a page of marks or more", () => {
  /** Marks returns due for `count` positions no drain ended, which the returns pass over and unmark. */
  async function mark(count: number, at: number): Promise<void> {
    await world.core((_core, host) =>
      host.storage.transaction(async (tx) => {
        for (let each = 0; each < count; each += 1) {
          await tx.exec("INSERT INTO due (kind, stream_id, due_at) VALUES (?, ?, ?)", [
            "returns",
            `marked-${each}`,
            at,
          ]);
        }
      }),
    );
    await world.host.wake.callAt(made(instant(at)));
  }

  it("at a page asks to be called again at once, and that call finds the page done", async () => {
    await mark(DUE_PAGE, DUE_AT);

    await alarm(DUE_AT);

    expect(await dueRows()).toEqual([]);
    expect(world.host.wake.asked).toEqual([DUE_AT, DUE_AT + DUE_RETRY, DUE_AT]);
  });

  it("one past a page leaves the last for the call it asks for at once", async () => {
    await mark(DUE_PAGE + 1, DUE_AT);

    await alarm(DUE_AT);
    expect(await dueRows()).toHaveLength(1);
    expect(world.host.wake.waiting).toBe(DUE_AT);

    await alarm(DUE_AT);
    expect(await dueRows()).toEqual([]);
  });

  it("under a page asks for the earliest mark not yet due", async () => {
    await mark(1, DUE_AT);
    await world.core((_core, host) =>
      host.storage.transaction((tx) =>
        tx.exec("INSERT INTO due (kind, stream_id, due_at) VALUES (?, ?, ?)", ["returns", "later", DUE_AT + 5_000]),
      ),
    );

    await alarm(DUE_AT);

    expect(await dueRows()).toEqual([{ kind: "returns", stream_id: "later", due_at: DUE_AT + 5_000 }]);
    expect(world.host.wake.asked).toEqual([DUE_AT, DUE_AT + DUE_RETRY, DUE_AT + 5_000]);
  });
});

// A later server may write a kind this one does not know. Its reader passes
// such a row over in its page, so the alarm still runs every kind it knows; a
// server rolled back to once threw on the row, which stopped all its work
// (#360, as #387 found). It still asks wake for the row, but no sooner than a
// retry on, so the row is called for when the server that knows its kind is
// back, and a row past its time never calls at once for ever.
describe("the alarm's call over a mark of a kind it does not know", () => {
  const UNKNOWN = "a-later-kind";

  async function markRows(rows: readonly (readonly [kind: string, stream: string, at: number])[]): Promise<void> {
    await world.core((_core, host) =>
      host.storage.transaction(async (tx) => {
        for (const row of rows) await tx.exec("INSERT INTO due (kind, stream_id, due_at) VALUES (?, ?, ?)", row);
      }),
    );
  }

  async function unknownRows(): Promise<readonly unknown[]> {
    return world.core((_core, host) =>
      host.storage.transaction((tx) => tx.query("SELECT * FROM due WHERE kind = ?", [UNKNOWN])),
    );
  }

  /** The call `runDue` at `at` asks for, in a workspace whose marks are only those `markRows` wrote. */
  async function askedAt(at: number): Promise<number | undefined> {
    await world.core((core, host, context) => core.runDue(host, { context, passedOver: unexpected }), at);
    return world.host.wake.waiting;
  }

  it("passes it over, runs the known mark due beside it, and leaves it as it was", async () => {
    const mail = await send("mail");
    await withoutUnaskedMark();
    await handOverCutOff();
    // About the same position as the known mark, as a rollback would leave
    // them, so a run that took away every kind's mark for it would show.
    await markRows([[UNKNOWN, worker.position, DUE_AT - 1]]);

    await alarm(DUE_AT);

    expect(await statusOf(mail)).toBe("returned: hand_over");
    expect(await dueRows()).toEqual([{ kind: UNKNOWN, stream_id: worker.position, due_at: DUE_AT - 1 }]);
    expect(world.host.wake.waiting).toBe(DUE_AT + DUE_RETRY);
  });

  it("does not count it towards a page, so a page of them holds back no known mark", async () => {
    await markRows([
      ...Array.from({ length: DUE_PAGE }, (_, each) => [UNKNOWN, `unknown-${each}`, DUE_AT - 1] as const),
      ["returns", "known", DUE_AT],
    ]);
    await world.host.wake.callAt(made(instant(DUE_AT)));

    await alarm(DUE_AT);

    expect(await dueRows()).toHaveLength(DUE_PAGE);
    expect(await unknownRows()).toHaveLength(DUE_PAGE);
    // Under a page of marks it runs, so no call at once: the next is a retry on.
    expect(world.host.wake.asked.slice(1)).toEqual([DUE_AT + DUE_RETRY, DUE_AT + DUE_RETRY]);
  });

  it("asks wake for a known mark before it", async () => {
    await markRows([
      [UNKNOWN, "earlier", DUE_AT - 1],
      ["returns", "later", DUE_AT + 5_000],
    ]);

    expect(await askedAt(DUE_AT)).toBe(DUE_AT + 5_000);
  });

  it("asks wake for the earliest known mark before it, whichever was written first", async () => {
    // Named against their order in time, so no order but time's gives it.
    await markRows([
      [UNKNOWN, "earlier", DUE_AT - 1],
      ["returns", "a-later", DUE_AT + 8_000],
      ["returns", "z-sooner", DUE_AT + 5_000],
    ]);

    expect(await askedAt(DUE_AT)).toBe(DUE_AT + 5_000);
  });

  it("asks wake for a known mark due at the same time as it", async () => {
    await markRows([
      [UNKNOWN, "earlier", DUE_AT + 1_000],
      ["returns", "beside", DUE_AT + 1_000],
    ]);

    expect(await askedAt(DUE_AT)).toBe(DUE_AT + 1_000);
  });

  it("asks wake for the earliest of two, whichever was written first", async () => {
    await markRows([
      [UNKNOWN, "a-later", DUE_AT + 3 * DUE_RETRY],
      [UNKNOWN, "z-sooner", DUE_AT + 2 * DUE_RETRY],
    ]);

    expect(await askedAt(DUE_AT)).toBe(DUE_AT + 2 * DUE_RETRY);
  });

  it("asks wake for it before a known mark that waits longer", async () => {
    await markRows([
      [UNKNOWN, "due", DUE_AT - 1],
      ["returns", "much-later", DUE_AT + 10 * DUE_RETRY],
    ]);

    expect(await askedAt(DUE_AT)).toBe(DUE_AT + DUE_RETRY);
  });

  it("asks wake for it once past its time a retry on, every call until a server that knows it takes it", async () => {
    await markRows([[UNKNOWN, "due", DUE_AT - 1]]);
    const before = await world.everyValue();

    expect(await askedAt(DUE_AT)).toBe(DUE_AT + DUE_RETRY);
    world.host.wake.fire(made(instant(DUE_AT + DUE_RETRY)));
    expect(await askedAt(DUE_AT + DUE_RETRY)).toBe(DUE_AT + 2 * DUE_RETRY);
    expect(await world.everyValue()).toEqual(before);
  });

  it("asks wake for its own time when that is a retry on", async () => {
    await markRows([[UNKNOWN, "at-the-bound", DUE_AT + DUE_RETRY]]);

    expect(await askedAt(DUE_AT)).toBe(DUE_AT + DUE_RETRY);
  });

  it("asks wake for its own time when that is later than a retry on", async () => {
    await markRows([[UNKNOWN, "past-the-bound", DUE_AT + DUE_RETRY + 1]]);

    expect(await askedAt(DUE_AT)).toBe(DUE_AT + DUE_RETRY + 1);
  });

  it("asks wake for a retry on when its own time is sooner but not yet past", async () => {
    await markRows([[UNKNOWN, "sooner", DUE_AT + DUE_RETRY - 1]]);

    expect(await askedAt(DUE_AT)).toBe(DUE_AT + DUE_RETRY);
  });

  /** The first step of each statement's plan, as `read` runs them. */
  async function plansOf(read: (tx: StorageTransaction) => Promise<unknown>): Promise<readonly string[]> {
    return world.core((_core, host) =>
      host.storage.transaction(async (tx) => {
        const ran: { sql: string; params: readonly SqlValue[] }[] = [];
        const watched: StorageTransaction = {
          exec: (sql, params) => tx.exec(sql, params),
          query: (sql, params) => {
            ran.push({ sql, params });
            return tx.query(sql, params);
          },
        };
        await read(watched);
        const plans: string[] = [];
        for (const statement of ran) {
          const [step] = await tx.query(`EXPLAIN QUERY PLAN ${statement.sql}`, statement.params);
          plans.push(String(step?.detail));
        }
        return plans;
      }),
    );
  }

  // The reads are written for `due_by_time`: with no statistics SQLite would
  // otherwise search the primary key by kind, read every mark and sort them.
  it("reads a page of what is due by the time index", async () => {
    await markRows([[UNKNOWN, "earlier", DUE_AT - 1]]);

    expect(await plansOf((tx) => readDue(tx, { now: made(instant(DUE_AT)), limit: DUE_PAGE }))).toEqual([
      "SEARCH due USING INDEX due_by_time (due_at<?)",
    ]);
  });

  it("reads only the earliest mark, by the time index, when its kind is known", async () => {
    await markRows([
      ["returns", "known", DUE_AT],
      [UNKNOWN, "later", DUE_AT + 1_000],
    ]);

    expect(await plansOf((tx) => earliestDue(tx, { now: made(instant(DUE_AT)) }))).toEqual([
      "SCAN due USING INDEX due_by_time",
    ]);
  });

  it("reads the earliest known mark after an unknown one by the time index, from that one's time", async () => {
    await markRows([
      [UNKNOWN, "earlier", DUE_AT - 1],
      ["returns", "known", DUE_AT],
    ]);

    expect(await plansOf((tx) => earliestDue(tx, { now: made(instant(DUE_AT)) }))).toEqual([
      "SCAN due USING INDEX due_by_time",
      "SEARCH due USING INDEX due_by_time (due_at>?)",
    ]);
  });

  it("asks wake for the earliest known mark when the unknown one waits longer", async () => {
    await markRows([
      ["returns", "known", DUE_AT],
      [UNKNOWN, "sooner", DUE_AT + 1_000],
      ["returns", "later", DUE_AT + 5_000],
    ]);
    await world.host.wake.callAt(made(instant(DUE_AT)));

    await alarm(DUE_AT);

    expect(world.host.wake.asked).toEqual([DUE_AT, DUE_AT + DUE_RETRY, DUE_AT + 5_000]);
  });
});

// A binding marks `session_returns` once mail can be sent to one session
// (#360, part 4). This server knows the kind before any server writes it, so a
// rollback to here reads the row, runs every other mark, and keeps the row,
// moved a retry on, for the server that knows its work.
describe("the alarm's call over a session's returns beside a drain's", () => {
  // The hand-over's own returns take the last session's mail back, so the
  // look that follows finds none sent to a session before it (#360, part 4).
  it("runs the drain's mark beside it, and takes away a session's mark that finds nothing left", async () => {
    const mail = await send("mail");
    await withoutUnaskedMark();
    await handOverCutOff();
    await world.core((_core, host) =>
      host.storage.transaction((tx) =>
        tx.exec("INSERT INTO due (kind, stream_id, due_at) VALUES (?, ?, ?)", [
          "session_returns",
          worker.position,
          DUE_AT - 1,
        ]),
      ),
    );

    await alarm(DUE_AT);

    expect(await statusOf(mail)).toBe("returned: hand_over");
    expect(await dueRows()).toEqual([]);
  });
});

describe("the alarm's call over a mark whose work throws", () => {
  // A position stream holding an event its model's schema refuses: an
  // expiry's load of it throws, inside its transaction's own work, which is
  // the mark's own fault and not the store's.
  async function broken(position: string): Promise<void> {
    await world.core((core, host, context) =>
      host.storage.transaction(async (tx) => {
        const appended = await core.appendEvents(tx, {
          stream: { kind: "position", id: position },
          expectedVersion: 0,
          recordedAt: context.now,
          events: [
            {
              type: "PositionCreated",
              v: 99,
              stream: { kind: "position", id: position },
              assertedBy: { kind: "control_plane" },
              occurredAt: context.now,
              commandId: made(core.commandId(`broken-${position}`)),
              payload: {},
            },
          ],
        });
        if (!appended.ok) throw new Error(`The broken event did not append: ${appended.error.code}`);
        await tx.exec("INSERT INTO due (kind, stream_id, due_at) VALUES (?, ?, ?)", ["drain", position, DUE_AT]);
      }),
    );
    await world.host.wake.callAt(made(instant(DUE_AT)));
  }

  // The marks a call at `at` passes over, each as it is given.
  async function passingOver(at: number): Promise<readonly PassedOver[]> {
    const given: PassedOver[] = [];
    await world.core(
      (core, host, context) => core.runDue(host, { context, passedOver: (mark) => given.push(mark) }),
      at,
    );
    return given;
  }

  it("passes over it, runs the marks after it, gives it at once and moves it a retry on", async () => {
    // A drain sorts before a return at the same time, so the broken mark is read first.
    await broken("broken");
    const mail = await send("mail");
    await handOverCutOff();

    world.host.wake.fire(made(instant(DUE_AT)));
    const passedOver = await passingOver(DUE_AT);

    expect(passedOver.map(({ kind, position }) => ({ kind, position }))).toEqual([
      { kind: "drain", position: "broken" },
    ]);
    expect(passedOver[0]?.error).toBeInstanceOf(Error);
    expect(await statusOf(mail)).toBe("returned: hand_over");
    expect(await dueRows()).toEqual([{ kind: "drain", stream_id: "broken", due_at: DUE_AT + DUE_RETRY }]);
    expect(world.host.wake.waiting).toBe(DUE_AT + DUE_RETRY);
  });

  it("is not met again by the call a full page asks for at once", async () => {
    await broken("broken");
    await world.core((_core, host) =>
      host.storage.transaction(async (tx) => {
        for (let each = 1; each < DUE_PAGE; each += 1) {
          await tx.exec("INSERT INTO due (kind, stream_id, due_at) VALUES (?, ?, ?)", [
            "returns",
            `marked-${each}`,
            DUE_AT,
          ]);
        }
      }),
    );

    world.host.wake.fire(made(instant(DUE_AT)));
    expect((await passingOver(DUE_AT)).map(({ position }) => position)).toEqual(["broken"]);
    expect(world.host.wake.waiting).toBe(DUE_AT);
    const again = await passingOver(DUE_AT);

    expect(again).toEqual([]);
    expect(await dueRows()).toEqual([{ kind: "drain", stream_id: "broken", due_at: DUE_AT + DUE_RETRY }]);
  });

  it("is tried again at the retry, and passed over again while it still throws", async () => {
    await broken("broken");

    world.host.wake.fire(made(instant(DUE_AT)));
    await passingOver(DUE_AT);
    world.host.wake.fire(made(instant(DUE_AT + DUE_RETRY)));
    const again = await passingOver(DUE_AT + DUE_RETRY);

    expect(again.map(({ position }) => position)).toEqual(["broken"]);
    expect(await dueRows()).toEqual([{ kind: "drain", stream_id: "broken", due_at: DUE_AT + 2 * DUE_RETRY }]);
  });

  it("ends the run when storage refuses a statement of the work, and moves the mark a retry on first", async () => {
    const mail = await send("mail");
    await handOverCutOff();
    world.host.wake.fire(made(instant(DUE_AT)));

    // The returns' first statement is the read of the mailbox, in the second transaction.
    await expect(
      world.core(
        (core, host, context) =>
          core.runDue({ ...host, storage: refusingStatementsIn(host.storage, 1) }, { context, passedOver: unexpected }),
        DUE_AT,
      ),
    ).rejects.toThrow("Refused");
    expect(await dueRows()).toEqual([{ kind: "returns", stream_id: worker.position, due_at: DUE_AT + DUE_RETRY }]);
    expect(await statusOf(mail)).not.toBe("returned: hand_over");
  });

  it("ends the run when storage refuses a write of the work, and moves the mark a retry on first", async () => {
    await send("mail");
    await handOverCutOff();
    world.host.wake.fire(made(instant(DUE_AT)));

    // The third transaction is the return's command: its reads get through, and its append is refused.
    await expect(
      world.core(
        (core, host, context) =>
          core.runDue(
            { ...host, storage: refusingStatementsIn(host.storage, 2, "writes") },
            { context, passedOver: unexpected },
          ),
        DUE_AT,
      ),
    ).rejects.toThrow("Refused");
    expect(await dueRows()).toEqual([{ kind: "returns", stream_id: worker.position, due_at: DUE_AT + DUE_RETRY }]);
  });

  it("ends the run when a transaction of the work is not committed, and moves the mark a retry on first", async () => {
    const mail = await send("mail");
    await handOverCutOff();
    world.host.wake.fire(made(instant(DUE_AT)));

    // The third transaction is the return's command: its work runs whole, and its commit fails.
    await expect(
      world.core(
        (core, host, context) =>
          core.runDue({ ...host, storage: uncommittedAt(host.storage, 2) }, { context, passedOver: unexpected }),
        DUE_AT,
      ),
    ).rejects.toThrow("Not committed");
    expect(await dueRows()).toEqual([{ kind: "returns", stream_id: worker.position, due_at: DUE_AT + DUE_RETRY }]);
    // The return's command was undone with its commit, so its delivery is still open.
    expect(await statusOf(mail)).toBe("created");
  });

  it("ends the run when the store fails with an error of its own as it undoes the work that threw", async () => {
    await broken("broken");

    // The second transaction is the expiry's command, whose load throws; the store then fails as it undoes it.
    await expect(
      world.core(
        (core, host, context) =>
          core.runDue({ ...host, storage: failingUndoAt(host.storage, 1) }, { context, passedOver: unexpected }),
        DUE_AT,
      ),
    ).rejects.toMatchObject({
      message: "A host part failed the work due of kind drain for broken, moved a retry on: Not undone",
    });
    expect(await dueRows()).toEqual([{ kind: "drain", stream_id: "broken", due_at: DUE_AT + DUE_RETRY }]);
  });

  it("gives a mark it passed over before a later fault ends the run", async () => {
    await broken("broken");
    await send("mail");
    await handOverCutOff();
    world.host.wake.fire(made(instant(DUE_AT)));

    const given: PassedOver[] = [];
    await expect(
      world.core(
        (core, host, context) =>
          core.runDue(
            { ...host, notify: { mailWaiting: () => Promise.reject(new Error("Notify failed")) } },
            { context, passedOver: (mark) => given.push(mark) },
          ),
        DUE_AT,
      ),
    ).rejects.toThrow("Notify failed");
    expect(given.map(({ position }) => position)).toEqual(["broken"]);
  });

  it("gives a mark whose work threw before its move, so a move that fails loses none", async () => {
    await broken("broken");
    world.host.wake.fire(made(instant(DUE_AT)));

    // The marks are read in the first transaction, the broken expiry's load
    // throws in the second, and its move is the third.
    const given: PassedOver[] = [];
    await expect(
      world.core(
        (core, host, context) =>
          core.runDue(
            { ...host, storage: failingAt(host.storage, 2) },
            { context, passedOver: (mark) => given.push(mark) },
          ),
        DUE_AT,
      ),
    ).rejects.toThrow("Cut off");
    expect(given.map(({ position }) => position)).toEqual(["broken"]);
  });

  it("ends the run with the host's fault when the move after it fails too", async () => {
    await send("mail");
    await handOverCutOff();
    world.host.wake.fire(made(instant(DUE_AT)));

    // The returns' statements are refused in the second transaction, and the move is the third.
    await expect(
      world.core(
        (core, host, context) =>
          core.runDue(
            { ...host, storage: refusingStatementsIn(failingAt(host.storage, 2), 1) },
            { context, passedOver: unexpected },
          ),
        DUE_AT,
      ),
    ).rejects.toThrow(
      `A host part failed the work due of kind returns for ${worker.position}, not moved, as its move failed too: Refused`,
    );
    expect(await dueRows()).toEqual([{ kind: "returns", stream_id: worker.position, due_at: DUE_AT }]);
  });

  it("ends the run when notify throws before it gives a promise, as when it rejects", async () => {
    await send("mail");
    await handOverCutOff();
    world.host.wake.fire(made(instant(DUE_AT)));

    await expect(
      world.core(
        (core, host, context) =>
          core.runDue(
            {
              ...host,
              notify: {
                mailWaiting: (): Promise<void> => {
                  throw new Error("Notify threw");
                },
              },
            },
            { context, passedOver: unexpected },
          ),
        DUE_AT,
      ),
    ).rejects.toThrow("Notify threw");
    expect(await dueRows()).toEqual([{ kind: "returns", stream_id: worker.position, due_at: DUE_AT + DUE_RETRY }]);
  });

  for (const statement of ["exec", "query"] as const) {
    it(`ends the run when a transaction's ${statement} throws before it gives a promise, as when it rejects`, async () => {
      const mail = await send("mail");
      await handOverCutOff();
      world.host.wake.fire(made(instant(DUE_AT)));

      // The second transaction is the returns' read of the mailbox; the third, the return's command, appends.
      await expect(
        world.core(
          (core, host, context) =>
            core.runDue(
              {
                ...host,
                storage: throwingStatementIn(host.storage, { index: statement === "query" ? 1 : 2, statement }),
              },
              { context, passedOver: unexpected },
            ),
          DUE_AT,
        ),
      ).rejects.toMatchObject({
        message: `A host part failed the work due of kind returns for ${worker.position}, moved a retry on: Threw`,
      });
      expect(await dueRows()).toEqual([{ kind: "returns", stream_id: worker.position, due_at: DUE_AT + DUE_RETRY }]);
      expect(await statusOf(mail)).not.toBe("returned: hand_over");
    });
  }

  it("ends the run when notify fails, and moves the mark a retry on first", async () => {
    await send("mail");
    await handOverCutOff();
    world.host.wake.fire(made(instant(DUE_AT)));

    await expect(
      world.core(
        (core, host, context) =>
          core.runDue(
            { ...host, notify: { mailWaiting: () => Promise.reject(new Error("Notify failed")) } },
            { context, passedOver: unexpected },
          ),
        DUE_AT,
      ),
    ).rejects.toMatchObject({
      message: `A host part failed the work due of kind returns for ${worker.position}, moved a retry on: Notify failed`,
      cause: { message: "Notify failed" },
    });
    expect(await dueRows()).toEqual([{ kind: "returns", stream_id: worker.position, due_at: DUE_AT + DUE_RETRY }]);
  });
});

/**
 * A storage whose transaction at `index`, counted from 0, runs its work and
 * then fails to commit: it throws inside the store's own transaction, after
 * the work, so what the work wrote is undone.
 */
function uncommittedAt(storage: Storage, index: number): Storage {
  let count = 0;
  return {
    transaction: (work) => {
      const at = count;
      count += 1;
      return storage.transaction(async (tx) => {
        const result = await work(tx);
        if (at === index) throw new Error("Not committed");
        return result;
      });
    },
  };
}

/**
 * A storage whose transaction at `index`, counted from 0, fails with an error
 * of its own when it fails, as a store whose undoing of a transaction fails
 * would: its work's own error does not reach the caller.
 */
function failingUndoAt(storage: Storage, index: number): Storage {
  let count = 0;
  return {
    transaction: (work) => {
      const at = count;
      count += 1;
      const done = storage.transaction(work);
      return at === index ? done.catch(() => Promise.reject(new Error("Not undone"))) : done;
    },
  };
}

/**
 * A storage whose transaction at `index`, counted from 0, refuses its
 * statements, as a store failing would: every one, or its writes alone.
 */
function refusingStatementsIn(storage: Storage, index: number, refused: "all" | "writes" = "all"): Storage {
  let count = 0;
  return {
    transaction: (work) => {
      const at = count;
      count += 1;
      if (at !== index) return storage.transaction(work);
      return storage.transaction((tx) =>
        work({
          exec: () => Promise.reject(new Error("Refused")),
          query:
            refused === "all" ? () => Promise.reject(new Error("Refused")) : (sql, params) => tx.query(sql, params),
        }),
      );
    },
  };
}

/**
 * A storage whose transaction at `index`, counted from 0, has a `statement`
 * that throws as it is called, before it gives a promise, as a host's binding
 * may; the transaction's other statement runs as usual.
 */
function throwingStatementIn(
  storage: Storage,
  at: { readonly index: number; readonly statement: "exec" | "query" },
): Storage {
  let count = 0;
  return {
    transaction: (work) => {
      const current = count;
      count += 1;
      if (current !== at.index) return storage.transaction(work);
      return storage.transaction((tx) =>
        work({
          exec:
            at.statement === "exec"
              ? (): Promise<void> => {
                  throw new Error("Threw");
                }
              : (sql, params) => tx.exec(sql, params),
          query:
            at.statement === "query"
              ? (): Promise<readonly StorageRow[]> => {
                  throw new Error("Threw");
                }
              : (sql, params) => tx.query(sql, params),
        }),
      );
    },
  };
}

// A run that passes over no mark: one passed over is a fault the test did not stage.
function unexpected(mark: { readonly error: unknown }): never {
  throw new Error("A mark was passed over", { cause: mark.error });
}
