import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { drainingWorker } from "../../test-support/http/draining-session.ts";
import { type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  type ListedSentAnswer,
  listedSentAnswer,
  reportedInAnswer,
  sentAnswer,
} from "../http-operations/http-operations.ts";
import { NAMES_HEADER, NAMES_READS } from "../http-route/http-route.ts";
import { SENT_PAGE_MAX } from "../inbox/inbox.ts";

// Given sessions that sent mail, when one lists what it sent, then it is
// given its own sends alone, newest first, each with where its delivery
// stands, and a delivery that is not its own is refused as one that does not
// exist (#348).

const ADA = { person: "ada-credential" } as const;
const TEAMS = { payments: { lead: { role: "lead" }, worker: { role: "worker" } } };

type Session = { readonly position: string; readonly token: string };

let world: HttpWorld;
let lead: Session;
let earlier: Session;
let worker: Session;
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
  lead = await reportIn(idOf("payments/lead"), "lead");
  earlier = await reportIn(idOf("payments/worker"), "earlier");
});
afterEach(() => world.dispose());

async function reportIn(position: string, prefix: string): Promise<Session> {
  const issued = issuedEnrolmentCodeAnswer.parse(
    resultOf(
      await world.post("issue_enrolment_code", { commandId: `issue-${prefix}`, topology: "build", position }, ADA),
    ),
  );
  const reported = reportedInAnswer.parse(
    resultOf(await world.post("report_in", { commandId: `report-${prefix}`, code: issued.code })),
  );
  return { position, token: reported.token };
}

const as = (session: Session) => ({ authorization: `Bearer ${session.token}` });

async function inform(
  from: Session,
  id: string,
  to: object = { kind: "position", position: lead.position },
  extra: object = {},
  now?: number,
) {
  const sent = sentAnswer.parse(
    resultOf(
      await world.post(
        "send",
        { commandId: id, topology: "build", to, kind: "inform", body: id, ...extra },
        { ...as(from), ...(now === undefined ? {} : { now }) },
      ),
    ),
  );
  const [delivery] = sent.deliveries;
  if (delivery === undefined) throw new Error("The send made no delivery");
  return delivery;
}

async function list(
  session: Session,
  request: object = {},
  headers: Readonly<Record<string, string>> = {},
): Promise<ListedSentAnswer> {
  return listedSentAnswer.parse(
    resultOf(await world.post("list_sent", { topology: "build", ...request }, { ...as(session), headers })),
  );
}

const READS_NAMES = { [NAMES_HEADER]: NAMES_READS } as const;

const deliveries = (answer: ListedSentAnswer) => answer.sent.map((each) => each.delivery);

describe("a session's list of the mail it sent", () => {
  it("gives its own sends alone, newest first, naming a person by role and no earlier session's", async () => {
    const byEarlier = await inform(earlier, "by-earlier");
    worker = await reportIn(earlier.position, "worker");
    const toLead = await inform(worker, "to-lead");
    const toOwners = await inform(worker, "to-owners", { kind: "person_role", role: "owner" });
    const byLead = await inform(lead, "by-lead", { kind: "position", position: worker.position });

    const answer = await list(worker);

    expect(answer).toEqual({
      sent: [
        expect.objectContaining({
          delivery: toOwners,
          kind: "inform",
          recipient: { kind: "person", role: "owner" },
          state: "created",
        }),
        expect.objectContaining({
          delivery: toLead,
          kind: "inform",
          recipient: { kind: "position", position: lead.position },
          state: "created",
        }),
      ],
      next: answer.sent[1]?.cursor,
      more: false,
    });
    // The person's id is not in the answer, only the role the send named.
    expect(JSON.stringify(answer)).not.toContain("ada");
    expect(deliveries(await list(lead))).toEqual([byLead]);
    expect(deliveries(await list(worker))).not.toContain(byEarlier);
  });

  it("gives a delivery's reference where its send named one, and no key where it did not", async () => {
    await inform(earlier, "with-reference", undefined, { reference: "https://example.com/issues/348" });
    await inform(earlier, "without-reference");

    const [without, withReference] = (await list(earlier)).sent;

    expect(withReference?.reference).toBe("https://example.com/issues/348");
    expect(without === undefined ? undefined : Object.hasOwn(without, "reference")).toBe(false);
  });

  it("is refused for a topology other than the session's", async () => {
    expect(await world.post("list_sent", { topology: "other" }, as(earlier))).toMatchObject({
      status: 404,
      body: { error: { code: "mailbox_unknown" } },
    });
  });

  it("is empty, with no cursor, for a session that sent nothing", async () => {
    expect(await list(earlier)).toEqual({ sent: [], more: false });
  });

  it("gives each delivery's state as it stands, and a returned one's reason", async () => {
    const other = httpWorld();
    try {
      other.host.identity.signIn("ada-credential", "ada");
      const { lead: drainingLead, worker: draining } = await drainingWorker(other);
      const send = async (id: string): Promise<string> => {
        const sent = sentAnswer.parse(
          resultOf(
            await other.post(
              "send",
              {
                commandId: id,
                topology: "build",
                to: { kind: "position", position: draining.position },
                kind: "direct",
                body: id,
              },
              { authorization: `Bearer ${drainingLead.token}` },
            ),
          ),
        );
        const [delivery] = sent.deliveries;
        if (delivery === undefined) throw new Error("The send made no delivery");
        return delivery;
      };
      const asWorker = { authorization: `Bearer ${draining.token}` };
      const returned = await send("returned");
      const fetched = await send("fetched");
      const received = await send("received");
      const done = await send("done");
      for (const delivery of [fetched, received, done]) {
        expect(await other.post("fetch", { topology: "build", delivery }, asWorker)).toMatchObject({ status: 200 });
      }
      for (const delivery of [received, done]) {
        expect(
          await other.post("ack_receipt", { commandId: `receipt-${delivery}`, topology: "build", delivery }, asWorker),
        ).toMatchObject({ status: 200 });
      }
      expect(
        await other.post(
          "ack_processing",
          { commandId: "processing", topology: "build", delivery: done, outcome: "finished" },
          asWorker,
        ),
      ).toMatchObject({ status: 200 });
      expect(await other.post("hand_over", { commandId: "hand-over" }, asWorker)).toMatchObject({ status: 200 });

      const answer = listedSentAnswer.parse(
        resultOf(
          await other.post("list_sent", { topology: "build" }, { authorization: `Bearer ${drainingLead.token}` }),
        ),
      );

      expect(answer.sent.map(({ delivery, state, reason }) => ({ delivery, state, reason }))).toEqual([
        { delivery: done, state: "done", reason: undefined },
        { delivery: received, state: "receipt_acked", reason: undefined },
        { delivery: fetched, state: "returned", reason: "hand_over" },
        { delivery: returned, state: "returned", reason: "hand_over" },
      ]);
      expect(answer.sent.filter((each) => Object.hasOwn(each, "reason")).map((each) => each.delivery)).toEqual([
        fetched,
        returned,
      ]);
    } finally {
      other.dispose();
    }
  });

  it(`gives at most ${SENT_PAGE_MAX} on a page, saying more follow only when one more does`, async () => {
    const sent: string[] = [];
    for (let index = 0; index < SENT_PAGE_MAX; index += 1) sent.push(await inform(earlier, `send-${index}`));

    const atBound = await list(earlier);
    sent.push(await inform(earlier, "one-more"));
    const past = await list(earlier);
    const rest = await list(earlier, { before: past.next });

    expect(deliveries(atBound)).toEqual([...sent.slice(0, SENT_PAGE_MAX)].reverse());
    expect(atBound.more).toBe(false);
    expect(deliveries(past)).toEqual([...sent.slice(1)].reverse());
    expect(past.more).toBe(true);
    expect(rest).toEqual({
      sent: [expect.objectContaining({ delivery: sent[0] })],
      next: rest.sent[0]?.cursor,
      more: false,
    });
  });

  // Two sends, a fetch and an ack per pair, then one fetch and three lists.
  // These 88 HTTP calls took 5.4 seconds on CI, past the five-second default.
  it("gives only the deliveries with no receipt acked when asked, paged over what it gives", {
    timeout: 30_000,
  }, async () => {
    // Interleaved: a delivery whose receipt the lead acks between each two it does not.
    // Twenty sends a minute, under the sender's 30 a minute.
    const minuteOf = (index: number) => 10_000 + Math.floor(index / 10) * 60_000;
    const last = minuteOf(SENT_PAGE_MAX);
    const waiting: string[] = [];
    for (let index = 0; index <= SENT_PAGE_MAX; index += 1) {
      const now = minuteOf(index);
      waiting.push(await inform(earlier, `waiting-${index}`, undefined, {}, now));
      const acked = await inform(earlier, `acked-${index}`, undefined, {}, now);
      expect(await world.post("fetch", { topology: "build", delivery: acked }, { ...as(lead), now })).toMatchObject({
        status: 200,
      });
      expect(
        await world.post(
          "ack_receipt",
          { commandId: `receipt-${index}`, topology: "build", delivery: acked },
          { ...as(lead), now },
        ),
      ).toMatchObject({ status: 200 });
    }
    const handedOver = waiting[SENT_PAGE_MAX];
    expect(
      await world.post("fetch", { topology: "build", delivery: handedOver }, { ...as(lead), now: last }),
    ).toMatchObject({
      status: 200,
    });

    const first = await list(earlier, { filter: "receipt_not_acked" });
    const second = await list(earlier, { filter: "receipt_not_acked", before: first.next });

    expect(deliveries(first)).toEqual([...waiting.slice(1)].reverse());
    expect(first.sent[0]?.state).toBe("handed_over");
    expect(first.more).toBe(true);
    expect(deliveries(second)).toEqual([waiting[0]]);
    expect(second.more).toBe(false);
    expect((await list(earlier, { filter: "all" })).sent).toHaveLength(SENT_PAGE_MAX);
  });
});

describe("one delivery a session sent", () => {
  it("is given by its id, and refused alike when it is another position's, an earlier session's or no one's", async () => {
    const byEarlier = await inform(earlier, "by-earlier");
    worker = await reportIn(earlier.position, "worker");
    const own = await inform(worker, "own");
    const byLead = await inform(lead, "by-lead", { kind: "position", position: worker.position });

    const given = await list(worker, { delivery: own });
    const refusals = [];
    for (const delivery of [byLead, byEarlier, "no-such-delivery"]) {
      refusals.push(await world.post("list_sent", { topology: "build", delivery }, as(worker)));
    }

    expect(given).toEqual({
      sent: [expect.objectContaining({ delivery: own, state: "created" })],
      more: false,
    });
    const [another, earlierSession, noOne] = refusals;
    expect(another).toMatchObject({ status: 404, body: { error: { code: "delivery_unknown" } } });
    expect(earlierSession).toEqual(another);
    expect(noOne).toEqual(another);
  });
});

describe("the recipient's name in a list of sent mail", () => {
  it("is the recipient position's key, on a page and for one delivery, for a request that reads names", async () => {
    const toLead = await inform(earlier, "to-lead");
    await inform(earlier, "to-owners", { kind: "person_role", role: "owner" });

    const page = await list(earlier, {}, READS_NAMES);
    const one = await list(earlier, { delivery: toLead }, READS_NAMES);

    expect(page.sent.map((each) => each.recipient)).toEqual([
      { kind: "person", role: "owner" },
      { kind: "position", position: lead.position, key: "payments/lead" },
    ]);
    expect(one.sent.map((each) => each.recipient)).toEqual([
      { kind: "position", position: lead.position, key: "payments/lead" },
    ]);
  });

  it("is each position's own key on a page that went to several", async () => {
    const added = { topology: "build", teams: { payments: { ...TEAMS.payments, helper: { role: "worker" } } } };
    const applied = appliedTopologyAnswer.parse(
      resultOf(
        await world.post(
          "apply_topology",
          { commandId: "add-helper", topology: "build", baseVersion: 1, document: added },
          ADA,
        ),
      ),
    );
    const helper = applied.positions.find((each) => each.key === "payments/helper");
    if (helper === undefined) throw new Error("The apply made no helper");
    for (const [id, position] of [
      ["to-worker", earlier.position],
      ["to-helper", helper.id],
      ["to-worker-again", earlier.position],
    ] as const) {
      await inform(lead, id, { kind: "position", position });
    }

    const answer = await list(lead, {}, READS_NAMES);

    expect(answer.sent.map((each) => each.recipient)).toEqual([
      { kind: "position", position: earlier.position, key: "payments/worker" },
      { kind: "position", position: helper.id, key: "payments/helper" },
      { kind: "position", position: earlier.position, key: "payments/worker" },
    ]);
  });

  it("is left out for a request that does not read names, or names another value", async () => {
    const toLead = await inform(earlier, "to-lead");

    const without = await list(earlier);
    const other = await list(earlier, { delivery: toLead }, { [NAMES_HEADER]: "ignores" });

    expect(without.sent.map((each) => each.recipient)).toEqual([{ kind: "position", position: lead.position }]);
    expect(other.sent.map((each) => each.recipient)).toEqual([{ kind: "position", position: lead.position }]);
  });

  // Draining, the position no version holds; terminated, it is retired and the mail sent to it returned.
  it.each([
    ["drains", {}, "created"],
    ["is retired", { terminate: "removed" }, "returned"],
  ] as const)(
    "is still the key once an apply has removed the recipient position and it %s",
    async (_, ending, state) => {
      await inform(earlier, "to-lead");
      const removed = { topology: "build", teams: { payments: { worker: { role: "worker" } } } };
      resultOf(
        await world.post(
          "apply_topology",
          { commandId: "remove-lead", topology: "build", baseVersion: 1, document: removed, ...ending },
          ADA,
        ),
      );

      const answer = await list(earlier, {}, READS_NAMES);

      expect(answer.sent.map((each) => [each.recipient, each.state])).toEqual([
        [{ kind: "position", position: lead.position, key: "payments/lead" }, state],
      ]);
    },
  );
});

describe("a list of sent mail", () => {
  it("is refused to a person, who keeps no session's list", async () => {
    expect(await world.post("list_sent", { topology: "build" }, ADA)).toMatchObject({
      body: { error: { code: "caller_not_allowed" } },
    });
  });

  it("is refused for a delivery asked for with a page's cursor or filter, naming the key", async () => {
    for (const [key, extra] of [
      ["before", { before: 1 }],
      ["filter", { filter: "all" }],
    ] as const) {
      expect(
        await world.post("list_sent", { topology: "build", delivery: "a-delivery", ...extra }, as(earlier)),
      ).toMatchObject({ status: 400, body: { error: { code: "request_invalid", path: [key] } } });
    }
  });

  it("takes a cursor from 1 to the largest a number holds exactly", async () => {
    const informed = await inform(earlier, "bounded");
    expect(await list(earlier, { before: 1 })).toEqual({ sent: [], more: false });
    expect(deliveries(await list(earlier, { before: Number.MAX_SAFE_INTEGER }))).toEqual([informed]);
  });

  it("is refused for a cursor that is not a positive integer a number holds exactly, naming the key", async () => {
    for (const before of [0, -1, 1.5, "5", Number.MAX_SAFE_INTEGER + 1]) {
      expect(await world.post("list_sent", { topology: "build", before }, as(earlier))).toMatchObject({
        status: 400,
        body: { error: { code: "request_invalid", path: ["before"] } },
      });
    }
  });

  it("is refused for a filter it does not know, naming the key", async () => {
    expect(await world.post("list_sent", { topology: "build", filter: "unread" }, as(earlier))).toMatchObject({
      status: 400,
      body: { error: { code: "request_invalid", path: ["filter"] } },
    });
  });
});
