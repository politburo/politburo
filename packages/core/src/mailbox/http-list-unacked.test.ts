import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ReportedSession, reportIn } from "../../test-support/http/draining-session.ts";
import { type Answer, type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import {
  appliedTopologyAnswer,
  listedUnackedAnswer,
  receivedAnswer,
  sentAnswer,
} from "../http-operations/http-operations.ts";
import { INBOX_PAGE_MAX } from "../inbox/inbox.ts";

// Given a worker's session that its listener gave notices of mail, some of
// which it acked receipt of, when it asks for its unacked notices over a range
// of cursors, then it is given the notices it did not ack, oldest first, and
// nothing is stored or handed over (#523).

const ADA = { person: "ada-credential" } as const;
const as = (token: string) => ({ authorization: `Bearer ${token}` });

let world: HttpWorld;
let lead: ReportedSession;
let worker: ReportedSession;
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
  lead = await reportIn(world, idOf("payments/lead"));
  worker = await reportIn(world, idOf("payments/worker"));
});
afterEach(() => world.dispose());

/** Sends `id` from the lead to the worker and gives its delivery. */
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
        as(lead.token),
      ),
    ),
  );
  const [delivery] = sent.deliveries;
  if (delivery === undefined) throw new Error("The send made no delivery");
  return delivery;
}

/** The worker's listener receives from the start, as it prints its notices, and gives the cursor it reached. */
async function listenerReceives(): Promise<number> {
  return receivedAnswer.parse(
    resultOf(await world.post("receive", { topology: "build", after: 0 }, as(worker.mailboxToken))),
  ).next;
}

async function ackReceipt(delivery: string): Promise<void> {
  expect(
    await world.post(
      "ack_receipt",
      { commandId: `receipt-${delivery}`, topology: "build", delivery },
      as(worker.token),
    ),
  ).toMatchObject({ status: 200 });
}

const listUnacked = (token: string, after: number, through: number): Promise<Answer> =>
  world.post("list_unacked", { topology: "build", after, through }, as(token));

const listed = async (token: string, after: number, through: number) =>
  listedUnackedAnswer.parse(resultOf(await listUnacked(token, after, through)));

describe("a session's unacked notices", () => {
  it("lists the notices its listener printed that it did not ack, to the session and its listener alike", async () => {
    const first = await send("first");
    const acked = await send("acked");
    const third = await send("third");
    const through = await listenerReceives();
    await ackReceipt(acked);

    const page = await listed(worker.token, 0, through);
    expect(page.notices.map((notice) => notice.delivery)).toEqual([first, third]);
    expect(page).toMatchObject({ next: page.notices.at(-1)?.cursor, more: false });
    expect(await listUnacked(worker.mailboxToken, 0, through)).toEqual(await listUnacked(worker.token, 0, through));
  });

  it("stores nothing and hands nothing over: mail never received is listed as it stands", async () => {
    const delivery = await send("never-received");
    const [log, outcomes] = [await world.log(), await world.outcomeIds()];

    const page = await listed(worker.token, 0, Number.MAX_SAFE_INTEGER);

    expect(page.notices.map((notice) => notice.delivery)).toEqual([delivery]);
    expect(await world.log()).toEqual(log);
    expect(await world.outcomeIds()).toEqual(outcomes);
  });

  it("takes a through past the mailbox's newest cursor, so a caller reads the whole mailbox", async () => {
    const delivery = await send("only");
    const through = await listenerReceives();

    for (const past of [through + 1, Number.MAX_SAFE_INTEGER]) {
      expect((await listed(worker.token, 0, past)).notices.map((notice) => notice.delivery)).toEqual([delivery]);
    }
  });

  it("lists cursors after `after` and through `through`", async () => {
    await send("first");
    await send("second");
    await send("third");
    await listenerReceives();
    const all = (await listed(worker.token, 0, Number.MAX_SAFE_INTEGER)).notices;
    const [first, second, third] = all;
    if (first === undefined || second === undefined || third === undefined) throw new Error("Expected three");

    expect((await listed(worker.token, first.cursor, second.cursor)).notices).toEqual([second]);
    // The bound: a through equal to after is an empty range, not a refused one.
    expect(await listed(worker.token, first.cursor, first.cursor)).toEqual({
      notices: [],
      next: first.cursor,
      more: false,
    });
    expect((await listed(worker.token, second.cursor, Number.MAX_SAFE_INTEGER)).notices).toEqual([third]);
  });

  // It sends a page and one more through the harness, a call each, which took more than
  // Vitest's five seconds on a slow runner: it gets its own timeout.
  it(`pages at ${INBOX_PAGE_MAX}, with more while one follows by through`, { timeout: 60_000 }, async () => {
    const sent: string[] = [];
    for (let index = 0; index <= INBOX_PAGE_MAX; index += 1) sent.push(await givenDelivery(index));

    const page = await listed(worker.token, 0, Number.MAX_SAFE_INTEGER);
    expect(page.notices).toHaveLength(INBOX_PAGE_MAX);
    expect(page.more).toBe(true);
    const rest = await listed(worker.token, page.next, Number.MAX_SAFE_INTEGER);
    expect(rest).toMatchObject({ more: false });
    expect([...page.notices, ...rest.notices].map((notice) => notice.delivery)).toEqual(sent);
    // One more follows the page, but not by a through that ends with it.
    expect(await listed(worker.token, 0, page.next)).toMatchObject({ more: false });
  });

  it("refuses a range that ends before it starts, or a cursor that is not a whole number of 0 or more", async () => {
    for (const [after, through] of [
      [2, 1],
      [-1, 0],
      [0, -1],
      [1.5, 2],
      [0, Number.MAX_SAFE_INTEGER + 1],
    ] as const) {
      expect(await listUnacked(worker.token, after, through)).toMatchObject({
        status: 400,
        body: { error: { code: "request_invalid" } },
      });
    }
  });

  it("refuses a person, who has no session", async () => {
    expect(await world.post("list_unacked", { topology: "build", after: 0, through: 0 }, ADA)).toMatchObject({
      status: 403,
      body: { error: { code: "caller_not_allowed" } },
    });
  });

  it("judges its caller as a receive does, in the topology the request names", async () => {
    const refused = await world.post("list_unacked", { topology: "other", after: 0, through: 0 }, as(worker.token));
    expect(refused).toMatchObject({ status: 404 });
    expect(refused).toEqual(await world.post("receive", { topology: "other", after: 0 }, as(worker.token)));
  });
});

/**
 * A delivery from ada to the worker, the `index`th, sent as an owner so the
 * lead's limits on sending do not stand in the way of a page's worth.
 */
async function givenDelivery(index: number): Promise<string> {
  const sent = sentAnswer.parse(
    resultOf(
      await world.post(
        "send",
        {
          commandId: `owner-${index}`,
          topology: "build",
          to: { kind: "position", position: worker.position },
          kind: "inform",
          body: `owner-${index}`,
        },
        ADA,
      ),
    ),
  );
  const [delivery] = sent.deliveries;
  if (delivery === undefined) throw new Error("The send made no delivery");
  return delivery;
}
