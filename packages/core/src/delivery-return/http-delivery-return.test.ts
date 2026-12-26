import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { drainingWorker, type ReportedSession } from "../../test-support/http/draining-session.ts";
import { type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import { command, made } from "../../test-support/topology/topology-world.ts";
import type { DeliveryState } from "../delivery/delivery.ts";
import { deliveryId } from "../delivery-id/delivery-id.ts";
import {
  appliedTopologyAnswer,
  fetchedReturnAnswer,
  issuedEnrolmentCodeAnswer,
  issuedRoleInviteAnswer,
  listedReturnsAnswer,
  receivedAnswer,
  reportedInAnswer,
  sentAnswer,
} from "../http-operations/http-operations.ts";
import { SESSIONS_HEADER, SESSIONS_READS } from "../http-route/http-route.ts";
import { INBOX_PAGE_MAX } from "../inbox/inbox.ts";
import { positionId } from "../position-id/position-id.ts";
import type { Storage } from "../storage/storage.ts";
import { topologyName } from "../topology-document/topology-names.ts";
import { uncollectedAt } from "./delivery-return.ts";

// Given a worker whose position drains, with mail from its lead and an owner
// that no session collected, mail it fetched and never acked, and mail it
// acked receipt of, when its drain ends by its hand-over or by an owner, then
// the mail no session acked receipt of goes back to its senders with the
// reason the drain ended by, and the mail it acked stays where it is (#259).

let world: HttpWorld;
let lead: ReportedSession;
let worker: ReportedSession;
beforeEach(async () => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
  ({ lead, worker } = await drainingWorker(world));
});
afterEach(() => world.dispose());

const ADA = { person: "ada-credential" } as const;
const asSession = (session: ReportedSession) => ({ authorization: `Bearer ${session.token}` });

/** Mail to the worker, each delivery in a state of its own, named by that state. */
type Mail = {
  readonly untouched: string;
  readonly fetched: string;
  readonly acked: string;
  readonly fromOwner: string;
};

async function send(id: string, caller: Readonly<Record<string, string>>): Promise<string> {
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
        caller,
      ),
    ),
  );
  const [delivery] = sent.deliveries;
  if (delivery === undefined) throw new Error("The send made no delivery");
  return delivery;
}

async function mailToWorker(): Promise<Mail> {
  const untouched = await send("untouched", asSession(lead));
  const fetched = await send("fetched", asSession(lead));
  const acked = await send("acked", asSession(lead));
  const fromOwner = await send("from-owner", ADA);
  for (const delivery of [fetched, acked]) {
    expect(await world.post("fetch", { topology: "build", delivery }, asSession(worker))).toMatchObject({
      status: 200,
    });
  }
  expect(
    await world.post("ack_receipt", { commandId: "receipt", topology: "build", delivery: acked }, asSession(worker)),
  ).toMatchObject({ status: 200 });
  return { untouched, fetched, acked, fromOwner };
}

async function stateOf(delivery: string): Promise<DeliveryState> {
  return world.core((core, host) =>
    host.storage.transaction(
      async (tx) => (await core.load(tx, core.Delivery, made(deliveryId(delivery)))).model.state,
    ),
  );
}

async function returned(mail: Mail): Promise<Readonly<Record<keyof Mail, string>>> {
  const reasonOf = async (delivery: string): Promise<string> => {
    const state = await stateOf(delivery);
    return state.status === "returned" ? `returned: ${state.returned.reason}` : state.status;
  };
  return {
    untouched: await reasonOf(mail.untouched),
    fetched: await reasonOf(mail.fetched),
    acked: await reasonOf(mail.acked),
    fromOwner: await reasonOf(mail.fromOwner),
  };
}

async function openOfWorker(): Promise<readonly string[]> {
  return world.core((core, host) =>
    host.storage.transaction(async (tx) => {
      const mailbox = { kind: "position", position: made(positionId(worker.position)) } as const;
      const page = await core.readOpenDeliveries(tx, { mailbox, after: 0, limit: 100 });
      return page.entries.map((entry) => entry.delivery);
    }),
  );
}

/**
 * Lists returns in a position's mailbox, as the inbox's projector would for
 * mail it sent that came back, each a row of its own, with cursors past any
 * the log gives here.
 */
async function listReturns(listing: {
  readonly world: HttpWorld;
  readonly position: string;
  readonly deliveries: readonly string[];
}): Promise<void> {
  const { world: target, position, deliveries } = listing;
  await target.core((_core, host) =>
    host.storage.transaction(async (tx) => {
      const [last] = await tx.query("SELECT COALESCE(MAX(sequence), 0) AS last FROM inbox_returns", []);
      const from = Math.max(10_000, Number(last?.last ?? 0));
      for (const [index, delivery] of deliveries.entries()) {
        await tx.exec(
          "INSERT INTO inbox_returns (sequence, delivery_id, mailbox, message_id, recipient, sender, kind, reason, returned_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [
            from + index + 1,
            delivery,
            JSON.stringify(["position", position]),
            `message-of-${delivery}`,
            "returned-by",
            JSON.stringify({ kind: "position", position, generation: 1 }),
            "direct",
            "hand_over",
            10_000,
          ],
        );
      }
    }),
  );
}

/** The mail in a report-in's answer as the released CLI 0.4.1 reads it: strictly, without returns. */
const RELEASED_MAIL = z.strictObject({
  notices: z.array(z.strictObject({ delivery: z.string(), message: z.string(), cursor: z.int() })),
  next: z.int(),
  more: z.boolean(),
});

const ending = { commandId: "end", topology: "build", position: "" };
const endDrain = () => world.post("end_drain", { ...ending, position: worker.position }, ADA);

/**
 * The lead's mail spread over three draining workers, none given more than
 * the 50 untaken one position may leave with another (#381): a world built
 * again with two more workers, for a test of a page or more of the lead's
 * returns. Each id names its body; once sent, every drain ends.
 */
async function leadMailReturned(ids: readonly string[]): Promise<readonly string[]> {
  world.dispose();
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
  const built = await drainingWorker(world, { workerSessions: 1, moreWorkers: 2 });
  ({ lead, worker } = built);
  const workers = [worker, ...built.others];
  const sent: string[] = [];
  const lastSent = 10_000 + Math.floor(Math.max(ids.length - 1, 0) / 30) * 60_000;
  for (const [index, id] of ids.entries()) {
    const to = workers[index % workers.length];
    if (to === undefined) throw new Error("There are three workers");
    const answer = sentAnswer.parse(
      resultOf(
        await world.post(
          "send",
          {
            commandId: id,
            topology: "build",
            to: { kind: "position", position: to.position },
            kind: "direct",
            body: id,
          },
          // Thirty sends a minute at most, the sender's bound.
          { ...asSession(lead), now: 10_000 + Math.floor(index / 30) * 60_000 },
        ),
      ),
    );
    sent.push(...answer.deliveries);
  }
  for (const each of workers) {
    expect(
      await world.post(
        "end_drain",
        { ...ending, commandId: `end-${each.position}`, position: each.position },
        { ...ADA, now: lastSent },
      ),
    ).toMatchObject({ status: 200 });
  }
  return sent;
}

describe("the end of a drain", () => {
  it("by the session's hand-over returns the mail no session acked receipt of, as handed over", async () => {
    const mail = await mailToWorker();

    expect(await world.post("hand_over", { commandId: "hand-over" }, asSession(worker))).toMatchObject({ status: 200 });

    expect(await returned(mail)).toEqual({
      untouched: "returned: hand_over",
      fetched: "returned: hand_over",
      acked: "receipt_acked",
      fromOwner: "returned: hand_over",
    });
    expect(await openOfWorker()).toEqual([mail.acked]);
  });

  it("by an owner returns the same mail, as ended by an owner", async () => {
    const mail = await mailToWorker();

    expect(await endDrain()).toMatchObject({ status: 200 });

    expect(await returned(mail)).toEqual({
      untouched: "returned: owner_ended",
      fetched: "returned: owner_ended",
      acked: "receipt_acked",
      fromOwner: "returned: owner_ended",
    });
  });

  it("returns nothing while the position drains", async () => {
    const mail = await mailToWorker();

    expect(await returned(mail)).toEqual({
      untouched: "created",
      fetched: "handed_over",
      acked: "receipt_acked",
      fromOwner: "created",
    });
  });

  it("returns each delivery once, run again or ended again", async () => {
    const mail = await mailToWorker();
    await world.post("hand_over", { commandId: "hand-over" }, asSession(worker));
    const log = await world.log();

    expect(await world.post("hand_over", { commandId: "hand-over" }, asSession(worker))).toMatchObject({ status: 409 });
    expect(await endDrain()).toMatchObject({ status: 409, body: { error: { code: "position_retired" } } });

    expect(await world.log()).toEqual(log);
    expect((await returned(mail)).untouched).toBe("returned: hand_over");
  });
});

// Part 2b of #259: a receive gives a sender its returns only when its
// request says it reads them, beside its deliveries in cursor order; a
// request without the header is answered as before the returns, which the
// owners asked of part 2a, but its cursor moves past them, so a client that
// never reads returns is not given them later, and mail that comes after
// them is received from the cursor the last receive gave.
describe("the senders' mailboxes after a return", () => {
  async function sendToLead(id: string): Promise<string> {
    const sent = sentAnswer.parse(
      resultOf(
        await world.post(
          "send",
          {
            commandId: id,
            topology: "build",
            to: { kind: "position", position: lead.position },
            kind: "direct",
            body: id,
          },
          ADA,
        ),
      ),
    );
    const [delivery] = sent.deliveries;
    if (delivery === undefined) throw new Error("The send made no delivery");
    return delivery;
  }

  const READS_RETURNS = { "politburo-returns": "reads" } as const;
  type Reads = "reads returns" | "does not";
  const receive = (
    caller: Readonly<Record<string, string>>,
    request: { readonly after: number; readonly wait?: number },
    reads: Reads = "does not",
  ) =>
    world.post(
      "receive",
      { topology: "build", ...request },
      { ...caller, ...(reads === "reads returns" ? { headers: READS_RETURNS } : {}) },
    );
  const answerOf = async (answer: ReturnType<typeof receive>) => receivedAnswer.parse(resultOf(await answer));
  const deliveries = (items: readonly { readonly delivery: string }[] | undefined) =>
    (items ?? []).map((item) => item.delivery);

  it("gives a session and a person their returns, beside their deliveries in cursor order, when they read them", async () => {
    const earlier = await sendToLead("to-lead");
    const mail = await mailToWorker();
    expect(await endDrain()).toMatchObject({ status: 200 });
    const later = await sendToLead("to-lead-later");

    const ofLead = await answerOf(receive(asSession(lead), { after: 0 }, "reads returns"));
    const ofAda = await answerOf(receive(ADA, { after: 0 }, "reads returns"));

    expect(deliveries(ofLead.notices)).toEqual([earlier, later]);
    expect(deliveries(ofLead.returns)).toEqual([mail.untouched, mail.fetched]);
    // The earlier delivery, both returns, then the later delivery.
    const [early, late] = ofLead.notices.map((notice) => notice.cursor);
    const [firstReturn, secondReturn] = (ofLead.returns ?? []).map((given) => given.cursor);
    expect([early, firstReturn, secondReturn, late]).toEqual(
      [early, firstReturn, secondReturn, late].toSorted((a = 0, b = 0) => a - b),
    );
    expect(new Set([early, firstReturn, secondReturn, late]).size).toBe(4);
    expect(ofLead.next).toBe(late);
    expect(deliveries(ofAda.returns)).toEqual([mail.fromOwner]);
    expect(ofLead.returns?.[0]).toEqual({ delivery: mail.untouched, message: expect.any(String), cursor: firstReturn });
  });

  it("answers a request that does not read returns as before them, with its cursor past them", async () => {
    const earlier = await sendToLead("to-lead");
    await mailToWorker();
    const before = await receive(asSession(lead), { after: 0 });
    const ownersBefore = await receive(ADA, { after: 0 });
    expect(await endDrain()).toMatchObject({ status: 200 });

    const after = await receive(asSession(lead), { after: 0 });
    const reading = await answerOf(receive(asSession(lead), { after: 0 }, "reads returns"));

    expect(before).toMatchObject({ status: 200, body: { result: { notices: [{ delivery: earlier }] } } });
    expect(after).toEqual({
      ...before,
      body: { result: { ...receivedAnswer.parse(resultOf(before)), next: reading.next } },
    });
    expect(Object.hasOwn(receivedAnswer.parse(resultOf(after)), "returns")).toBe(false);
    expect(await answerOf(receive(ADA, { after: 0 }))).toEqual({
      notices: receivedAnswer.parse(resultOf(ownersBefore)).notices,
      next: (await answerOf(receive(ADA, { after: 0 }, "reads returns"))).next,
    });
    // Nothing is given again from the cursor it gave, and mail after the returns is.
    const { next } = receivedAnswer.parse(resultOf(after));
    expect(await answerOf(receive(asSession(lead), { after: next }, "reads returns"))).toEqual({
      notices: [],
      returns: [],
      next,
    });
    const later = await sendToLead("to-lead-later");
    expect(deliveries((await answerOf(receive(asSession(lead), { after: next }))).notices)).toEqual([later]);
  });

  describe("given to a session of the sender that reports in after them", () => {
    async function reportInAgain(reads: Reads, prefix: string) {
      const issued = issuedEnrolmentCodeAnswer.parse(
        resultOf(
          await world.post(
            "issue_enrolment_code",
            { commandId: `issue-${prefix}`, topology: "build", position: lead.position },
            ADA,
          ),
        ),
      );
      const reported = await world.post(
        "report_in",
        { commandId: `report-${prefix}`, code: issued.code },
        reads === "reads returns" ? { headers: READS_RETURNS } : {},
      );
      const answer = reportedInAnswer.parse(resultOf(reported));
      return { mail: answer.mail, raw: reported, session: { authorization: `Bearer ${answer.token}` } };
    }

    async function returnsThenLaterMail() {
      const earlier = await sendToLead("to-lead");
      const mail = await mailToWorker();
      expect(await endDrain()).toMatchObject({ status: 200 });
      const later = await sendToLead("to-lead-later");
      return { earlier, later, returned: [mail.untouched, mail.fetched] };
    }

    it("are listed beside its mail, with next where it would be without them, when it reads them", async () => {
      const { earlier, later, returned } = await returnsThenLaterMail();
      const { mail: without } = await reportInAgain("does not", "first");

      const { mail, session } = await reportInAgain("reads returns", "again");

      expect(deliveries(mail.notices)).toEqual([earlier, later]);
      expect(deliveries(mail.returns)).toEqual(returned);
      expect(mail.moreReturns).toBe(false);
      expect({ next: mail.next, more: mail.more }).toEqual({ next: without.next, more: without.more });
      expect(mail.returns?.[0]).toEqual({
        delivery: returned[0],
        message: expect.any(String),
        cursor: expect.any(Number),
      });
      // A receive from the cursor it gave gives nothing it was given again.
      expect(await answerOf(receive(session, { after: mail.next }, "reads returns"))).toEqual({
        notices: [],
        returns: [],
        next: mail.next,
      });
    });

    it("are left out of the answer to a report-in that does not read them, which the released CLI reads", async () => {
      const { earlier, later } = await returnsThenLaterMail();

      const { mail, raw } = await reportInAgain("does not", "again");

      expect(deliveries(mail.notices)).toEqual([earlier, later]);
      expect(mail).toMatchObject({ next: mail.notices.at(-1)?.cursor, more: false });
      expect([Object.hasOwn(mail, "returns"), Object.hasOwn(mail, "moreReturns")]).toEqual([false, false]);
      const released = RELEASED_MAIL.parse(
        z.strictObject({ result: z.looseObject({ mail: z.unknown() }) }).parse(raw.body).result.mail,
      );
      expect(deliveries(released.notices)).toEqual([earlier, later]);
    });

    it("are read from an answer only with whether more follow, and that only with them", async () => {
      await returnsThenLaterMail();
      const { raw } = await reportInAgain("reads returns", "again");
      const answer = z.strictObject({ result: z.looseObject({ mail: z.looseObject({}) }) }).parse(raw.body).result;
      const withMail = (keep: (key: string) => boolean) => ({
        ...answer,
        mail: Object.fromEntries(Object.entries(answer.mail).filter(([key]) => keep(key))),
      });

      expect(reportedInAnswer.safeParse(withMail(() => true)).success).toBe(true);
      expect(reportedInAnswer.safeParse(withMail((key) => key !== "returns" && key !== "moreReturns")).success).toBe(
        true,
      );
      expect(reportedInAnswer.safeParse(withMail((key) => key !== "moreReturns")).success).toBe(false);
      expect(reportedInAnswer.safeParse(withMail((key) => key !== "returns")).success).toBe(false);
    });

    it("are listed for the first 100, saying more follow only when a 101st does", async () => {
      const inMailbox = (count: number, from: number) =>
        Array.from({ length: count }, (_, index) => `listed-${from + index}`);
      await listReturns({ world, position: lead.position, deliveries: inMailbox(100, 1) });

      const { mail: atBound } = await reportInAgain("reads returns", "at-bound");
      await listReturns({ world, position: lead.position, deliveries: inMailbox(1, 101) });
      const { mail: past } = await reportInAgain("reads returns", "past-bound");

      expect(deliveries(atBound.returns)).toEqual(inMailbox(100, 1));
      expect(atBound.moreReturns).toBe(false);
      expect(deliveries(past.returns)).toEqual(inMailbox(100, 1));
      expect(past.moreReturns).toBe(true);
    });

    it("are listed to a session that reports in with a role invite, when it reads them", async () => {
      const other = httpWorld();
      try {
        other.host.identity.signIn("ada-credential", "ada");
        const applied = appliedTopologyAnswer.parse(
          resultOf(
            await other.post(
              "apply_topology",
              {
                commandId: "apply",
                topology: "build",
                baseVersion: 0,
                document: { topology: "build", teams: { payments: { worker: { role: "worker", count: 2 } } } },
              },
              ADA,
            ),
          ),
        );
        const workers = applied.positions.map((position) => position.id);
        for (const [index, position] of workers.entries())
          await listReturns({ world: other, position, deliveries: [`to-${index}`] });
        const invite = issuedRoleInviteAnswer.parse(
          resultOf(
            await other.post(
              "issue_role_invite",
              { commandId: "invite", topology: "build", team: "payments", role: "worker", uses: 2 },
              ADA,
            ),
          ),
        );
        const reportIn = async (id: string, reads: Reads) =>
          reportedInAnswer.parse(
            resultOf(
              await other.post(
                "report_in",
                { commandId: id, code: invite.code },
                reads === "reads returns" ? { headers: READS_RETURNS } : {},
              ),
            ),
          );

        const reading = await reportIn("reading", "reads returns");
        const notReading = await reportIn("not-reading", "does not");

        expect([reading.position, notReading.position]).toEqual(workers);
        expect({ returns: deliveries(reading.mail.returns), more: reading.mail.moreReturns }).toEqual({
          returns: ["to-0"],
          more: false,
        });
        expect(Object.hasOwn(notReading.mail, "returns")).toBe(false);
      } finally {
        other.dispose();
      }
    });
  });

  it("answers at once a receive that finds only returns, and holds one that does not read them", async () => {
    const earlier = await sendToLead("to-lead");
    await mailToWorker();
    const { next } = await answerOf(receive(asSession(lead), { after: 0 }));
    expect(await endDrain()).toMatchObject({ status: 200 });
    const [cursor] = (await answerOf(receive(asSession(lead), { after: 0 }, "reads returns"))).notices.map(
      (notice) => notice.cursor,
    );
    expect(cursor).toBe(next);
    expect(earlier).toBeDefined();

    const reading = await receive(asSession(lead), { after: next, wait: 5_000 }, "reads returns");
    const notReading = await receive(asSession(lead), { after: next, wait: 5_000 });

    expect(reading.wait).toBeUndefined();
    expect(receivedAnswer.parse(resultOf(reading)).returns).toHaveLength(2);
    expect(notReading.wait).toEqual({ position: lead.position, longest: 5_000 });
  });
});

describe("a receive across a page of deliveries and returns", () => {
  async function sendTo(position: string, id: string): Promise<string> {
    const sent = sentAnswer.parse(
      resultOf(
        await world.post(
          "send",
          { commandId: id, topology: "build", to: { kind: "position", position }, kind: "direct", body: id },
          ADA,
        ),
      ),
    );
    const [delivery] = sent.deliveries;
    if (delivery === undefined) throw new Error("The send made no delivery");
    return delivery;
  }
  const receiveAs = (after: number, headers: Readonly<Record<string, string>> = {}) =>
    world
      .post("receive", { topology: "build", after }, { ...asSession(lead), headers })
      .then((answer) => receivedAnswer.parse(resultOf(answer)));

  // A page of the lead's mail returned, then one delivery to it after the
  // returns: a read that gives returns pages over both, a page at a time.
  it("gives a page of both at most, and the rest from the cursor it gave", { timeout: 60_000 }, async () => {
    await leadMailReturned(Array.from({ length: INBOX_PAGE_MAX }, (_, each) => `mail-${each}`));
    const last = await sendTo(lead.position, "to-lead");

    const first = await receiveAs(0, { "politburo-returns": "reads" });
    const second = await receiveAs(first.next, { "politburo-returns": "reads" });

    expect([first.notices.length, first.returns?.length]).toEqual([0, INBOX_PAGE_MAX]);
    expect(second.notices.map((notice) => notice.delivery)).toEqual([last]);
    expect(second.returns).toEqual([]);
  });

  // A page of deliveries to the lead and one more, then a return: a read
  // that passes over returns moves its cursor past them only once it has
  // given every delivery before them, or the last delivery would be skipped.
  it("passes over returns only once no delivery before them is left", { timeout: 60_000 }, async () => {
    const sent: string[] = [];
    for (let each = 0; each <= INBOX_PAGE_MAX; each += 1) sent.push(await sendTo(lead.position, `to-lead-${each}`));
    await world.post(
      "send",
      {
        commandId: "returned",
        topology: "build",
        to: { kind: "position", position: worker.position },
        kind: "direct",
        body: "r",
      },
      asSession(lead),
    );
    expect(await endDrain()).toMatchObject({ status: 200 });

    const first = await receiveAs(0);
    const second = await receiveAs(first.next);
    const third = await receiveAs(second.next, { "politburo-returns": "reads" });

    expect(first.notices).toHaveLength(INBOX_PAGE_MAX);
    expect(first.next).toBe(first.notices.at(-1)?.cursor);
    expect(second.notices.map((notice) => notice.delivery)).toEqual([sent.at(-1)]);
    expect(second.next).toBeGreaterThan(second.notices.at(-1)?.cursor ?? 0);
    expect(third).toEqual({ notices: [], returns: [], next: second.next });
  });
});

describe("a drain's end whose mail another end returned first", () => {
  // The hand-over's command is the first transaction, the read of the mailbox
  // the second and the first return the third: an owner's end between the read
  // and that return, refused as the position is retired, returns the mail
  // first, with the hand-over's reason, and the hand-over passes over each
  // delivery it read.
  it("returns each delivery once, as handed over, and the hand-over still answers", async () => {
    const mail = await mailToWorker();

    const handedOver = await world.core((core, host, context) => {
      let count = 0;
      const storage: Storage = {
        transaction: async (work) => {
          count += 1;
          if (count === 3) {
            const ended = await core.endDrain(host, {
              command: {
                commandId: command("end-between"),
                topology: made(topologyName("build")),
                position: made(positionId(worker.position)),
                endedBy: { kind: "person", id: "ada" },
              },
              context,
            });
            expect(ended).toMatchObject({ ok: false, error: { code: "position_retired" } });
          }
          return host.storage.transaction(work);
        },
      };
      return core.handOver(
        { ...host, storage },
        {
          command: { commandId: command("hand-over"), position: made(positionId(worker.position)), generation: 1 },
          context,
        },
      );
    });

    expect(handedOver).toMatchObject({ ok: true, value: { retiredIn: 2 } });
    expect(await returned(mail)).toEqual({
      untouched: "returned: hand_over",
      fetched: "returned: hand_over",
      acked: "receipt_acked",
      fromOwner: "returned: hand_over",
    });
    const returns = (await world.log()).filter((event) => event.type === "DeliveryReturned");
    expect(returns.map((event) => event.stream.id).sort()).toEqual(
      [mail.untouched, mail.fetched, mail.fromOwner].sort(),
    );
  });
});

describe("a drain's end over a page of uncollected mail or more", () => {
  // At the bound, the second read of the mailbox finds nothing; one past it, the one delivery left.
  it.each([
    { count: INBOX_PAGE_MAX, at: "a page" },
    { count: INBOX_PAGE_MAX + 1, at: "one past a page" },
  ])("returns all of it, $at", { timeout: 60_000 }, async ({ count }) => {
    const sent: string[] = [];
    // From the owner, whose sends no limit counts: the lead may leave no more than 50 untaken with one position (#381).
    for (let each = 0; each < count; each += 1) sent.push(await send(`mail-${each}`, ADA));

    await world.post("hand_over", { commandId: "hand-over" }, asSession(worker));

    // One call at a time: two at once lock the workspace's file.
    const states: string[] = [];
    for (const delivery of sent) states.push((await stateOf(delivery)).status);
    expect(states.filter((status) => status !== "returned")).toEqual([]);
    expect(await openOfWorker()).toEqual([]);
  });
});

describe("a drain's end whose returns were cut off", () => {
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

  // The hand-over without the boundary, which stops a retired session's
  // token before the operation.
  function handOverDirect(storage: (host: Storage) => Storage) {
    return world.core((core, host, context) =>
      core.handOver(
        { ...host, storage: storage(host.storage) },
        {
          command: { commandId: command("hand-over"), position: made(positionId(worker.position)), generation: 1 },
          context,
        },
      ),
    );
  }

  // The hand-over's command is the first transaction, and the read of the
  // mailbox the second: cut off there, the position retires with its mail
  // not yet returned.
  async function handOverCutOff(): Promise<void> {
    await expect(handOverDirect((storage) => failingAt(storage, 1))).rejects.toThrow("Cut off");
  }

  // The count an apply reports as left uncollected: the mail that goes back,
  // and none while the position is not retired, whose mail stays (#360).
  it("counts as uncollected the mail that goes back once the position retires, and none before", async () => {
    await mailToWorker();
    const uncollected = () =>
      world.core((_core, host) =>
        host.storage.transaction((tx) => uncollectedAt(tx, made(positionId(worker.position)))),
      );
    expect(await uncollected()).toBe(0);

    await handOverCutOff();

    expect(await uncollected()).toBe(3);
  });

  it("leaves the position retired and the mail where it was", async () => {
    const mail = await mailToWorker();

    await handOverCutOff();

    expect((await returned(mail)).untouched).toBe("created");
  });

  it("is finished by the hand-over run again past its token's check, which replays its answer", async () => {
    const mail = await mailToWorker();
    await handOverCutOff();

    expect(await handOverDirect((storage) => storage)).toMatchObject({ ok: true, value: { retiredIn: 2 } });

    expect((await returned(mail)).untouched).toBe("returned: hand_over");
  });

  it("by an owner is finished by a hand-over its token's check let past, which is refused, with the owner's reason", async () => {
    const mail = await mailToWorker();
    // The owner's end, as the hand-over's: its command is the first transaction, and the read of the mailbox the second.
    await expect(
      world.core((core, host, context) =>
        core.endDrain(
          { ...host, storage: failingAt(host.storage, 1) },
          {
            command: {
              commandId: command("end"),
              topology: made(topologyName("build")),
              position: made(positionId(worker.position)),
              endedBy: { kind: "person", id: "ada" },
            },
            context,
          },
        ),
      ),
    ).rejects.toThrow("Cut off");
    expect((await returned(mail)).untouched).toBe("created");

    expect(await handOverDirect((storage) => storage)).toMatchObject({
      ok: false,
      error: { code: "session_position_retired" },
    });

    expect((await returned(mail)).untouched).toBe("returned: owner_ended");
  });

  it("is left by the hand-over run again over HTTP, whose token's check refuses it before the operation", async () => {
    const mail = await mailToWorker();
    await handOverCutOff();

    expect(await world.post("hand_over", { commandId: "hand-over" }, asSession(worker))).toMatchObject({
      status: 409,
      body: { error: { code: "session_position_retired" } },
    });

    expect((await returned(mail)).untouched).toBe("created");
  });

  it("waits in the retired mailbox until an owner ends the drain", async () => {
    const mail = await mailToWorker();
    await handOverCutOff();

    expect(await openOfWorker()).toEqual([mail.untouched, mail.fetched, mail.acked, mail.fromOwner]);
  });

  it("is finished by an owner's end once, and an end again returns nothing more", async () => {
    const mail = await mailToWorker();
    await handOverCutOff();

    expect(await endDrain()).toMatchObject({ status: 409, body: { error: { code: "position_retired" } } });
    const log = await world.log();
    const returns = log.filter((event) => event.type === "DeliveryReturned");
    expect(returns.map((event) => event.stream.id).sort()).toEqual(
      [mail.untouched, mail.fetched, mail.fromOwner].sort(),
    );

    expect(
      await world.post("end_drain", { ...ending, commandId: "end-again", position: worker.position }, ADA),
    ).toMatchObject({
      status: 409,
      body: { error: { code: "position_retired" } },
    });

    expect(await world.log()).toEqual(log);
    expect(await openOfWorker()).toEqual([mail.acked]);
  });

  it("is finished by an owner's end, which is refused, with the reason the hand-over gave", async () => {
    const mail = await mailToWorker();
    await handOverCutOff();

    expect(await endDrain()).toMatchObject({ status: 409, body: { error: { code: "position_retired" } } });

    expect(await returned(mail)).toEqual({
      untouched: "returned: hand_over",
      fetched: "returned: hand_over",
      acked: "receipt_acked",
      fromOwner: "returned: hand_over",
    });
  });
});

// Part 3 of #259: a sender fetches a return as a recipient fetches a
// delivery, by its id, and is given what the return and the send recorded and
// the body; a return in another sender's mailbox reads as one that does not
// exist, and fetching it hands nothing over and stores nothing.
describe("a return fetched by its sender", () => {
  const SENT_AT = 20_000;
  const ENDED_AT = 30_000;

  async function sendAt(caller: Readonly<Record<string, string>>, id: string, extra: object = {}): Promise<string> {
    const sent = sentAnswer.parse(
      resultOf(
        await world.post(
          "send",
          {
            commandId: id,
            topology: "build",
            to: { kind: "position", position: worker.position },
            kind: "direct",
            body: `body of ${id}`,
            ...extra,
          },
          { ...caller, now: SENT_AT },
        ),
      ),
    );
    const [delivery] = sent.deliveries;
    if (delivery === undefined) throw new Error("The send made no delivery");
    return delivery;
  }

  const fetchReturn = (caller: Readonly<Record<string, string>>, delivery: string) =>
    world.post("fetch_return", { topology: "build", delivery }, caller);

  async function returnedMail() {
    const fromLead = await sendAt(asSession(lead), "from-lead", { reference: "https://tracker.example.org/1" });
    const fromOwner = await sendAt(ADA, "from-owner");
    const acked = await sendAt(asSession(lead), "acked");
    await world.post("fetch", { topology: "build", delivery: acked }, asSession(worker));
    await world.post("ack_receipt", { commandId: "receipt", topology: "build", delivery: acked }, asSession(worker));
    expect(
      await world.post("end_drain", { ...ending, position: worker.position }, { ...ADA, now: ENDED_AT }),
    ).toMatchObject({ status: 200 });
    return { fromLead, fromOwner, acked };
  }

  it("gives a session of the sender what the return and the send recorded, and the body", async () => {
    const { fromLead } = await returnedMail();

    const answer = await fetchReturn(asSession(lead), fromLead);

    expect(answer).toMatchObject({ status: 200 });
    expect(resultOf(answer)).toEqual({
      delivery: fromLead,
      message: expect.any(String),
      recipient: worker.position,
      kind: "direct",
      reference: "https://tracker.example.org/1",
      sentAt: SENT_AT,
      returnedAt: ENDED_AT,
      reason: "owner_ended",
      body: "body of from-lead",
    });
  });

  it("gives no session's generation for a position's mail, to a request that reads mail sent to one session", async () => {
    const { fromLead } = await returnedMail();
    const reads = { ...asSession(lead), headers: { [SESSIONS_HEADER]: SESSIONS_READS } };

    const answer = fetchedReturnAnswer.parse(
      resultOf(await world.post("fetch_return", { topology: "build", delivery: fromLead }, reads)),
    );

    expect(answer).toMatchObject({ delivery: fromLead, reason: "owner_ended" });
    expect(Object.hasOwn(answer, "generation")).toBe(false);
    expect(Object.hasOwn(answer, "taken")).toBe(false);
  });

  it("gives a person who sent it the return, with no reference when the send had none", async () => {
    const { fromOwner } = await returnedMail();

    const answer = fetchedReturnAnswer.parse(resultOf(await fetchReturn(ADA, fromOwner)));

    expect(answer).toMatchObject({ delivery: fromOwner, reason: "owner_ended", body: "body of from-owner" });
    expect(Object.hasOwn(answer, "reference")).toBe(false);
  });

  it("gives the message's own id, the one its delivery's notice named", async () => {
    const { fromLead } = await returnedMail();
    const listed = receivedAnswer.parse(
      resultOf(
        await world.post(
          "receive",
          { topology: "build", after: 0 },
          { ...asSession(lead), headers: { "politburo-returns": "reads" } },
        ),
      ),
    );

    const answer = resultOf(await fetchReturn(asSession(lead), fromLead));

    expect(answer).toMatchObject({ message: listed.returns?.find((each) => each.delivery === fromLead)?.message });
  });

  it("refuses a return in another sender's mailbox as it refuses one that does not exist", async () => {
    const { fromLead, fromOwner } = await returnedMail();
    const unknown = await fetchReturn(asSession(lead), "no-such-delivery");

    expect(unknown).toMatchObject({ status: 404, body: { error: { code: "delivery_unknown" } } });
    expect(await fetchReturn(asSession(lead), fromOwner)).toEqual(unknown);
    expect(await fetchReturn(ADA, fromLead)).toEqual(await fetchReturn(ADA, "no-such-delivery"));
  });

  it("refuses a delivery its recipient acked, which was never returned, as one that does not exist", async () => {
    const { acked } = await returnedMail();

    expect(await fetchReturn(asSession(lead), acked)).toEqual(await fetchReturn(asSession(lead), "no-such-delivery"));
  });

  it("refuses a delivery before its recipient's drain ends, while it is still the recipient's", async () => {
    const waiting = await sendAt(asSession(lead), "waiting");

    expect(await fetchReturn(asSession(lead), waiting)).toEqual(await fetchReturn(asSession(lead), "no-such-delivery"));
  });

  // A store whose rows disagree is a bug, not a return that never came:
  // answered as delivery_unknown, it would hide the fault from the sender.
  const corrupt = (sql: string, params: readonly string[]) =>
    world.core((_core, host) => host.storage.transaction((tx) => tx.exec(sql, params)));

  it("throws on a return whose delivery has no row of its own, a corrupt store", async () => {
    const { fromLead } = await returnedMail();
    await corrupt("DELETE FROM inbox WHERE delivery_id = ?", [fromLead]);

    await expect(fetchReturn(asSession(lead), fromLead)).rejects.toThrow(
      `The inbox row of returned delivery ${fromLead} does not parse`,
    );
  });

  it("throws on a return whose message has no body, a corrupt store", async () => {
    const { fromLead } = await returnedMail();
    await corrupt("DELETE FROM message_bodies", []);

    await expect(fetchReturn(asSession(lead), fromLead)).rejects.toThrow(
      `of returned delivery ${fromLead} has no body`,
    );
  });

  it("hands nothing over and stores nothing", async () => {
    const { fromLead, fromOwner } = await returnedMail();
    const log = await world.log();
    const outcomes = await world.outcomeIds();

    await fetchReturn(asSession(lead), fromLead);
    await fetchReturn(ADA, fromOwner);
    await fetchReturn(asSession(lead), fromOwner);

    expect(await world.log()).toEqual(log);
    expect(await world.outcomeIds()).toEqual(outcomes);
  });

  it("judges its caller as a receive does, in the topology the request names", async () => {
    const { fromLead, fromOwner } = await returnedMail();
    world.host.identity.signIn("bea-credential", "bea");
    const BEA = { person: "bea-credential" } as const;

    for (const [caller, delivery] of [
      [asSession(lead), fromLead],
      [ADA, fromOwner],
    ] as const) {
      const refused = await world.post("fetch_return", { topology: "other", delivery }, caller);
      expect(refused).toMatchObject({ status: 404 });
      expect(refused).toEqual(await world.post("receive", { topology: "other", after: 0 }, caller));
    }
    expect(await fetchReturn(BEA, fromOwner)).toEqual(
      await world.post("receive", { topology: "build", after: 0 }, BEA),
    );
    expect(await fetchReturn(asSession(worker), fromLead)).toEqual(
      await world.post("receive", { topology: "build", after: 0 }, asSession(worker)),
    );
  });
});

// Item 1 of #259's leftovers: a session that read its returns past report-in's
// first page by receiving handed over every delivery it met, those acked as
// done long since included, at every report-in. A list of returns is a read:
// it gives the returns alone, in cursor order, and hands nothing over.
describe("the returns listed by their sender", () => {
  const sendToWorker = async (id: string, caller: Readonly<Record<string, string>>) =>
    sentAnswer.parse(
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
          caller,
        ),
      ),
    ).deliveries;
  const listReturns = (caller: Readonly<Record<string, string>>, after: number) =>
    world.post("list_returns", { topology: "build", after }, caller);
  const listedOf = async (caller: Readonly<Record<string, string>>, after: number) =>
    listedReturnsAnswer.parse(resultOf(await listReturns(caller, after)));

  it("gives the returns a receive gives, with their cursors, and hands nothing over", async () => {
    await sendToWorker("first", asSession(lead));
    await sendToWorker("from-owner", ADA);
    await sendToWorker("second", asSession(lead));
    expect(await endDrain()).toMatchObject({ status: 200 });
    // Mail to the lead after the returns, which a receive would hand over.
    const toLead = await world.post(
      "send",
      {
        commandId: "to-lead",
        topology: "build",
        to: { kind: "position", position: lead.position },
        kind: "direct",
        body: "to-lead",
      },
      ADA,
    );
    expect(toLead).toMatchObject({ status: 200 });
    const log = await world.log();
    const outcomes = await world.outcomeIds();

    const listed = await listedOf(asSession(lead), 0);

    expect(await world.log()).toEqual(log);
    expect(await world.outcomeIds()).toEqual(outcomes);
    const received = receivedAnswer.parse(
      resultOf(
        await world.post(
          "receive",
          { topology: "build", after: 0 },
          { ...asSession(lead), headers: { "politburo-returns": "reads" } },
        ),
      ),
    );
    expect(listed).toEqual({ returns: received.returns, next: received.returns?.at(-1)?.cursor, more: false });
    expect(listed.returns).toHaveLength(2);
    expect(await listedOf(asSession(lead), listed.next)).toEqual({ returns: [], next: listed.next, more: false });
    // The owner's mail came back to the owner's mailbox, not the lead's.
    expect((await listedOf(ADA, 0)).returns).toHaveLength(1);
  });

  it("gives a person the returns of what they sent, and a session none of theirs", async () => {
    const [fromOwner] = await sendToWorker("from-owner", ADA);
    await sendToWorker("from-lead", asSession(lead));
    expect(await endDrain()).toMatchObject({ status: 200 });

    const forOwner = await listedOf(ADA, 0);

    expect(forOwner.returns.map((each) => each.delivery)).toEqual([fromOwner]);
    expect(forOwner.more).toBe(false);
    expect((await listedOf(asSession(lead), 0)).returns.map((each) => each.delivery)).not.toContain(fromOwner);
  });

  it("gives a page at most, says whether one more follows, and the rest from its cursor", {
    timeout: 120_000,
  }, async () => {
    const sent = await leadMailReturned(Array.from({ length: INBOX_PAGE_MAX + 1 }, (_, each) => `mail-${each}`));

    const first = await listedOf(asSession(lead), 0);
    const second = await listedOf(asSession(lead), first.next);

    expect(first.returns).toHaveLength(INBOX_PAGE_MAX);
    expect(first.more).toBe(true);
    expect(first.next).toBe(first.returns.at(-1)?.cursor);
    expect([...first.returns, ...second.returns].map((each) => each.delivery).sort()).toEqual([...sent].sort());
    expect(second.more).toBe(false);
  });

  it("says no more follows a page that holds every return", { timeout: 120_000 }, async () => {
    await leadMailReturned(Array.from({ length: INBOX_PAGE_MAX }, (_, each) => `mail-${each}`));

    const first = await listedOf(asSession(lead), 0);

    expect(first.returns).toHaveLength(INBOX_PAGE_MAX);
    expect(first.more).toBe(false);
  });

  it("refuses a cursor that is not a whole number of 0 or more", async () => {
    for (const after of [-1, 1.5, "0"]) {
      expect(await world.post("list_returns", { topology: "build", after }, asSession(lead))).toMatchObject({
        status: 400,
        body: { error: { code: "request_invalid" } },
      });
    }
  });

  it("judges its caller as a receive does, in the topology the request names", async () => {
    world.host.identity.signIn("bea-credential", "bea");
    const BEA = { person: "bea-credential" } as const;

    for (const caller of [asSession(lead), ADA]) {
      const refused = await world.post("list_returns", { topology: "other", after: 0 }, caller);
      expect(refused).toMatchObject({ status: 404 });
      expect(refused).toEqual(await world.post("receive", { topology: "other", after: 0 }, caller));
    }
    expect(await listReturns(BEA, 0)).toEqual(await world.post("receive", { topology: "build", after: 0 }, BEA));
  });
});
