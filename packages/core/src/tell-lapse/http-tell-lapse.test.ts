import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import { made } from "../../test-support/topology/topology-world.ts";
import { markTell, TELL_GATHER } from "../ask-lapse/ask-lapse.ts";
import { DUE_RETRY, markDue } from "../due/due.ts";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  listedPositionsAnswer,
  reportedInAnswer,
  sentAnswer,
} from "../http-operations/http-operations.ts";
import { ASK_GRANULARITY, CONTACT_GRANULARITY, LISTENER_WINDOW, PRESENCE_WINDOW } from "../last-heard/last-heard.ts";
import { positionId } from "../position-id/position-id.ts";
import { providerCode, WAKE_ANSWER_WAIT, wakeMethod } from "../providers/providers.ts";
import type { PassedOver } from "../run-due/run-due.ts";
import { sessionLink } from "../session-link/session-link.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import type { LapseTelling, ToldPosition } from "../tell-people/tell-people.ts";
import { instant } from "../time/time.ts";
import { parsePositionKey, parseTeamPath, roleName, topologyName } from "../topology-document/topology-names.ts";
import { TELL_AFTER, UNREAD_GAP } from "../unattended/unattended.ts";
import { linkShown, TELL_LINE_NAMED, TELL_LINK_SHOWN, tellingText, tellLapsed } from "./tell-lapse.ts";

// Given a topology whose sessions were sent mail they never asked for, when
// the alarm records each position's lapse and then runs its `tell` mark, then
// the host is told once for every lapse of the topology recorded over the
// gathering, of each position as it stands at the telling's moment, and the
// marks go (#14, step 2, change 4).

type Session = { readonly position: string; readonly token: string; readonly mailboxToken: string };

const ADA = { person: "ada-credential" } as const;
const TEAMS = { payments: { lead: { role: "lead" }, worker: { role: "worker", count: 10 } } };

/** The world's own time, at which its calls are served unless a test says otherwise. */
const NOW = 10_000;
/** The first instant mail sent at {@link NOW} to a session that never asked has been unattended for {@link TELL_AFTER}. */
const MAIL_DUE = NOW + UNREAD_GAP + 1 + TELL_AFTER;
/** When the telling of a lapse recorded at {@link MAIL_DUE} falls due. */
const TELL_DUE = MAIL_DUE + TELL_GATHER;

let world: HttpWorld;
let build: (key: string) => string;
let lead: Session;
let first: Session;
let second: Session;
let third: Session;
let opsLead: Session;
let ops: Session;
beforeEach(async () => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
  build = await apply("build");
  const other = await apply("ops");
  lead = await reportIn(build("payments/lead"), "build");
  first = await reportIn(build("payments/worker-1"), "build");
  second = await reportIn(build("payments/worker-2"), "build");
  third = await reportIn(build("payments/worker-3"), "build");
  opsLead = await reportIn(other("payments/lead"), "ops");
  ops = await reportIn(other("payments/worker-1"), "ops");
});
afterEach(() => world.dispose());

async function apply(topology: string): Promise<(key: string) => string> {
  const applied = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: `apply-${topology}`, topology, baseVersion: 0, document: { topology, teams: TEAMS } },
        ADA,
      ),
    ),
  );
  return (key) => {
    const found = applied.positions.find((each) => each.key === key);
    if (found === undefined) throw new Error(`The apply made no position ${key}`);
    return found.id;
  };
}

async function reportIn(position: string, topology: string, prefix = "first", now = NOW): Promise<Session> {
  const issued = issuedEnrolmentCodeAnswer.parse(
    resultOf(
      await world.post(
        "issue_enrolment_code",
        { commandId: `issue-${prefix}-${position}`, topology, position },
        { ...ADA, now },
      ),
    ),
  );
  const reported = reportedInAnswer.parse(
    resultOf(await world.post("report_in", { commandId: `report-${prefix}-${position}`, code: issued.code }, { now })),
  );
  return { position, token: reported.token, mailboxToken: reported.mailboxToken.text };
}

/** Mail from the lead of `topology` to `to`, at `now`. */
async function send(to: Session, at = NOW, topology = "build", from = lead): Promise<string> {
  const sent = sentAnswer.parse(
    resultOf(
      await world.post(
        "send",
        {
          commandId: `send-${to.position}-${at}`,
          topology,
          to: { kind: "position", position: to.position },
          kind: "direct",
          body: "mail",
        },
        { authorization: `Bearer ${from.token}`, now: at },
      ),
    ),
  );
  const [delivery] = sent.deliveries;
  if (delivery === undefined) throw new Error("The send made no delivery");
  return delivery;
}

/** Applies `build` again with `count` workers, at {@link NOW} and a second, ending the `terminate` keys at once. */
async function reapply(commandId: string, count: number, terminate?: readonly string[]): Promise<void> {
  resultOf(
    await world.post(
      "apply_topology",
      {
        commandId,
        topology: "build",
        baseVersion: 1,
        document: { topology: "build", teams: { payments: { ...TEAMS.payments, worker: { role: "worker", count } } } },
        ...(terminate === undefined ? {} : { terminate }),
      },
      { ...ADA, now: NOW + 1_000 },
    ),
  );
}

async function drained(): Promise<readonly string[]> {
  return (await world.log()).filter((event) => event.type === "PositionDrainApplied").map((event) => event.stream.id);
}

async function tellRows(): Promise<readonly unknown[]> {
  return world.core((_core, host) =>
    host.storage.transaction((tx) =>
      tx.query("SELECT stream_id, due_at FROM due WHERE kind = 'tell' ORDER BY due_at, stream_id", []),
    ),
  );
}

async function lapses(): Promise<readonly string[]> {
  return (await world.log()).filter((event) => event.type === "PositionAskLapsed").map((event) => event.stream.id);
}

/** Appends an event no server knows at the end of `position`'s stream, which then fails to load. */
async function unreadable(position: string): Promise<void> {
  await world.core((_core, host) =>
    host.storage.transaction((tx) =>
      tx.exec(
        `INSERT INTO events (sequence, stream_kind, stream_id, stream_version, type, v, asserted_by, occurred_at,
           recorded_at, command_id, payload)
         SELECT (SELECT MAX(sequence) + 1 FROM events), 'position', ?, MAX(stream_version) + 1, 'NotAnEvent', 1,
           '{"kind":"control_plane"}', 0, 0, 'unknown', '{}'
         FROM events WHERE stream_kind = 'position' AND stream_id = ?`,
        [position, position],
      ),
    ),
  );
}

/** The tellings taken, each a lapse, the only kind these tests make, narrowed so their positions read. */
function lapseTellings(): readonly LapseTelling[] {
  return world.host.tellPeople.told.map((telling) => {
    if (telling.kind !== "lapse") throw new Error(`A telling of kind ${telling.kind} was made`);
    return telling;
  });
}

function unexpected(mark: { readonly error: unknown }): never {
  throw new Error("A mark was passed over", { cause: mark.error });
}

/** The alarm's call: fires the fake wake at `at` and runs `runDue` at that time, as the host does. */
async function alarm(at: number): Promise<void> {
  world.host.wake.fire(made(instant(at)));
  await world.core((core, host, context) => core.runDue(host, { context, passedOver: unexpected }), at);
}

/**
 * The alarm's call at `at` again, which runs the wake marks of the lapses the
 * call before it recorded, due at once; the fake host offers no wake, so each
 * is taken away and nothing is recorded. A test that makes a stream unreadable
 * runs them first, so only the telling meets it.
 */
async function wakesRun(at: number): Promise<void> {
  await alarm(at);
  const left = await world.core((_core, host) =>
    host.storage.transaction((tx) => tx.query("SELECT stream_id FROM due WHERE kind = 'wake'", [])),
  );
  expect(left).toEqual([]);
}

/** The alarm's call as {@link alarm} makes it, giving what the run passed over instead of failing on it. */
async function alarmPassing(at: number): Promise<readonly PassedOver[]> {
  const passed: PassedOver[] = [];
  world.host.wake.fire(made(instant(at)));
  await world.core(
    (core, host, context) => core.runDue(host, { context, passedOver: (mark) => passed.push(mark) }),
    at,
  );
  return passed;
}

/** Reads `delivery` and acks its receipt as `session`, at `at`, without asking for mail. */
async function readMail(session: Session, delivery: string, at: number): Promise<void> {
  const as = { authorization: `Bearer ${session.token}`, now: at };
  resultOf(await world.post("fetch", { topology: "build", delivery }, as));
  resultOf(await world.post("ack_receipt", { commandId: `ack-${delivery}`, topology: "build", delivery }, as));
}

async function unaskedRows(): Promise<readonly unknown[]> {
  return world.core((_core, host) =>
    host.storage.transaction((tx) =>
      tx.query("SELECT stream_id, due_at FROM due WHERE kind = 'unasked' ORDER BY due_at, stream_id", []),
    ),
  );
}

/** Who each telling the host took was about, by key, in the order told. */
function told(): readonly (readonly string[])[] {
  return lapseTellings().map((telling) => telling.positions.map((each) => each.key));
}

describe("telling a person of a lapse", () => {
  it("records the lapse with a mark due once the gathering has passed", async () => {
    await send(first);

    await alarm(MAIL_DUE);

    expect(await lapses()).toEqual([first.position]);
    expect(await tellRows()).toEqual([{ stream_id: first.position, due_at: TELL_DUE }]);
    expect(told()).toEqual([]);
  });

  it("tells nothing a millisecond before the mark's time", async () => {
    await send(first);
    await alarm(MAIL_DUE);

    await alarm(TELL_DUE - 1);

    expect(told()).toEqual([]);
    expect(await tellRows()).toEqual([{ stream_id: first.position, due_at: TELL_DUE }]);
  });

  it("gathers every lapse of the topology marked by the first mark's time into one telling, and takes their marks away", async () => {
    // The second and third sessions' mail comes a minute and five minutes
    // later, so their lapses are recorded after the first's, within the
    // gathering, and their own marks are not yet due when the first's is.
    await send(first);
    await send(second, NOW + 60_000);
    await send(third, NOW + 300_000);
    await alarm(MAIL_DUE);
    await alarm(MAIL_DUE + 60_000);
    await alarm(MAIL_DUE + 300_000);

    await alarm(TELL_DUE);

    expect(told()).toEqual([["payments/worker-1", "payments/worker-2", "payments/worker-3"]]);
    expect(lapseTellings()[0]?.topology).toBe("build");
    expect(await tellRows()).toEqual([]);
  });

  it("gives one telling for nine positions whose last asks are spread over more than the ask kept's granularity", async () => {
    // Nine sessions of one machine: each was sent mail and asked once, its
    // ask 40 seconds after the one before, so the asks span 320 seconds, more
    // than the five minutes an ask kept moves by and less than the gathering,
    // and each lapse is recorded at the alarm's own run of its mark, over as
    // long. A gathering of the granularity alone tells the ninth apart.
    const sessions = [first, second, third];
    for (let n = 4; n <= 9; n += 1) sessions.push(await reportIn(build(`payments/worker-${n}`), "build"));
    const askedAt = sessions.map((_each, index) => NOW + 60_000 + index * 40_000);
    for (const each of sessions) await send(each);
    for (const [index, each] of sessions.entries()) {
      resultOf(
        await world.post(
          "receive",
          { topology: "build", after: 0 },
          { authorization: `Bearer ${each.mailboxToken}`, now: askedAt[index] ?? 0 },
        ),
      );
    }
    const lapsedAt = askedAt.map((at) => at + LISTENER_WINDOW + 1 + TELL_AFTER);
    for (const at of lapsedAt) await alarm(at);
    expect(await lapses()).toHaveLength(9);
    const spread = (lapsedAt.at(-1) ?? 0) - (lapsedAt[0] ?? 0);
    expect(spread).toBeGreaterThan(ASK_GRANULARITY);
    expect(spread).toBeLessThan(TELL_GATHER);

    await alarm((lapsedAt[0] ?? 0) + TELL_GATHER);

    expect(told()).toEqual([sessions.map((_each, index) => `payments/worker-${index + 1}`)]);
    expect(await tellRows()).toEqual([]);
  });

  it("lists the positions of a team by their number, the tenth after the second", async () => {
    const tenth = await reportIn(build("payments/worker-10"), "build");
    await send(tenth);
    await send(second);
    await alarm(MAIL_DUE);

    await alarm(TELL_DUE);

    expect(told()).toEqual([["payments/worker-2", "payments/worker-10"]]);
  });

  it("tells of a draining position, whose session still holds its mail", async () => {
    const tenth = await reportIn(build("payments/worker-10"), "build");
    await send(tenth);
    await reapply("drain", 9);
    await alarm(MAIL_DUE);

    await alarm(TELL_DUE);

    expect(await drained()).toEqual([tenth.position]);
    expect(told()).toEqual([["payments/worker-10"]]);
  });

  it("tells nothing of a position whose session ended between its lapse and its telling, and takes its mark away", async () => {
    const tenth = await reportIn(build("payments/worker-10"), "build");
    await send(tenth);
    await alarm(MAIL_DUE);
    await reapply("terminate", 9, ["payments/worker-10"]);

    await alarm(TELL_DUE);

    expect(told()).toEqual([]);
    expect(await tellRows()).toEqual([]);
  });

  it("tells nothing more at a gathered mark's own time, which the telling took away", async () => {
    await send(first);
    await send(second, NOW + 60_000);
    await alarm(MAIL_DUE);
    await alarm(MAIL_DUE + 60_000);
    await alarm(TELL_DUE);

    await alarm(TELL_DUE + 60_000);

    expect(told()).toHaveLength(1);
  });

  it("leaves out a lapse recorded after the telling, which a telling of its own takes", async () => {
    await send(first);
    await send(second, NOW + TELL_GATHER + 60_000);
    await alarm(MAIL_DUE);
    await alarm(TELL_DUE);
    await alarm(MAIL_DUE + TELL_GATHER + 60_000);

    await alarm(TELL_DUE + TELL_GATHER + 60_000);

    expect(told()).toEqual([["payments/worker-1"], ["payments/worker-2"]]);
  });

  it("gathers no lapse of another topology, whose mark tells of it alone", async () => {
    await send(first);
    await send(ops, NOW, "ops", opsLead);
    await alarm(MAIL_DUE);

    await alarm(TELL_DUE);

    expect(lapseTellings().map((telling) => [telling.topology, telling.positions.map((p) => p.key)])).toEqual(
      expect.arrayContaining([
        ["build", ["payments/worker-1"]],
        ["ops", ["payments/worker-1"]],
      ]),
    );
    expect(told()).toHaveLength(2);
    expect(await tellRows()).toEqual([]);
  });

  it("leaves out a position whose listener asked since its lapse, and takes its mark away", async () => {
    await send(first);
    await send(second);
    await alarm(MAIL_DUE);
    resultOf(
      await world.post(
        "receive",
        { topology: "build", after: 0 },
        { authorization: `Bearer ${second.mailboxToken}`, now: MAIL_DUE + 60_000 },
      ),
    );

    await alarm(TELL_DUE);

    expect(told()).toEqual([["payments/worker-1"]]);
    expect(await tellRows()).toEqual([]);
  });

  it("tells of a lapse whose mail was all read during the gathering, since a lapse stands until an ask, and takes its mark away", async () => {
    // The reviewer's lost notice: the session reads its mail between the lapse and the telling, and asks for none.
    await send(first);
    const delivery = await send(second);
    await alarm(MAIL_DUE);
    await readMail(second, delivery, MAIL_DUE + 60_000);

    await alarm(TELL_DUE);

    expect(told()).toEqual([["payments/worker-1", "payments/worker-2"]]);
    const read = lapseTellings()[0]?.positions[1];
    expect(read?.unread).toBe(0);
    expect(read === undefined || Object.hasOwn(read, "unreadSince")).toBe(false);
    expect(lapseTellings()[0]?.text).toContain("payments/worker-2: no message waiting now;");
    expect(await tellRows()).toEqual([]);
  });

  it("tells once of one lapse across several reads and later mail, which marks nothing while the lapse stands", async () => {
    const before = await send(first);
    await alarm(MAIL_DUE);
    await readMail(first, before, MAIL_DUE + 60_000);
    await alarm(TELL_DUE);
    const laterAt = TELL_DUE + 60_000;
    const laterLapse = laterAt + UNREAD_GAP + 1 + TELL_AFTER;

    const later = await send(first, laterAt);
    await readMail(first, later, laterAt + 60_000);
    await send(first, laterAt + 120_000);

    // The later mail is marked nothing while the lapse stands, so an alarm past its lapse tells no more.
    expect(await unaskedRows()).toEqual([]);
    await alarm(laterLapse + TELL_GATHER);
    expect(await lapses()).toEqual([first.position]);
    expect(told()).toEqual([["payments/worker-1"]]);
    expect(await unaskedRows()).toEqual([]);
    expect(await tellRows()).toEqual([]);
  });

  const listedMail = async (at: number): Promise<unknown> => {
    const answer = listedPositionsAnswer.parse(
      resultOf(
        await world.post(
          "list_positions",
          { topology: "build", after: 0 },
          { ...ADA, now: at, headers: { "politburo-charter": "reads" } },
        ),
      ),
    );
    return answer.positions.find((entry) => entry.key === "payments/worker-1")?.mail;
  };

  it("drops a recorded lapse on takeover even while old mail waits", async () => {
    await send(first);
    await alarm(MAIL_DUE);
    expect(await listedMail(MAIL_DUE)).toMatchObject({ reason: "lapse" });
    await reportIn(first.position, "build", "again", MAIL_DUE + 60_000);
    expect(await listedMail(MAIL_DUE + 60_001)).toMatchObject({ unattended: true, reason: "unread_without_listener" });
  });

  it("calls unattended in the owner's list a position whose lapse stands after its mail is read, as the telling names it, until it asks", async () => {
    const delivery = await send(first);
    await alarm(MAIL_DUE);
    await readMail(first, delivery, MAIL_DUE + 60_000);
    resultOf(await world.post("heartbeat", {}, { authorization: `Bearer ${first.token}`, now: TELL_DUE - 1 }));
    expect(await listedMail(TELL_DUE)).toMatchObject({ unread: 0, unattended: true, reason: "lapse" });
    await alarm(TELL_DUE);
    expect(told()).toEqual([["payments/worker-1"]]);
    resultOf(
      await world.post(
        "receive",
        { topology: "build", after: 0 },
        { authorization: `Bearer ${first.mailboxToken}`, now: TELL_DUE + 60_000 },
      ),
    );
    const resumed = await listedMail(TELL_DUE + 120_000);
    expect(resumed).toMatchObject({ unread: 0, unattended: false });
    expect(resumed).not.toHaveProperty("reason");
  });

  it("tells of the rest when another gathered position's stream does not read, leaving its mark and passing it over", async () => {
    await send(first);
    await send(second, NOW + 60_000);
    await alarm(MAIL_DUE);
    await alarm(MAIL_DUE + 60_000);
    await wakesRun(MAIL_DUE + 60_000);
    await unreadable(second.position);

    const passed = await alarmPassing(TELL_DUE);

    expect(told()).toEqual([["payments/worker-1"]]);
    expect(passed.map(({ kind, position }) => ({ kind, position }))).toEqual([
      { kind: "tell", position: second.position },
    ]);
    expect(await tellRows()).toEqual([{ stream_id: second.position, due_at: MAIL_DUE + 60_000 + TELL_GATHER }]);
  });

  it("tells of the rest when another gathered position's kept contact does not parse, passing it over", async () => {
    await send(first);
    await send(second, NOW + 60_000);
    await alarm(MAIL_DUE);
    await alarm(MAIL_DUE + 60_000);
    await wakesRun(MAIL_DUE + 60_000);
    // A kept link that no longer checks: its row fails to parse, which is the position's fault, not storage's.
    await world.core((_core, host) =>
      host.storage.transaction((tx) =>
        tx.exec("UPDATE last_heard SET link = 'not a link' WHERE position_id = ?", [second.position]),
      ),
    );

    const passed = await alarmPassing(TELL_DUE);

    expect(told()).toEqual([["payments/worker-1"]]);
    expect(passed.map(({ kind, position }) => ({ kind, position }))).toEqual([
      { kind: "tell", position: second.position },
    ]);
    expect(await tellRows()).toEqual([{ stream_id: second.position, due_at: MAIL_DUE + 60_000 + TELL_GATHER }]);
  });

  it("gives an unreadable position once a run, though another position's telling meets it before its own mark", async () => {
    await send(first);
    await send(second, NOW + 60_000);
    await alarm(MAIL_DUE);
    await alarm(MAIL_DUE + 60_000);
    await wakesRun(MAIL_DUE + 60_000);
    await unreadable(second.position);

    // Both marks due in one run: the first's telling passes over the second, and then the second's own mark throws.
    const passed = await alarmPassing(TELL_DUE + 60_000);

    expect(told()).toEqual([["payments/worker-1"]]);
    expect(passed.map(({ kind, position }) => ({ kind, position }))).toEqual([
      { kind: "tell", position: second.position },
    ]);
  });

  it("passes over a run's own position whose reading throws, moving its mark a retry on", async () => {
    await send(first);
    await alarm(MAIL_DUE);
    await wakesRun(MAIL_DUE);
    // A contact kept for a generation past the binding's, which the reading of its presence refuses.
    await world.core((_core, host) =>
      host.storage.transaction((tx) =>
        tx.exec("UPDATE last_heard SET generation = 2 WHERE position_id = ?", [first.position]),
      ),
    );

    const passed = await alarmPassing(TELL_DUE);

    expect(told()).toEqual([]);
    expect(passed.map(({ kind, position }) => ({ kind, position }))).toEqual([
      { kind: "tell", position: first.position },
    ]);
    expect(await tellRows()).toEqual([{ stream_id: first.position, due_at: TELL_DUE + DUE_RETRY }]);
  });

  it("calls a channel that refuses once a run, though every gathered mark is due in it", async () => {
    await send(first);
    await send(second, NOW + 120_000);
    await alarm(MAIL_DUE);
    await alarm(MAIL_DUE + 120_000);
    // Only the first call fails: a second call in the same run would be taken, and show.
    world.host.tellPeople.failNext();

    const passed = await alarmPassing(TELL_DUE + 120_000);

    expect(told()).toEqual([]);
    expect(passed.map(({ kind, position }) => ({ kind, position }))).toEqual([
      { kind: "tell", position: first.position },
    ]);
    expect(await tellRows()).toEqual([
      { stream_id: first.position, due_at: TELL_DUE + 120_000 + DUE_RETRY },
      { stream_id: second.position, due_at: TELL_DUE + 120_000 + DUE_RETRY },
    ]);
  });

  it("leaves out a position a later session took since its lapse, and takes its mark away", async () => {
    await send(first);
    await send(second);
    await alarm(MAIL_DUE);
    await reportIn(second.position, "build", "again", MAIL_DUE + 60_000);

    await alarm(TELL_DUE);

    expect(told()).toEqual([["payments/worker-1"]]);
    expect(await tellRows()).toEqual([]);
  });

  it("marks the mail of a position a later session took, so a report-in cut off before its own mark still leads to a telling", async () => {
    await send(first);
    await alarm(MAIL_DUE);
    await reportIn(first.position, "build", "again", MAIL_DUE + 60_000);
    // The report-in binds in one transaction and marks the mail in another; a call cut off between the two, and
    // never retried, leaves the binding with no mark.
    expect(await unaskedRows()).toEqual([{ stream_id: first.position, due_at: expect.any(Number) }]);
    await world.core((_core, host) =>
      host.storage.transaction((tx) => tx.exec("DELETE FROM due WHERE kind = 'unasked'", [])),
    );

    await alarm(TELL_DUE);

    expect(told()).toEqual([]);
    const [marked] = await unaskedRows();
    expect(marked).toEqual({ stream_id: first.position, due_at: expect.any(Number) });
    const markedAt =
      typeof marked === "object" && marked !== null && "due_at" in marked && typeof marked.due_at === "number"
        ? marked.due_at
        : Number.NaN;
    await alarm(markedAt);
    expect(await lapses()).toEqual([first.position, first.position]);
    await alarm(markedAt + TELL_GATHER);
    expect(told()).toEqual([["payments/worker-1"]]);
  });

  it("tells no one and takes the mark away when every gathered position is to be told of no more", async () => {
    await send(first);
    await alarm(MAIL_DUE);
    await reportIn(first.position, "build", "again", MAIL_DUE + 60_000);

    await alarm(TELL_DUE);

    expect(told()).toEqual([]);
    expect(await tellRows()).toEqual([]);
  });

  it("moves every gathered mark a retry on when the host cannot take the telling, and tells at the retry", async () => {
    // The second lapse two minutes after the first, so its own mark is not
    // due a retry after the first's and only the run's move puts it there.
    await send(first);
    await send(second, NOW + 120_000);
    await alarm(MAIL_DUE);
    await alarm(MAIL_DUE + 120_000);
    world.host.tellPeople.failNext();

    const passed = await alarmPassing(TELL_DUE);

    expect(passed.map(({ kind, position }) => ({ kind, position }))).toEqual([
      { kind: "tell", position: first.position },
    ]);
    expect(told()).toEqual([]);
    expect(await tellRows()).toEqual([
      { stream_id: first.position, due_at: TELL_DUE + DUE_RETRY },
      { stream_id: second.position, due_at: TELL_DUE + DUE_RETRY },
    ]);
    await alarm(TELL_DUE + DUE_RETRY);
    expect(told()).toEqual([["payments/worker-1", "payments/worker-2"]]);
    expect(await tellRows()).toEqual([]);
  });

  it("throws a refusal from storage while reading another gathered position, passing nothing over", async () => {
    await send(first);
    await send(second, NOW + 60_000);
    await alarm(MAIL_DUE);
    await alarm(MAIL_DUE + 60_000);
    await wakesRun(MAIL_DUE + 60_000);
    const passed: unknown[] = [];

    const thrown = await world.core(async (_core, host, context) => {
      // The second read of `last_heard` is the other position's: the first is the run's own.
      let reads = 0;
      const refusing = {
        ...host,
        storage: {
          transaction: <T>(work: (tx: StorageTransaction) => Promise<T>) =>
            host.storage.transaction((tx) =>
              work({
                exec: (sql, params) => tx.exec(sql, params),
                query: (sql, params) => {
                  if (sql.includes("FROM last_heard")) reads += 1;
                  return reads === 2 && sql.includes("FROM last_heard")
                    ? Promise.reject(new Error("storage refused"))
                    : tx.query(sql, params);
                },
              }),
            ),
        },
      };
      return tellLapsed(refusing, {
        position: made(positionId(first.position)),
        context,
        passedOver: (mark) => passed.push(mark),
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
    }, TELL_DUE);

    expect(String(thrown)).toBe("Error: storage refused");
    expect(passed).toEqual([]);
    expect(told()).toEqual([]);
  });

  it("throws the host's refusal with the storage's fault when moving the marks fails too", async () => {
    await send(first);
    await alarm(MAIL_DUE);
    world.host.tellPeople.failNext();

    const thrown = await world.core(async (_core, host, context) => {
      // The run's second transaction is the move a retry on, after the gathering's read.
      let transactions = 0;
      const failingMove = {
        ...host,
        storage: {
          transaction: <T>(work: (tx: StorageTransaction) => Promise<T>) => {
            transactions += 1;
            return transactions === 2 ? Promise.reject(new Error("storage is down")) : host.storage.transaction(work);
          },
        },
      };
      return tellLapsed(failingMove, {
        position: made(positionId(first.position)),
        context,
        passedOver: unexpected,
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
    }, TELL_DUE);

    expect(thrown).toBeInstanceOf(AggregateError);
    // The move's message is in the error's own, which a host's log reads where it reads no `errors`.
    expect(thrown instanceof Error ? thrown.message : undefined).toBe(
      "The host refused a telling, and moving its marks failed too: storage is down",
    );
    expect(thrown instanceof Error ? String(thrown.cause) : undefined).toMatch(/telling/i);
    const errors = thrown instanceof AggregateError ? thrown.errors.map((each: unknown) => String(each)) : [];
    expect(errors).toEqual([expect.stringMatching(/telling/i), "Error: storage is down"]);
    expect(await tellRows()).toEqual([{ stream_id: first.position, due_at: TELL_DUE }]);
  });

  it("still runs other work due in the same run when the host cannot take a telling", async () => {
    await send(first);
    await alarm(MAIL_DUE);
    // A mark of returns due just after the telling's, for a position with nothing to return, which its run takes away.
    await world.core((_core, host) =>
      host.storage.transaction((tx) =>
        markDue(tx, { kind: "returns", position: made(positionId(third.position)), at: made(instant(TELL_DUE + 1)) }),
      ),
    );
    world.host.tellPeople.failNext();

    await alarmPassing(TELL_DUE + 1);

    const left = await world.core((_core, host) =>
      host.storage.transaction((tx) => tx.query("SELECT kind, stream_id FROM due ORDER BY kind", [])),
    );
    expect(left).toEqual([{ kind: "tell", stream_id: first.position }]);
  });

  it("does nothing for a position whose mark another run's telling took, though another of its topology is marked", async () => {
    await send(first);
    await alarm(MAIL_DUE);

    const run = await world.core(
      (_core, host, context) =>
        tellLapsed(host, { position: made(positionId(second.position)), context, passedOver: unexpected }),
      TELL_DUE,
    );

    expect(run).toEqual({ kind: "none" });
    expect(told()).toEqual([]);
    expect(await tellRows()).toEqual([{ stream_id: first.position, due_at: TELL_DUE }]);
  });

  it("keeps the mark a lapse whose telling has not yet run left, so a second lapse is told at the first's time", async () => {
    const position = made(positionId(first.position));
    const marked = await world.core((_core, host) =>
      host.storage.transaction(async (tx) => [
        await markTell(tx, { position, lapsedAt: made(instant(MAIL_DUE)) }),
        await markTell(tx, { position, lapsedAt: made(instant(MAIL_DUE + 60_000)) }),
      ]),
    );

    expect(marked).toEqual([TELL_DUE, TELL_DUE]);
    expect(await tellRows()).toEqual([{ stream_id: first.position, due_at: TELL_DUE }]);
  });
});

describe("what a telling says of each position", () => {
  it("reads the session's presence at the telling's own moment, not at its lapse", async () => {
    await send(first);
    await send(second);
    await alarm(MAIL_DUE);
    // The first session is heard from after its lapse, and so present at the telling; the second is not.
    const heardAt = TELL_DUE - 60_000;
    resultOf(
      await world.post(
        "heartbeat",
        {},
        {
          authorization: `Bearer ${first.token}`,
          now: heardAt,
          headers: { "politburo-session-link": "https://sessions.example/first" },
        },
      ),
    );

    await alarm(TELL_DUE);

    const [telling] = lapseTellings();
    expect(telling?.positions).toEqual([
      {
        position: first.position,
        key: "payments/worker-1",
        team: "payments",
        role: "worker",
        generation: 1,
        lastHeardAt: heardAt,
        present: true,
        unread: 1,
        unreadSince: NOW,
        link: "https://sessions.example/first",
      },
      {
        position: second.position,
        key: "payments/worker-2",
        team: "payments",
        role: "worker",
        generation: 1,
        lastHeardAt: NOW,
        present: false,
        unread: 1,
        unreadSince: NOW,
      },
    ]);
    expect(telling?.text).toBe(
      "In topology build, 2 positions have no session asking for their mail. " +
        "payments/worker-1: 1 message waiting for 37m; its session is at work, but not asking for its mail " +
        "at https://sessions.example/first. " +
        "payments/worker-2: 1 message waiting for 37m; its session was last heard from 37m ago: " +
        "open it, it may be waiting for you.",
    );
  });

  it("says a session is gone once its presence window has passed by the telling", async () => {
    await send(first);
    // Heard from before the lapse, within the window then and past it by the telling.
    resultOf(
      await world.post(
        "heartbeat",
        {},
        { authorization: `Bearer ${first.token}`, now: TELL_DUE - PRESENCE_WINDOW - CONTACT_GRANULARITY - 1 },
      ),
    );
    await alarm(MAIL_DUE);

    await alarm(TELL_DUE);

    expect(lapseTellings()[0]?.positions[0]?.present).toBe(false);
  });

  it("gives no link nor contact kept for an earlier session, which say nothing of the session bound now", async () => {
    const rebound = NOW + 60_000;
    const again = await reportIn(first.position, "build", "again", rebound);
    await send(again, rebound);
    const lapsedAt = rebound + UNREAD_GAP + 1 + TELL_AFTER;
    await alarm(lapsedAt);
    expect(await lapses()).toEqual([first.position]);
    // The contact kept as the first session's, with its link, as a row written before the second reported in reads.
    await world.core((_core, host) =>
      host.storage.transaction((tx) =>
        tx.exec(
          "UPDATE last_heard SET generation = 1, link = 'https://sessions.example/earlier' WHERE position_id = ?",
          [first.position],
        ),
      ),
    );

    await alarm(lapsedAt + TELL_GATHER);

    const [position] = lapseTellings()[0]?.positions ?? [];
    expect(position).toMatchObject({ generation: 2, present: false });
    expect(position === undefined ? [] : Object.keys(position)).not.toContain("link");
    expect(position === undefined ? [] : Object.keys(position)).not.toContain("lastHeardAt");
  });
});

describe("what a telling says of a wake asked for the lapse (#14, step 3)", () => {
  const METHOD = made(wakeMethod("routine-builders"));

  it("says nothing of a wake where the host offered none, as with no providers", async () => {
    await send(first);
    await alarm(MAIL_DUE);
    await wakesRun(MAIL_DUE);

    await alarm(TELL_DUE);

    const [position] = lapseTellings()[0]?.positions ?? [];
    expect(position === undefined ? [] : Object.keys(position)).not.toContain("wake");
    expect(lapseTellings()[0]?.text).not.toContain("wake");
  });

  it("names the wake asked for at the lapse and what its provider answered", async () => {
    world.host.providers.offer([METHOD]);
    await send(first);
    await alarm(MAIL_DUE);
    await alarm(MAIL_DUE);

    await alarm(TELL_DUE);

    const [telling] = lapseTellings();
    expect(telling?.positions[0]?.wake).toEqual({ requestedAt: MAIL_DUE, kind: "accepted" });
    expect(telling?.text).toContain(
      `; a wake was asked for ${Math.floor(TELL_GATHER / 60_000)}m ago, and its provider took the request.`,
    );
  });

  it("tells of a position whose wake is still to be asked for in the telling of a lapse before it, as before wake", async () => {
    // No method is offered, as on every host today.
    await send(first);
    await send(second, NOW + 60_000);
    await alarm(MAIL_DUE);
    await alarm(MAIL_DUE);

    // One late run records the second's lapse, marking its wake, and then runs the first's telling, which takes both.
    await alarm(TELL_DUE);
    await alarm(TELL_DUE + TELL_GATHER);

    expect(told()).toEqual([["payments/worker-1", "payments/worker-2"]]);
  });

  it("names a request with no answer as waiting until the alarm records it expired", async () => {
    world.host.providers.offer([METHOD]);
    world.host.providers.answerWith(() => Promise.reject(new Error("The provider is down")));
    await send(first);
    await alarm(MAIL_DUE);
    await alarmPassing(MAIL_DUE);
    // The telling, gathered past the answer's wait, runs after the expiry's mark in its run.
    expect(TELL_GATHER).toBeGreaterThan(WAKE_ANSWER_WAIT);

    await alarm(TELL_DUE);

    expect(lapseTellings()[0]?.positions[0]?.wake).toEqual({ requestedAt: MAIL_DUE, kind: "expired" });
  });
});

describe("the telling's line", () => {
  const AT = made(instant(10 * 3_600_000));
  const one = (over: Partial<ToldPosition>): ToldPosition => ({
    position: made(positionId("p-1")),
    key: made(parsePositionKey("payments/worker-1")),
    team: made(parseTeamPath("payments")),
    role: made(roleName("worker")),
    generation: 1,
    present: false,
    unread: 1,
    unreadSince: AT,
    ...over,
  });
  const line = (told: readonly ToldPosition[]): string =>
    tellingText({ topology: made(topologyName("build")), told, now: AT });

  it("names one position and one message in the singular, and a session never heard from", () => {
    expect(line([one({})])).toBe(
      "In topology build, 1 position has no session asking for its mail. " +
        "payments/worker-1: 1 message waiting for less than a minute; " +
        "its session has not been heard from: open it, it may be waiting for you.",
    );
  });

  it("ends a position's part with the wake asked for its lapse and what was recorded since", () => {
    const requestedAt = made(instant(AT - 3 * 60_000));
    const tail = (wake: NonNullable<ToldPosition["wake"]>): string | undefined =>
      line([one({ wake })]).split("may be waiting for you")[1];

    expect(tail({ requestedAt, kind: "waiting" })).toBe("; a wake was asked for 3m ago, with no answer yet.");
    expect(tail({ requestedAt, kind: "accepted" })).toBe(
      "; a wake was asked for 3m ago, and its provider took the request.",
    );
    expect(tail({ requestedAt, kind: "expired" })).toBe("; a wake was asked for 3m ago, and had no answer.");
    expect(tail({ requestedAt, kind: "rejected", code: made(providerCode("quota_reached")) })).toBe(
      "; a wake was asked for 3m ago, and its provider refused it: quota_reached.",
    );
    expect(tail({ requestedAt, kind: "not_applicable" })).toBe(
      "; a wake was asked for 3m ago, and its method does not apply to it.",
    );
  });

  it("names several messages, and times past an hour in hours and minutes", () => {
    const since = made(instant(AT - (2 * 3_600_000 + 5 * 60_000)));
    expect(line([one({ unread: 3, unreadSince: since, lastHeardAt: since })])).toBe(
      "In topology build, 1 position has no session asking for its mail. " +
        "payments/worker-1: 3 messages waiting for 2h 5m; " +
        "its session was last heard from 2h 5m ago: open it, it may be waiting for you.",
    );
  });

  it("shows a session's link with every character chat markup reads percent-encoded", () => {
    const link = sessionLink('https://sessions.example/a>|<b>[x](y)`"{z}^?q=1&r=%41#f');
    if (!link.ok) throw new Error(`The link does not check: ${link.error.code}`);

    expect(line([one({ present: true, link: link.value })])).toBe(
      "In topology build, 1 position has no session asking for its mail. " +
        "payments/worker-1: 1 message waiting for less than a minute; its session is at work, but not asking for " +
        "its mail at https://sessions.example/a%3E%7C%3Cb%3E%5Bx%5D%28y%29%60%22%7Bz%7D%5E?q=1&r=%41#f.",
    );
    expect(decodeURI(linkShown(link.value))).toBe(decodeURI(link.value));
  });

  it("shows a session's link with every @ after its host percent-encoded, so it mentions no one", () => {
    const link = sessionLink("https://sessions.example/@everyone/@here?to=@channel#@room");
    if (!link.ok) throw new Error(`The link does not check: ${link.error.code}`);

    expect(linkShown(link.value)).toBe("https://sessions.example/%40everyone/%40here?to=%40channel#%40room");
    expect(decodeURIComponent(linkShown(link.value))).toBe(link.value);
  });

  it.each([
    ["https://@everyone/", "https://everyone/"],
    ["https://@here", "https://here"],
    ["https://:@channel/x", "https://channel/x"],
  ])("leaves out the empty user part of %s, so its host mentions no one", (written, shown) => {
    const link = sessionLink(written);
    if (!link.ok) throw new Error(`The link does not check: ${link.error.code}`);

    expect(linkShown(link.value)).toBe(shown);
    expect(new URL(linkShown(link.value)).host).toBe(new URL(link.value).host);
  });

  it("keeps an IPv6 host's brackets as they are, and encodes those after it", () => {
    const link = sessionLink("https://[2001:db8::1]:8443/s/[x]");
    if (!link.ok) throw new Error(`The link does not check: ${link.error.code}`);

    expect(linkShown(link.value)).toBe("https://[2001:db8::1]:8443/s/%5Bx%5D");
  });

  it(`shows a link of ${TELL_LINK_SHOWN} characters as written, and leaves out one longer`, () => {
    const of = (length: number) => {
      const start = "https://sessions.example/";
      const link = sessionLink(start + "a".repeat(length - start.length));
      if (!link.ok) throw new Error(`The link does not check: ${link.error.code}`);
      return link.value;
    };
    // A character that is encoded counts three: the bound is on the link as the line shows it.
    const encodedPast = sessionLink(`${of(TELL_LINK_SHOWN - 1)}(`);
    if (!encodedPast.ok) throw new Error(`The link does not check: ${encodedPast.error.code}`);

    expect(line([one({ present: true, link: of(TELL_LINK_SHOWN) })])).toContain(` at ${of(TELL_LINK_SHOWN)}.`);
    expect(line([one({ present: true, link: of(TELL_LINK_SHOWN + 1) })])).toMatch(/but not asking for its mail\.$/);
    expect(line([one({ present: true, link: encodedPast.value })])).toMatch(/but not asking for its mail\.$/);
  });

  it(`names ${TELL_LINE_NAMED} positions in full, and counts those past them`, () => {
    const many = (count: number) =>
      Array.from({ length: count }, (_each, index) =>
        one({ key: made(parsePositionKey(`payments/worker-${index + 1}`)) }),
      );
    const named = (text: string) => text.split(". ").filter((part) => part.startsWith("payments/")).length;

    const atBound = line(many(TELL_LINE_NAMED));
    expect(named(atBound)).toBe(TELL_LINE_NAMED);
    expect(atBound).not.toContain("more position");
    const pastBound = line(many(TELL_LINE_NAMED + 1));
    expect(named(pastBound)).toBe(TELL_LINE_NAMED);
    expect(pastBound).toMatch(/^In topology build, 21 positions have /);
    expect(pastBound).toMatch(/\. and 1 more position\.$/);
    expect(line(many(TELL_LINE_NAMED + 2))).toMatch(/\. and 2 more positions\.$/);
  });

  it("reads a contact after the telling's moment as no time since", () => {
    expect(line([one({ lastHeardAt: made(instant(AT + 120_000)) })])).toContain(
      "its session was last heard from less than a minute ago",
    );
  });

  it("reads a minute exactly as a minute, and a millisecond under it as less than one", () => {
    expect(line([one({ unreadSince: made(instant(AT - 60_000)) })])).toContain("waiting for 1m;");
    expect(line([one({ unreadSince: made(instant(AT - 59_999)) })])).toContain("waiting for less than a minute;");
    expect(line([one({ unreadSince: made(instant(AT - 3_600_000)) })])).toContain("waiting for 1h 0m;");
  });
});
