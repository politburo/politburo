import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import { made } from "../../test-support/topology/topology-world.ts";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  reportedInAnswer,
  sentAnswer,
} from "../http-operations/http-operations.ts";
import { countSending } from "../message/message-counts.ts";
import { positionId } from "../position-id/position-id.ts";
import { LIMIT_DAY } from "../send-limit/send-limit.ts";
import { instant } from "../time/time.ts";
import {
  type CountedRecipient,
  openSendCounts,
  readSendCounts,
  SEND_COUNTS_VERSION,
  type SendCounts,
} from "./send-counts.ts";

// Given a lead and two workers whose sessions reported in, when mail is sent,
// acked or returned, then the counts the limits on sending read are kept in
// the command's transaction, and a rebuild from the log gives the same counts
// (#381, part 2).

type Session = { readonly position: string; readonly token: string };

const ADA = { person: "ada-credential" } as const;
const TEAMS = { payments: { lead: { role: "lead" }, worker: { role: "worker" }, other: { role: "worker" } } };
const MINUTE = 60_000;
/** A time within the minute it falls in, so each count is read at that minute's last instant. */
const NOW = 1_000 * MINUTE + 5_000;
/** The last instant of {@link NOW}'s minute, at which its sends are counted. */
const COUNTED_AT = 1_001 * MINUTE - 1;

let world: HttpWorld;
let lead: Session;
let worker: Session;
let other: Session;
beforeEach(async () => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
  const applied = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: "apply", topology: "build", baseVersion: 0, document: { topology: "build", teams: TEAMS } },
        { ...ADA, now: NOW },
      ),
    ),
  );
  const idOf = (key: string): string => {
    const found = applied.positions.find((each) => each.key === key);
    if (found === undefined) throw new Error(`The apply made no position ${key}`);
    return found.id;
  };
  lead = await reportIn(idOf("payments/lead"), "first");
  worker = await reportIn(idOf("payments/worker"), "first");
  other = await reportIn(idOf("payments/other"), "first");
});
afterEach(() => world.dispose());

async function reportIn(position: string, prefix: string): Promise<Session> {
  const issued = issuedEnrolmentCodeAnswer.parse(
    resultOf(
      await world.post(
        "issue_enrolment_code",
        { commandId: `issue-${prefix}-${position}`, topology: "build", position },
        { ...ADA, now: NOW },
      ),
    ),
  );
  const reported = reportedInAnswer.parse(
    resultOf(
      await world.post("report_in", { commandId: `report-${prefix}-${position}`, code: issued.code }, { now: NOW }),
    ),
  );
  return { position, token: reported.token };
}

async function send(
  from: Session,
  id: string,
  options: { readonly to: object; readonly now?: number; readonly kind?: string },
): Promise<readonly string[]> {
  const sent = sentAnswer.parse(
    resultOf(
      await world.post(
        "send",
        { commandId: id, topology: "build", to: options.to, kind: options.kind ?? "direct", body: id },
        { authorization: `Bearer ${from.token}`, now: options.now ?? NOW },
      ),
    ),
  );
  return sent.deliveries;
}

function toPosition(session: Session): object {
  return { kind: "position", position: session.position };
}

/** A receive by `session`, which hands over what waits for it. */
async function receive(session: Session): Promise<void> {
  resultOf(await world.post("receive", { topology: "build", after: 0 }, { authorization: `Bearer ${session.token}` }));
}

async function ackReceipt(session: Session, delivery: string, id: string, now = NOW): Promise<void> {
  resultOf(
    await world.post(
      "ack_receipt",
      { commandId: id, topology: "build", delivery },
      { authorization: `Bearer ${session.token}`, now },
    ),
  );
}

/** The counts the judge would read for a send by `sender` at `at`, to the worker and the owners. */
async function countsOf(
  sender: Session,
  at = NOW,
  to: readonly CountedRecipient[] = recipients(),
): Promise<SendCounts> {
  return world.core(
    (_core, host) =>
      host.storage.transaction((tx) =>
        readSendCounts(tx, { sender: made(positionId(sender.position)), recipients: to, at: made(instant(at)) }),
      ),
    at,
  );
}

function recipients(): readonly CountedRecipient[] {
  return [
    { kind: "position", position: made(positionId(worker.position)), directing: "directs_one_way" },
    { kind: "person_role", role: "owner" },
  ];
}

/** Every row the index holds, in an order that does not depend on how they were written. */
async function indexRows(): Promise<{ readonly counts: readonly unknown[]; readonly notTaken: readonly unknown[] }> {
  return world.core((_core, host) =>
    host.storage.transaction(async (tx) => ({
      counts: await tx.query("SELECT * FROM send_counts ORDER BY sender, recipient_kind, recipient, minute", []),
      notTaken: await tx.query("SELECT * FROM send_not_taken ORDER BY sender, recipient, delivery_id", []),
    })),
  );
}

/** Empties the index and takes its version away, so the next call's open rebuilds it from the log, at the world's `GIVEN_AT`. */
async function forgetIndex(): Promise<void> {
  await world.core((_core, host) =>
    host.storage.transaction(async (tx) => {
      await tx.exec("DELETE FROM send_counts", []);
      await tx.exec("DELETE FROM send_not_taken", []);
      await tx.exec("DELETE FROM index_versions WHERE name = 'send_counts'", []);
    }),
  );
}

describe("a send", () => {
  it("counts a position's message to a position, its delivery and a place not taken", async () => {
    await send(lead, "first", { to: toPosition(worker) });
    await send(lead, "second", { to: toPosition(worker) });

    expect(await countsOf(lead)).toEqual({
      recipients: [
        {
          kind: "position",
          position: worker.position,
          directing: "directs_one_way",
          notTaken: 2,
          sent: [{ at: COUNTED_AT, count: 2 }],
          received: [],
        },
        { kind: "person_role", role: "owner", sent: [] },
      ],
      deliveries: [{ at: COUNTED_AT, count: 2 }],
    });
  });

  it("counts a message to one session under its position", async () => {
    await send(lead, "to-session", { to: { kind: "session", position: worker.position, generation: 1 } });

    const [counted] = (await countsOf(lead)).recipients;
    expect(counted).toMatchObject({ notTaken: 1, sent: [{ at: COUNTED_AT, count: 1 }] });
  });

  it("counts a message to the owners, which takes no place and counts no delivery", async () => {
    await send(lead, "to-owners", { to: { kind: "person_role", role: "owner" }, kind: "inform" });

    expect(await countsOf(lead)).toEqual({
      recipients: [
        {
          kind: "position",
          position: worker.position,
          directing: "directs_one_way",
          notTaken: 0,
          sent: [],
          received: [],
        },
        { kind: "person_role", role: "owner", sent: [{ at: COUNTED_AT, count: 1 }] },
      ],
      deliveries: [],
    });
    expect((await indexRows()).notTaken).toEqual([]);
  });

  it("reads the recipient's messages to the sender as received, and counts each sender apart", async () => {
    await send(lead, "down", { to: toPosition(worker) });
    await send(worker, "up", { to: toPosition(lead), kind: "inform" });
    await send(worker, "up-again", { to: toPosition(lead), kind: "inform" });
    await send(lead, "across", { to: toPosition(other) });

    const [toWorker] = (await countsOf(lead)).recipients;
    expect(toWorker).toMatchObject({ sent: [{ at: COUNTED_AT, count: 1 }], received: [{ at: COUNTED_AT, count: 2 }] });
    expect((await countsOf(lead)).deliveries).toEqual([{ at: COUNTED_AT, count: 2 }]);
    const [fromWorker] = (
      await countsOf(worker, NOW, [
        { kind: "position", position: made(positionId(lead.position)), directing: "not_one_way" },
      ])
    ).recipients;
    expect(fromWorker).toMatchObject({ notTaken: 2, sent: [{ at: COUNTED_AT, count: 2 }], received: [{ count: 1 }] });
  });

  it("counts a position's message to itself once, as sent and not as received", async () => {
    // A worker whose role may message its own team may write to its own position.
    resultOf(
      await world.post(
        "apply_topology",
        {
          commandId: "self",
          topology: "build",
          baseVersion: 1,
          document: {
            topology: "build",
            roles: { worker: { grants: [{ may: "message", over: "team" }] } },
            teams: TEAMS,
          },
        },
        { ...ADA, now: NOW },
      ),
    );

    await send(worker, "to-self", { to: toPosition(worker), kind: "inform" });

    const self: CountedRecipient = {
      kind: "position",
      position: made(positionId(worker.position)),
      directing: "not_one_way",
    };
    const [counted] = (await countsOf(worker, NOW, [self])).recipients;
    expect(counted).toMatchObject({ sent: [{ count: 1 }], received: [] });
  });

  it("counts a person's message for no one", async () => {
    resultOf(
      await world.post(
        "send",
        { commandId: "from-ada", topology: "build", to: toPosition(worker), kind: "direct", body: "hello" },
        { ...ADA, now: NOW },
      ),
    );

    expect(await indexRows()).toEqual({ counts: [], notTaken: [] });
  });

  it("counts each minute apart, and keeps the counts across a later session of the sender", async () => {
    await send(lead, "first", { to: toPosition(worker) });
    lead = await reportIn(lead.position, "second");
    await send(lead, "second", { to: toPosition(worker), now: NOW + MINUTE });

    const [counted] = (await countsOf(lead, NOW + MINUTE)).recipients;
    expect(counted).toMatchObject({
      notTaken: 2,
      sent: [
        { at: COUNTED_AT, count: 1 },
        { at: COUNTED_AT + MINUTE, count: 1 },
      ],
    });
  });

  it("counts nothing again on a retry", async () => {
    await send(lead, "once", { to: toPosition(worker) });
    const before = await indexRows();

    await send(lead, "once", { to: toPosition(worker) });

    expect(await indexRows()).toEqual(before);
  });
});

describe("the last day", () => {
  it("reads a minute's sends until its last instant is a day old, and none after", async () => {
    await send(lead, "first", { to: toPosition(worker) });

    expect((await countsOf(lead, COUNTED_AT + LIMIT_DAY - 1)).deliveries).toEqual([{ at: COUNTED_AT, count: 1 }]);
    expect((await countsOf(lead, COUNTED_AT + LIMIT_DAY)).deliveries).toEqual([]);
  });

  it("takes a sender's rows of minutes out of the day away at its next send, and keeps a delivery not taken", async () => {
    await send(lead, "old", { to: toPosition(worker) });
    await send(worker, "old-up", { to: toPosition(lead), kind: "inform" });
    const later = COUNTED_AT + LIMIT_DAY;

    await send(lead, "new", { to: toPosition(worker), now: later });

    const { counts } = await indexRows();
    expect(counts).toEqual([
      expect.objectContaining({ sender: lead.position, minute: Math.floor(later / MINUTE) }),
      // The worker has not sent since, so its old row stays until it does, and is passed over when read.
      expect.objectContaining({ sender: worker.position, minute: 1_000 }),
    ]);
    const [counted] = (await countsOf(lead, later)).recipients;
    expect(counted).toMatchObject({ notTaken: 2, received: [] });
  });

  it("keeps a sender's rows of the minute that is still in the day", async () => {
    await send(lead, "old", { to: toPosition(worker) });

    await send(lead, "new", { to: toPosition(worker), now: COUNTED_AT + LIMIT_DAY - 1 });

    expect((await indexRows()).counts).toHaveLength(2);
  });
});

describe("a receipt ack", () => {
  it("frees the place its delivery took, and a refused second ack frees no other", async () => {
    const [first] = await send(lead, "first", { to: toPosition(worker) });
    await send(lead, "second", { to: toPosition(worker) });
    if (first === undefined) throw new Error("The send made no delivery");
    await receive(worker);

    await ackReceipt(worker, first, "ack-1");
    const [once] = (await countsOf(lead)).recipients;
    const again = await world.post(
      "ack_receipt",
      { commandId: "ack-2", topology: "build", delivery: first },
      { authorization: `Bearer ${worker.token}`, now: NOW },
    );

    expect(once).toMatchObject({ notTaken: 1, sent: [{ count: 2 }] });
    expect(again.status).toBe(409);
    expect((await countsOf(lead)).recipients[0]).toMatchObject({ notTaken: 1 });
  });
});

describe("a later session's receipt ack", () => {
  it("frees no place again for a delivery an earlier session acked, live and in a rebuild that holds a return too", async () => {
    const [first] = await send(lead, "first", { to: toPosition(worker) });
    await send(lead, "second", { to: toPosition(worker) });
    await send(lead, "to-session", { to: { kind: "session", position: worker.position, generation: 1 } });
    if (first === undefined) throw new Error("The send made no delivery");
    await receive(worker);
    await ackReceipt(worker, first, "ack-first");
    const later = await reportIn(worker.position, "second");
    await alarm();
    await receive(later);

    await ackReceipt(later, first, "ack-later");

    const log = await world.log();
    expect(log.filter((event) => event.type === "ReceiptAcked")).toHaveLength(2);
    expect(log.filter((event) => event.type === "DeliveryReturned")).toHaveLength(1);
    const live = await indexRows();
    expect(live.notTaken).toHaveLength(1);
    expect((await countsOf(lead)).recipients[0]).toMatchObject({ notTaken: 1, sent: [{ count: 3 }] });
    await forgetIndex();
    expect(await indexRows()).toEqual(live);
  });
});

/** The alarm's call at {@link NOW}: fires the fake wake and runs the work due, as the host does. */
async function alarm(): Promise<void> {
  world.host.wake.fire(made(instant(NOW)));
  await world.core(
    (core, host, context) =>
      core.runDue(host, {
        context,
        passedOver: (passed) => {
          throw new Error(`A mark was passed over: ${JSON.stringify(passed)}`);
        },
      }),
    NOW,
  );
}

describe("a return", () => {
  it("frees the place its delivery took when its session is replaced", async () => {
    await send(lead, "to-session", { to: { kind: "session", position: worker.position, generation: 1 } });
    await send(lead, "to-position", { to: toPosition(worker) });
    await reportIn(worker.position, "second");

    await alarm();

    expect((await world.log()).filter((event) => event.type === "DeliveryReturned")).toHaveLength(1);
    const [counted] = (await countsOf(lead)).recipients;
    expect(counted).toMatchObject({ notTaken: 1, sent: [{ count: 2 }] });
  });

  it("frees nothing more for a delivery whose receipt was acked", async () => {
    const [delivery] = await send(lead, "to-session", {
      to: { kind: "session", position: worker.position, generation: 1 },
    });
    await send(lead, "to-position", { to: toPosition(worker) });
    if (delivery === undefined) throw new Error("The send made no delivery");
    await receive(worker);
    await ackReceipt(worker, delivery, "ack");
    await reportIn(worker.position, "second");

    await alarm();

    expect((await world.log()).filter((event) => event.type === "DeliveryReturned")).toHaveLength(1);
    expect((await countsOf(lead)).recipients[0]).toMatchObject({ notTaken: 1 });
  });
});

describe("a rebuild", () => {
  it("writes from the log the rows the commands wrote", async () => {
    const [received] = await send(lead, "first", { to: toPosition(worker) });
    await send(lead, "second", { to: toPosition(worker), now: NOW + MINUTE });
    await send(lead, "owners", { to: { kind: "person_role", role: "owner" }, kind: "inform", now: NOW + MINUTE });
    await send(worker, "up", { to: toPosition(lead), kind: "inform" });
    await send(lead, "across", { to: toPosition(other) });
    if (received === undefined) throw new Error("The send made no delivery");
    await receive(worker);
    await ackReceipt(worker, received, "ack");
    const live = await indexRows();
    expect(live.counts).not.toEqual([]);
    expect(live.notTaken).not.toEqual([]);

    await forgetIndex();

    expect(await indexRows()).toEqual(live);
  });

  it("keeps no rows of minutes out of the day, but every delivery not taken", async () => {
    await send(lead, "old", { to: toPosition(worker) });
    await send(lead, "new", { to: toPosition(other), now: NOW + LIMIT_DAY });
    expect((await indexRows()).counts).toHaveLength(2);

    await rebuildAt(COUNTED_AT + LIMIT_DAY, {}, "DELETE FROM index_versions WHERE name = 'send_counts'");

    const { counts, notTaken } = await indexRows();
    expect(counts).toEqual([
      expect.objectContaining({ recipient: other.position, minute: Math.floor((NOW + LIMIT_DAY) / MINUTE) }),
    ]);
    expect(notTaken).toHaveLength(2);
  });

  it("reads every page of the log, so a log longer than a page is counted whole", async () => {
    const [received] = await send(lead, "first", { to: toPosition(worker) });
    await send(lead, "second", { to: toPosition(worker), now: NOW + MINUTE });
    await send(worker, "up", { to: toPosition(lead), kind: "inform" });
    if (received === undefined) throw new Error("The send made no delivery");
    await receive(worker);
    await ackReceipt(worker, received, "ack");
    const live = await indexRows();
    const events = (await world.log()).length;

    // A page of one event, so the log's last send is many pages in.
    await rebuildAt(NOW + MINUTE, { pageSize: 1 }, "DELETE FROM index_versions WHERE name = 'send_counts'");

    expect(events).toBeGreaterThan(2);
    expect(await indexRows()).toEqual(live);
  });

  it("runs when the version recorded differs, and records the code's version at the time it ran", async () => {
    await send(lead, "first", { to: toPosition(worker) });
    const live = await indexRows();

    await rebuildAt(
      NOW + 7,
      {},
      "DELETE FROM send_not_taken",
      `UPDATE index_versions SET version = ${SEND_COUNTS_VERSION + 1} WHERE name = 'send_counts'`,
    );

    expect(await versions()).toEqual([{ name: "send_counts", version: SEND_COUNTS_VERSION, rebuilt_at: NOW + 7 }]);
    expect(await indexRows()).toEqual(live);
  });

  it("does not run while the version recorded is the code's", async () => {
    await send(lead, "first", { to: toPosition(worker) });
    const [recorded] = await versions();

    await rebuildAt(NOW + 7, {}, "DELETE FROM send_not_taken");

    expect((await indexRows()).notTaken).toEqual([]);
    expect(await versions()).toEqual([recorded]);
  });
});

/**
 * Runs `statements`, then opens the index at `at`, as a workspace's open
 * does, in one call. Each world call opens the workspace at a fixed time
 * first, which would rebuild what the statements took away, so a test that
 * needs the open's own time makes both in the call after that open, with the
 * message model's reader the workspace passes.
 */
async function rebuildAt(
  at: number,
  options: { readonly pageSize?: number },
  ...statements: readonly string[]
): Promise<void> {
  await world.core(async (_core, host) => {
    await host.storage.transaction(async (tx) => {
      for (const statement of statements) await tx.exec(statement, []);
    });
    await openSendCounts(host.storage, { at: made(instant(at)), count: countSending, ...options });
  });
}

async function versions(): Promise<readonly unknown[]> {
  return world.core((_core, host) =>
    host.storage.transaction((tx) => tx.query("SELECT name, version, rebuilt_at FROM index_versions", [])),
  );
}
