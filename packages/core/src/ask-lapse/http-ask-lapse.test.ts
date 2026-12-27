import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Core, type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import { command, made } from "../../test-support/topology/topology-world.ts";
import { DUE_RETRY } from "../due/due.ts";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  issuedRoleInviteAnswer,
  reportedInAnswer,
  sentAnswer,
} from "../http-operations/http-operations.ts";
import { LISTENER_WINDOW } from "../last-heard/last-heard.ts";
import { positionId } from "../position-id/position-id.ts";
import type { Storage, StorageTransaction } from "../storage/storage.ts";
import { instant } from "../time/time.ts";
import { TELL_AFTER, UNREAD_GAP } from "../unattended/unattended.ts";
import { earliestUnasked, markUnasked, TELL_GATHER } from "./ask-lapse.ts";

// Given a lead, a worker whose session reported in and a second worker
// position no session holds yet, when mail is sent or a listener asks, then
// the recipient's unread mail is marked to be judged (`unasked`) at the first
// instant its asks could lapse, and wake is asked for that time; when the
// alarm finds the mark due, it records `PositionAskLapsed`, moves the mark on
// or takes it away (#14, step 2, change 3).

type Session = { readonly position: string; readonly token: string; readonly mailboxToken: string };

const ADA = { person: "ada-credential" } as const;
const TEAMS = { payments: { lead: { role: "lead" }, worker: { role: "worker" }, spare: { role: "worker" } } };

/** The world's own time, at which its calls are served unless a test says otherwise. */
const NOW = 10_000;
/** The first instant mail sent at {@link NOW} to a session that never asked has been unattended for {@link TELL_AFTER}. */
const MAIL_DUE = NOW + UNREAD_GAP + 1 + TELL_AFTER;
/** A listener's first ask, a minute after the mail. */
const ASKED = NOW + 60_000;
/** The first instant mail is unattended for {@link TELL_AFTER} after a listener's last ask at {@link ASKED}. */
const ASK_DUE = ASKED + LISTENER_WINDOW + 1 + TELL_AFTER;

let world: HttpWorld;
let lead: Session;
let worker: Session;
let spare: string;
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
  lead = await reportIn(idOf("payments/lead"), NOW);
  worker = await reportIn(idOf("payments/worker"), NOW);
  spare = idOf("payments/spare");
});
afterEach(() => world.dispose());

async function reportIn(position: string, now: number, prefix = "first"): Promise<Session> {
  const issued = issuedEnrolmentCodeAnswer.parse(
    resultOf(
      await world.post(
        "issue_enrolment_code",
        { commandId: `issue-${prefix}-${position}`, topology: "build", position },
        { ...ADA, now },
      ),
    ),
  );
  const reported = reportedInAnswer.parse(
    resultOf(await world.post("report_in", { commandId: `report-${prefix}-${position}`, code: issued.code }, { now })),
  );
  return { position, token: reported.token, mailboxToken: reported.mailboxToken.text };
}

/** Sends from the lead to a position, or with `generation` to that session of it alone. */
async function send(
  id: string,
  to: string,
  { now = NOW, generation }: { readonly now?: number; readonly generation?: number } = {},
): Promise<string> {
  const recipient =
    generation === undefined ? { kind: "position", position: to } : { kind: "session", position: to, generation };
  const sent = sentAnswer.parse(
    resultOf(
      await world.post(
        "send",
        { commandId: id, topology: "build", to: recipient, kind: "direct", body: id },
        { authorization: `Bearer ${lead.token}`, now },
      ),
    ),
  );
  const [delivery] = sent.deliveries;
  if (delivery === undefined) throw new Error("The send made no delivery");
  return delivery;
}

/** A listener's ask: a receive with the session's mailbox token, which hands over what waits. */
async function ask(session: Session, now: number): Promise<void> {
  resultOf(
    await world.post(
      "receive",
      { topology: "build", after: 0 },
      { authorization: `Bearer ${session.mailboxToken}`, now },
    ),
  );
}

async function unaskedRows(): Promise<readonly unknown[]> {
  return world.core((_core, host) =>
    host.storage.transaction((tx) =>
      tx.query("SELECT stream_id, due_at FROM due WHERE kind = 'unasked' ORDER BY stream_id", []),
    ),
  );
}

async function tellRows(): Promise<readonly unknown[]> {
  return world.core((_core, host) =>
    host.storage.transaction((tx) =>
      tx.query("SELECT stream_id, due_at FROM due WHERE kind = 'tell' ORDER BY stream_id", []),
    ),
  );
}

async function wakeRows(): Promise<readonly unknown[]> {
  return world.core((_core, host) =>
    host.storage.transaction((tx) =>
      tx.query("SELECT stream_id, due_at FROM due WHERE kind = 'wake' ORDER BY stream_id", []),
    ),
  );
}

/** Takes every `unasked` mark away, as a run that judged them would, so a test can show what marks a position afresh. */
async function clearUnasked(): Promise<void> {
  await world.core((_core, host) =>
    host.storage.transaction((tx) => tx.exec("DELETE FROM due WHERE kind = 'unasked'", [])),
  );
}

async function lapses(): Promise<readonly string[]> {
  return (await world.log()).filter((event) => event.type === "PositionAskLapsed").map((event) => event.stream.id);
}

function unexpected(mark: { readonly error: unknown }): never {
  throw new Error("A mark was passed over", { cause: mark.error });
}

/** The alarm's call: fires the fake wake at `at` and runs `runDue` at that time, as the host does. */
async function alarm(at: number): Promise<void> {
  world.host.wake.fire(made(instant(at)));
  await runAt(at);
}

/** `runDue` at `at`, with the storage `wrap` makes of the host's; for a call before the time wake was asked for, which the fake wake refuses to fire. */
async function runAt(
  at: number,
  wrap: (loaded: Core, given: Storage) => Storage = (_core, given) => given,
): Promise<void> {
  await world.core(
    (core, host, context) =>
      core.runDue({ ...host, storage: wrap(core, host.storage) }, { context, passedOver: unexpected }),
    at,
  );
}

/** A storage that runs `step` in a transaction of its own before the one at `index`, counted from 0. */
function actingBefore(storage: Storage, index: number, step: (tx: StorageTransaction) => Promise<unknown>): Storage {
  let count = 0;
  return {
    transaction: async (work) => {
      const at = count;
      count += 1;
      if (at === index) await storage.transaction(step);
      return storage.transaction(work);
    },
  };
}

/** A storage whose transactions from the one at `index`, counted from 0, throw before they run, as a call cut off there would end. */
function cutFrom(storage: Storage, index: number): Storage {
  let count = 0;
  return {
    transaction: async (work) => {
      const at = count;
      count += 1;
      if (at >= index) throw new Error("cut off");
      return storage.transaction(work);
    },
  };
}

/** The payload of each `SessionBound` at `position`, in the log's order. */
async function bindings(position: string): Promise<readonly unknown[]> {
  return (await world.log())
    .filter((event) => event.type === "SessionBound" && event.stream.id === position)
    .map((event) => event.payload);
}

async function enrolmentCode(position: string, now: number): Promise<string> {
  return issuedEnrolmentCodeAnswer.parse(
    resultOf(
      await world.post(
        "issue_enrolment_code",
        { commandId: "issue-cut", topology: "build", position },
        { ...ADA, now },
      ),
    ),
  ).code;
}

/** A role invite for the team's workers, which binds the first worker position no session holds: `spare`. */
async function roleInvite(now: number): Promise<string> {
  return issuedRoleInviteAnswer.parse(
    resultOf(
      await world.post(
        "issue_role_invite",
        { commandId: "invite-cut", topology: "build", team: "payments", role: "worker" },
        { ...ADA, now },
      ),
    ),
  ).code;
}

async function heardRows(position: string): Promise<readonly unknown[]> {
  return world.core((_core, host) =>
    host.storage.transaction((tx) => tx.query("SELECT position_id FROM last_heard WHERE position_id = ?", [position])),
  );
}

/**
 * A report-in over HTTP whose transactions after the binding's are cut off:
 * the credential's read is the first, the binding the second.
 */
async function reportInCutAfterBinding(code: string, now: number): Promise<unknown> {
  return world.core(
    (core, host, context) =>
      core.serveHttp({
        request: new Request("https://politburo.test/v1/report_in", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ commandId: "report-cut", code }),
        }),
        // The first transaction reads whether the workspace is closed (#455), the second binds.
        host: { ...host, storage: cutFrom(host.storage, 3) },
        context,
      }),
    now,
  );
}

describe("marking a position's unread mail to be judged", () => {
  it("marks a session that never asked at the first instant its asks could lapse, and asks wake for it", async () => {
    const asked = world.host.wake.asked.length;

    await send("mail", worker.position);

    expect(await unaskedRows()).toEqual([{ stream_id: worker.position, due_at: MAIL_DUE }]);
    expect(world.host.wake.asked.slice(asked)).toEqual([MAIL_DUE]);
  });

  it("marks the position of a session sent mail for it alone, and asks wake for it (#360)", async () => {
    const asked = world.host.wake.asked.length;

    await send("mail", worker.position, { generation: 1 });

    expect(await unaskedRows()).toEqual([{ stream_id: worker.position, due_at: MAIL_DUE }]);
    expect(world.host.wake.asked.slice(asked)).toEqual([MAIL_DUE]);
  });

  it("keeps the mark a first send made when more mail comes, and asks wake for it again", async () => {
    await send("first", worker.position);
    const asked = world.host.wake.asked.length;

    await send("second", worker.position, { now: NOW + 60_000 });

    expect(await unaskedRows()).toEqual([{ stream_id: worker.position, due_at: MAIL_DUE }]);
    expect(world.host.wake.asked.slice(asked)).toEqual([MAIL_DUE]);
  });

  it("marks nothing for a position no session holds, and asks wake for nothing", async () => {
    const asked = world.host.wake.asked.length;

    await send("mail", spare);

    expect(await unaskedRows()).toEqual([]);
    expect(world.host.wake.asked.slice(asked)).toEqual([]);
  });

  it("waits from the binding for a session bound after its mail had passed the gap", async () => {
    await send("before", spare);
    const boundAt = NOW + UNREAD_GAP + 1 + 1_000;
    await reportIn(spare, boundAt);

    await send("after", spare, { now: boundAt });

    expect(await unaskedRows()).toEqual([{ stream_id: spare, due_at: boundAt + TELL_AFTER }]);
    await runAt(boundAt + TELL_AFTER - 1);
    expect(await lapses()).toEqual([]);
    await alarm(boundAt + TELL_AFTER);
    expect(await lapses()).toEqual([spare]);
  });

  it("marks a listener's ask that finds mail waiting and no mark, from its own ask, and asks wake for it", async () => {
    await send("mail", spare);
    const session = await reportIn(spare, NOW);
    await clearUnasked();
    const asked = world.host.wake.asked.length;

    await ask(session, ASKED);

    expect(await unaskedRows()).toEqual([{ stream_id: spare, due_at: ASK_DUE }]);
    expect(world.host.wake.asked.slice(asked)).toEqual([ASK_DUE]);
  });

  it("marks nothing for an ask of a generation a binding has since replaced, and marks the current one's", async () => {
    // A replaced listener's token is refused before its contact is recorded, so
    // only a binding that lands between the token's check and the contact's
    // transaction reaches the mark with an earlier generation.
    await send("mail", spare);
    await reportIn(spare, NOW);
    await reportIn(spare, NOW, "again");
    await clearUnasked();
    const at = made(instant(ASKED));

    const marked = await world.core((_core, host) =>
      host.storage.transaction(async (tx) => ({
        replaced: await markUnasked(tx, { position: made(positionId(spare)), generation: 1, now: at }),
        current: await markUnasked(tx, { position: made(positionId(spare)), generation: 2, now: at }),
      })),
    );

    expect(marked).toEqual({ replaced: undefined, current: MAIL_DUE });
  });

  it("asks wake again for the mark a listener's ask finds, so a first ask of wake that was lost is made again", async () => {
    await send("mail", worker.position);
    const asked = world.host.wake.asked.length;

    await ask(worker, ASKED);

    expect(world.host.wake.asked.slice(asked)).toEqual([MAIL_DUE]);
  });

  it("marks the mail a new binding holds at its report-in, from the binding, and asks wake for it", async () => {
    await send("mail", spare);
    const boundAt = NOW + UNREAD_GAP + 1 + 1_000;
    const asked = world.host.wake.asked.length;

    await reportIn(spare, boundAt);

    expect(await unaskedRows()).toEqual([{ stream_id: spare, due_at: boundAt + TELL_AFTER }]);
    expect(world.host.wake.asked.slice(asked)).toEqual([boundAt + TELL_AFTER]);
  });

  // Report-in binds in one transaction and records the session's contact,
  // which also marked its mail until the gap recorded on #14 was closed, in a
  // later one. A call cut off between them leaves the binding committed and
  // no contact recorded; the mark is there all the same.
  it.each([
    ["a code", "code"],
    ["a role invite", "invite"],
  ] as const)(
    "marks the mail %s's binding holds in the binding's own transaction, so a call cut off after it still leaves the mark",
    async (_name, by) => {
      await send("mail", spare);
      const boundAt = NOW + UNREAD_GAP + 1 + 1_000;
      const code = by === "code" ? await enrolmentCode(spare, boundAt) : await roleInvite(boundAt);

      await expect(reportInCutAfterBinding(code, boundAt)).rejects.toThrow("cut off");

      expect(await bindings(spare)).toHaveLength(1);
      expect(await heardRows(spare)).toEqual([]);
      expect(await unaskedRows()).toEqual([{ stream_id: spare, due_at: boundAt + TELL_AFTER }]);
      // Nothing asked wake for it, as for a send cut off after its commit: the client's retry, under the
      // command id it kept, replays the binding, and its contact finds the mark and asks for it.
      const asked = world.host.wake.asked.length;
      resultOf(await world.post("report_in", { commandId: "report-cut", code }, { now: boundAt + 1_000 }));
      expect(world.host.wake.asked.slice(asked)).toEqual([boundAt + TELL_AFTER]);
      expect(await bindings(spare)).toHaveLength(1);
    },
  );

  it("marks nothing at a report-in whose binding holds no mail", async () => {
    const asked = world.host.wake.asked.length;

    await reportIn(spare, NOW);

    expect(await unaskedRows()).toEqual([]);
    expect(world.host.wake.asked.slice(asked)).toEqual([]);
  });

  it("asks wake for a send's mark before it notifies, so a notify that throws leaves no mark without the alarm", async () => {
    world.host.notify.failNext();
    const asked = world.host.wake.asked.length;

    await expect(send("fails", worker.position)).rejects.toThrow("told to fail");

    expect(await unaskedRows()).toEqual([{ stream_id: worker.position, due_at: MAIL_DUE }]);
    expect(world.host.wake.asked.slice(asked)).toEqual([MAIL_DUE]);
  });

  it("marks nothing for a listener's ask with nothing waiting", async () => {
    const asked = world.host.wake.asked.length;

    await ask(worker, ASKED);

    expect(await unaskedRows()).toEqual([]);
    expect(world.host.wake.asked.slice(asked)).toEqual([]);
  });

  it("moves a mark an earlier session's asks moved on back to a new binding's wait at its report-in, and records the lapse then", async () => {
    await send("mail", worker.position);
    const askedLate = MAIL_DUE - 60_000;
    await ask(worker, askedLate);
    await alarm(MAIL_DUE);
    const movedOn = askedLate + LISTENER_WINDOW + 1 + TELL_AFTER;
    expect(await unaskedRows()).toEqual([{ stream_id: worker.position, due_at: movedOn }]);
    const boundAt = MAIL_DUE + 60_000;
    const asked = world.host.wake.asked.length;

    await reportIn(worker.position, boundAt, "again");

    // The new session never asked, so its wait runs from its binding, not from the earlier session's ask.
    expect(boundAt + TELL_AFTER).toBeLessThan(movedOn);
    expect(await unaskedRows()).toEqual([{ stream_id: worker.position, due_at: boundAt + TELL_AFTER }]);
    expect(world.host.wake.asked.slice(asked)).toEqual([boundAt + TELL_AFTER]);
    await alarm(boundAt + TELL_AFTER);
    expect(await lapses()).toEqual([worker.position]);
  });

  // The contact a report-in records after its binding judges the mark afresh too, so only a call cut off before it
  // shows that the binding's own transaction does: an earlier session's later mark would otherwise stand.
  it("moves a mark an earlier session's asks moved on back to a new binding's wait, at a report-in cut off after its binding", async () => {
    await send("mail", worker.position);
    const askedLate = MAIL_DUE - 60_000;
    await ask(worker, askedLate);
    await alarm(MAIL_DUE);
    const movedOn = askedLate + LISTENER_WINDOW + 1 + TELL_AFTER;
    expect(await unaskedRows()).toEqual([{ stream_id: worker.position, due_at: movedOn }]);
    const boundAt = MAIL_DUE + 60_000;
    const code = await enrolmentCode(worker.position, boundAt);

    await expect(reportInCutAfterBinding(code, boundAt)).rejects.toThrow("cut off");

    expect(await bindings(worker.position)).toHaveLength(2);
    expect(boundAt + TELL_AFTER).toBeLessThan(movedOn);
    expect(await unaskedRows()).toEqual([{ stream_id: worker.position, due_at: boundAt + TELL_AFTER }]);
  });

  it("keeps a mark due before a new binding's wait would end at its report-in", async () => {
    await send("mail", worker.position);
    // Bound after the mail passed the gap, so the moment worked out afresh is later than the mark kept.
    const boundAt = NOW + UNREAD_GAP + 60_000;
    expect(boundAt + TELL_AFTER).toBeGreaterThan(MAIL_DUE);
    const asked = world.host.wake.asked.length;

    await reportIn(worker.position, boundAt, "again");

    expect(await unaskedRows()).toEqual([{ stream_id: worker.position, due_at: MAIL_DUE }]);
    expect(world.host.wake.asked.slice(asked)).toEqual([MAIL_DUE]);
  });

  it("asks wake for a mark it finds at a report-in whose binding holds nothing unread", async () => {
    const delivery = await send("mail", worker.position);
    await ask(worker, ASKED);
    // Done, not only receipt acked: a receipt the earlier session acked still counts as unread for the new one.
    resultOf(
      await world.post(
        "ack_receipt",
        { commandId: "ack", topology: "build", delivery },
        { authorization: `Bearer ${worker.token}`, now: ASKED },
      ),
    );
    resultOf(
      await world.post(
        "ack_processing",
        { commandId: "done", topology: "build", delivery, outcome: "finished" },
        { authorization: `Bearer ${worker.token}`, now: ASKED },
      ),
    );
    const asked = world.host.wake.asked.length;

    await reportIn(worker.position, ASKED + 60_000, "again");

    // The mark stays for the alarm to take away, and wake is asked for it again, in case the first ask was lost.
    expect(await unaskedRows()).toEqual([{ stream_id: worker.position, due_at: MAIL_DUE }]);
    expect(world.host.wake.asked.slice(asked)).toEqual([MAIL_DUE]);
  });

  it("gives a send the earliest of its recipients' marks, whatever their order", async () => {
    const early = made(instant(MAIL_DUE));
    const late = made(instant(MAIL_DUE + 60_000));
    const workerId = made(positionId(worker.position));
    const leadId = made(positionId(lead.position));

    const found = await world.core((_core, host) =>
      host.storage.transaction(async (tx) => {
        await tx.exec("INSERT INTO due (kind, stream_id, due_at) VALUES ('unasked', ?, ?), ('unasked', ?, ?)", [
          worker.position,
          early,
          lead.position,
          late,
        ]);
        return {
          earlyFirst: await earliestUnasked(tx, [workerId, leadId]),
          lateFirst: await earliestUnasked(tx, [leadId, workerId]),
        };
      }),
    );

    expect(found).toEqual({ earlyFirst: MAIL_DUE, lateFirst: MAIL_DUE });
  });

  it("leaves a mark a listener's ask finds, which the alarm then moves on to where the ask put the lapse", async () => {
    await send("mail", worker.position);
    await ask(worker, ASKED);
    expect(await unaskedRows()).toEqual([{ stream_id: worker.position, due_at: MAIL_DUE }]);
    const asked = world.host.wake.asked.length;

    await alarm(MAIL_DUE);

    expect(await lapses()).toEqual([]);
    expect(await unaskedRows()).toEqual([{ stream_id: worker.position, due_at: ASK_DUE }]);
    // The run's own retry first, then the mark's new time, which the run asks for again as the earliest left.
    expect(world.host.wake.asked.slice(asked)).toEqual([MAIL_DUE + DUE_RETRY, ASK_DUE, ASK_DUE]);
  });
});

describe("the alarm at a position's mark", () => {
  it("records that the asks lapsed once the mail has been unattended for the wait, takes the mark away and asks nothing more", async () => {
    await send("mail", worker.position);
    const asked = world.host.wake.asked.length;

    await alarm(MAIL_DUE);

    expect(await lapses()).toEqual([worker.position]);
    expect(await unaskedRows()).toEqual([]);
    expect(await tellRows()).toEqual([{ stream_id: worker.position, due_at: MAIL_DUE + TELL_GATHER }]);
    expect(await wakeRows()).toEqual([{ stream_id: worker.position, due_at: MAIL_DUE }]);
    // The run's own retry, asked before it works, nothing for the mark taken
    // away, and the lapse's wake, due at once with no session present, the
    // earliest mark left once it is done.
    expect(world.host.wake.asked.slice(asked)).toEqual([MAIL_DUE + DUE_RETRY, MAIL_DUE]);
  });

  it("records nothing a millisecond before the mark's time, and asks again for that time", async () => {
    await send("mail", worker.position);
    const asked = world.host.wake.asked.length;

    await runAt(MAIL_DUE - 1);

    expect(await lapses()).toEqual([]);
    expect(await unaskedRows()).toEqual([{ stream_id: worker.position, due_at: MAIL_DUE }]);
    expect(world.host.wake.asked.slice(asked)).toEqual([MAIL_DUE]);
  });

  it("takes the mark away and records nothing once the mail was read", async () => {
    const delivery = await send("mail", worker.position);
    await ask(worker, ASKED);
    resultOf(
      await world.post(
        "ack_receipt",
        { commandId: "ack", topology: "build", delivery },
        { authorization: `Bearer ${worker.token}`, now: ASKED },
      ),
    );

    await alarm(MAIL_DUE);

    expect(await lapses()).toEqual([]);
    expect(await unaskedRows()).toEqual([]);
  });

  it("records the lapse once when it is delivered twice", async () => {
    await send("mail", worker.position);
    await alarm(MAIL_DUE);
    const log = await world.log();

    world.host.wake.fireAgain(made(instant(MAIL_DUE)));
    await world.core((core, host, context) => core.runDue(host, { context, passedOver: unexpected }), MAIL_DUE);

    expect(await world.log()).toEqual(log);
  });

  it("rings for a told position no more until its listener asks again", async () => {
    await send("first", worker.position);
    await alarm(MAIL_DUE);

    await send("second", worker.position, { now: MAIL_DUE + 1 });
    expect(await unaskedRows()).toEqual([]);

    const askedAgain = MAIL_DUE + 60_000;
    await ask(worker, askedAgain);
    expect(await unaskedRows()).toEqual([
      { stream_id: worker.position, due_at: askedAgain + LISTENER_WINDOW + 1 + TELL_AFTER },
    ]);
  });

  it("records the lapse from its reading when the listener asks between the reading and the command", async () => {
    await send("mail", worker.position);
    // The run's transactions: the marks due, its reading, then the lapse's command.
    const askBetween = (_core: Core, storage: Storage): Storage =>
      actingBefore(storage, 2, (tx) =>
        tx.exec("UPDATE last_heard SET asked_at = ? WHERE position_id = ?", [MAIL_DUE, worker.position]),
      );

    world.host.wake.fire(made(instant(MAIL_DUE)));
    await runAt(MAIL_DUE, askBetween);

    expect(await lapses()).toEqual([worker.position]);
    // The ask between found the mark and wrote none, so the run writes it again
    // from that ask in the transaction that takes the judged one away.
    const due = MAIL_DUE + LISTENER_WINDOW + 1 + TELL_AFTER;
    expect(await unaskedRows()).toEqual([{ stream_id: worker.position, due_at: due }]);
    // Asked for by the run, then the earliest mark, the lapse's wake, due at once.
    expect(world.host.wake.asked.slice(-2)).toEqual([due, MAIL_DUE]);
  });

  it("takes the mark away when the lapse is refused as told, recorded between its reading and its command", async () => {
    await send("mail", worker.position);
    const lapseBetween = (core: Core, storage: Storage): Storage =>
      actingBefore(storage, 2, async (tx) => {
        const stream = { kind: "position", id: worker.position } as const;
        const appended = await core.appendEvents(tx, {
          stream,
          expectedVersion: (await core.readStream(tx, stream)).length,
          recordedAt: made(instant(MAIL_DUE)),
          events: [
            {
              type: "PositionAskLapsed",
              v: 1,
              stream,
              assertedBy: { kind: "control_plane" },
              occurredAt: made(instant(MAIL_DUE)),
              commandId: command("lapse-between"),
              payload: {
                generation: 1,
                present: false,
                unread: 1,
                unreadSince: NOW,
                unattendedSince: MAIL_DUE - TELL_AFTER,
                gap: UNREAD_GAP,
                tellAfter: TELL_AFTER,
              },
            },
          ],
        });
        if (!appended.ok) throw new Error(`The lapse did not append: ${appended.error.code}`);
      });

    world.host.wake.fire(made(instant(MAIL_DUE)));
    await runAt(MAIL_DUE, lapseBetween);

    // Only the lapse appended between: the run's own was refused.
    expect(await lapses()).toEqual([worker.position]);
    expect(await unaskedRows()).toEqual([]);
  });

  it("moves the mark a retry on when a session is bound between its reading and its command, and the next run waits from that binding", async () => {
    await send("mail", worker.position);
    const bindBetween = (core: Core, storage: Storage): Storage =>
      actingBefore(storage, 2, async (tx) => {
        const stream = { kind: "position", id: worker.position } as const;
        const appended = await core.appendEvents(tx, {
          stream,
          expectedVersion: (await core.readStream(tx, stream)).length,
          recordedAt: made(instant(MAIL_DUE)),
          events: [
            {
              type: "SessionBound",
              v: 3,
              stream,
              assertedBy: { kind: "control_plane" },
              occurredAt: made(instant(MAIL_DUE)),
              commandId: command("report-again"),
              payload: { generation: 2, boundBy: { kind: "enrolment_code", id: "code-again" }, charterVersion: 1 },
            },
          ],
        });
        if (!appended.ok) throw new Error(`The binding did not append: ${appended.error.code}`);
      });

    world.host.wake.fire(made(instant(MAIL_DUE)));
    await runAt(MAIL_DUE, bindBetween);

    expect(await lapses()).toEqual([]);
    expect(await unaskedRows()).toEqual([{ stream_id: worker.position, due_at: MAIL_DUE + DUE_RETRY }]);

    await alarm(MAIL_DUE + DUE_RETRY);
    expect(await lapses()).toEqual([]);
    expect(await unaskedRows()).toEqual([{ stream_id: worker.position, due_at: MAIL_DUE + TELL_AFTER }]);
  });
});
