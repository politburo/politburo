import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type Answer,
  type HttpWorld,
  httpWorld,
  type PostOptions,
  type RouteModules,
  resultOf,
} from "../../test-support/http/http-world.ts";
import { made } from "../../test-support/topology/topology-world.ts";
import { commandId } from "../event/event.ts";
import { storedCommandId } from "../http-caller/http-caller.ts";
import {
  CHARTER_HEADER,
  CHARTER_READS,
  MULTICAST_HEADER,
  MULTICAST_READS,
  NAMES_HEADER,
  NAMES_READS,
  SESSIONS_HEADER,
  SESSIONS_READS,
} from "../http-route/http-route.ts";
import type { JsonObject } from "../json/json.ts";
import { positionId } from "../position-id/position-id.ts";
import type { Result } from "../result/result.ts";
import { topologyName } from "../topology-document/topology-names.ts";
import {
  ackedAnswer,
  appliedTopologyAnswer,
  fetchedAnswer,
  fetchedReturnAnswer,
  issuedEnrolmentCodeAnswer,
  issuedMailboxTokenAnswer,
  listedSentAnswer,
  RECEIVE_WAIT_MAX,
  receivedAnswer,
  reportedInAnswer,
  sentAnswer,
} from "./http-operations.ts";

// Given a topology whose lead and worker have reported in over HTTP, and its
// owner signed in to the host, when a messaging request, then the answer, the
// wait the host is told to hold, and the log.

let world: HttpWorld;
beforeEach(() => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
  world.host.identity.signIn("bea-credential", "bea");
});
afterEach(() => world.dispose());

const ADA = { person: "ada-credential" } as const;
const BEA = { person: "bea-credential" } as const;
const TEAM = { topology: "build", teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } };
const BODY = "Ship the release notes by noon.";
/** When the sessions report in, and so when their mailbox tokens were issued. */
const REPORTED_AT = 10_000;
const HOUR = 3_600_000;

type Session = {
  readonly retry: (options: PostOptions) => Promise<Answer>;
  readonly position: string;
  readonly token: string;
  readonly mailboxToken: string;
};

/** Ada applies the team; the lead and the worker each report in once. */
async function staffed(): Promise<{ readonly lead: Session; readonly worker: Session }> {
  const applied = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: "apply", topology: "build", baseVersion: 0, document: TEAM },
        ADA,
      ),
    ),
  );
  const id = (key: string) => {
    const found = applied.positions.find((position) => position.key === key);
    if (found === undefined) throw new Error(`No position ${key}`);
    return found.id;
  };
  return {
    lead: await reportIn(id("payments/lead"), "lead-1"),
    worker: await reportIn(id("payments/worker"), "worker-1"),
  };
}

/** Issues a code for `position` and reports in with it, under command ids made from `name`. */
async function reportIn(position: string, name: string): Promise<Session> {
  const issued = issuedEnrolmentCodeAnswer.parse(
    resultOf(
      await world.post("issue_enrolment_code", { commandId: `issue-${name}`, topology: "build", position }, ADA),
    ),
  );
  const retry = (options: PostOptions) =>
    world.post("report_in", { commandId: `report-${name}`, code: issued.code }, { now: REPORTED_AT, ...options });
  const reported = reportedInAnswer.parse(resultOf(await retry({})));
  return { position, token: reported.token, mailboxToken: reported.mailboxToken.text, retry };
}

const as = (token: string): PostOptions => ({ authorization: `Bearer ${token}` });

function send(from: PostOptions, to: object, body: object = {}): Promise<Answer> {
  return world.post("send", { commandId: "send", topology: "build", to, kind: "direct", body: BODY, ...body }, from);
}

const toPosition = (position: string) => ({ kind: "position", position });
const TO_OWNERS = { kind: "person_role", role: "owner" } as const;

function receive(from: PostOptions, body: object = {}): Promise<Answer> {
  return world.post("receive", { topology: "build", after: 0, ...body }, from);
}

function fetchMail(from: PostOptions, delivery: string): Promise<Answer> {
  return world.post("fetch", { topology: "build", delivery }, from);
}

function ackReceipt(from: PostOptions, delivery: string, commandId = "receipt"): Promise<Answer> {
  return world.post("ack_receipt", { commandId, topology: "build", delivery }, from);
}

/** A processing ack with no outcome, which the route takes, or with the one a CLI names: `finished` from #296 on, any of the three before. */
function ackProcessing(from: PostOptions, delivery: string, commandId = "processing", ...outcome: [string?]) {
  const [named] = outcome;
  const body = { commandId, topology: "build", delivery, ...(named === undefined ? {} : { outcome: named }) };
  return world.post("ack_processing", body, from);
}

function refusal(answer: Answer): { readonly status: number; readonly error: unknown } {
  const body = answer.body;
  if (typeof body !== "object" || body === null || !("error" in body)) {
    throw new Error(`Expected a refusal, got ${answer.status} ${JSON.stringify(body)}`);
  }
  return { status: answer.status, error: body.error };
}

/** The one delivery a send made. */
function onlyDelivery(answer: Answer): string {
  const { deliveries } = sentAnswer.parse(resultOf(answer));
  const [delivery, ...rest] = deliveries;
  if (delivery === undefined || rest.length > 0) throw new Error(`Expected one delivery, got ${deliveries.length}`);
  return delivery;
}

describe("other recipients on waiting and unacknowledged mail", () => {
  it("gives only a positive count and only to requests that opt in", async () => {
    const { worker } = await staffed();
    const team = sentAnswer.parse(
      resultOf(
        await send(
          { ...ADA, headers: { [SESSIONS_HEADER]: SESSIONS_READS } },
          { kind: "team", team: "payments" },
          { kind: "inform" },
        ),
      ),
    );
    expect(team.deliveries).toHaveLength(2);
    const single = onlyDelivery(await send(ADA, toPosition(worker.position), { commandId: "single" }));
    const current = { headers: { [MULTICAST_HEADER]: MULTICAST_READS } };
    const ignored = { headers: { [MULTICAST_HEADER]: "ignores" } };
    const {
      notices: [shared, alone],
      next,
    } = receivedAnswer.parse(resultOf(await receive(as(worker.token))));
    if (!shared || !alone) throw new Error("Expected both notices");
    expect(shared.message).toBe(team.message);
    expect(alone.delivery).toBe(single);
    const first = { delivery: shared.delivery, message: shared.message, cursor: shared.cursor };
    const second = { delivery: single, message: alone.message, cursor: alone.cursor };
    const page = { notices: [first, second], next, more: false };
    const counted = { ...page, notices: [{ ...first, otherRecipients: 1 }, second] };
    const unacked = async (options: PostOptions) =>
      resultOf(
        await world.post(
          "list_unacked",
          { topology: "build", after: 0, through: next },
          { ...as(worker.mailboxToken), ...options },
        ),
      );
    for (const options of [{}, ignored]) {
      expect(resultOf(await receive({ ...as(worker.token), ...options }))).toEqual({ notices: page.notices, next });
      expect(resultOf(await worker.retry(options))).toHaveProperty("mail", page);
      expect(await unacked(options)).toEqual(page);
    }
    expect(resultOf(await worker.retry(current))).toHaveProperty("mail", counted);
    expect(await unacked(current)).toEqual(counted);
  });
});

describe("a lead directs the worker, who receives, fetches and acks it", () => {
  it("answers each route with what its operation returns", async () => {
    const { lead, worker } = await staffed();

    const sent = sentAnswer.parse(resultOf(await send(as(lead.token), toPosition(worker.position))));
    expect(sent.deliveries).toHaveLength(1);
    expect(world.host.notify.sent).toEqual([worker.position]);
    const [delivery] = sent.deliveries;
    if (delivery === undefined) throw new Error("No delivery");

    const received = receivedAnswer.parse(resultOf(await receive(as(worker.token))));
    expect(received).toEqual({
      notices: [{ delivery, message: sent.message, cursor: expect.any(Number) }],
      next: received.notices[0]?.cursor,
    });

    expect(fetchedAnswer.parse(resultOf(await fetchMail(as(worker.token), delivery)))).toEqual({
      kind: "direct",
      sender: { kind: "position", position: lead.position, generation: 1 },
      stamp: {
        actedAs: "position",
        topology: "build",
        topologyVersion: 1,
        membership: { role: "lead", team: "payments" },
        grantKind: "direct",
      },
      body: BODY,
    });
    expect(ackedAnswer.parse(resultOf(await ackReceipt(as(worker.token), delivery)))).toEqual({});
    expect(ackedAnswer.parse(resultOf(await ackProcessing(as(worker.token), delivery)))).toEqual({});

    const acks = (await world.log()).filter(
      (event) => event.type === "ReceiptAcked" || event.type === "ProcessingAcked",
    );
    expect(acks.map(({ type, assertedBy, payload }) => ({ type, assertedBy, payload }))).toEqual([
      { type: "ReceiptAcked", assertedBy: { kind: "position", id: worker.position }, payload: { generation: 1 } },
      {
        type: "ProcessingAcked",
        assertedBy: { kind: "position", id: worker.position },
        payload: { generation: 1 },
      },
    ]);
  });

  it("answers a send with the message and its deliveries, and no recipient", async () => {
    const { lead, worker } = await staffed();

    const answer = z
      .record(z.string(), z.unknown())
      .parse(resultOf(await send(as(lead.token), toPosition(worker.position))));

    expect(Object.keys(answer).sort()).toEqual(["deliveries", "message"]);
  });

  it("answers a fetch with the reference the message carries", async () => {
    const { lead, worker } = await staffed();
    const delivery = onlyDelivery(
      await send(as(lead.token), toPosition(worker.position), { reference: "https://example.com/pulls/7" }),
    );

    expect(fetchedAnswer.parse(resultOf(await fetchMail(as(worker.token), delivery))).reference).toBe(
      "https://example.com/pulls/7",
    );
  });

  it("issues a mailbox token to a session, valid for an hour from the call, which receive takes", async () => {
    const { worker } = await staffed();

    const issued = issuedMailboxTokenAnswer.parse(
      resultOf(await world.post("issue_mailbox_token", {}, { ...as(worker.token), now: 50_000 })),
    );

    expect(issued.validUntil).toBe(50_000 + HOUR);
    expect((await receive({ ...as(issued.text), now: 50_000 + HOUR })).status).toBe(200);
    expect(refusal(await receive({ ...as(issued.text), now: 50_001 + HOUR })).error).toEqual({
      code: "mailbox_token_invalid",
    });
  });

  it("refuses to issue a mailbox token to a person", async () => {
    await staffed();

    expect(refusal(await world.post("issue_mailbox_token", {}, ADA))).toEqual({
      status: 403,
      error: { code: "caller_not_allowed" },
    });
  });
});

/** The answer to a fetch as a CLI up to 0.5.0 reads it: strictly, with no sender's key. */
const RELEASED_FETCHED = z.strictObject({
  kind: z.string(),
  sender: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("position"), position: z.string(), generation: z.int() }),
    z.strictObject({ kind: z.literal("person"), person: z.string() }),
  ]),
  stamp: z.discriminatedUnion("actedAs", [
    z.strictObject({
      actedAs: z.literal("position"),
      topology: z.string(),
      topologyVersion: z.int(),
      membership: z.strictObject({ role: z.string(), team: z.string() }),
      grantKind: z.string(),
    }),
    z.strictObject({
      actedAs: z.literal("person"),
      topology: z.string(),
      topologyVersion: z.int(),
      person: z.string(),
      role: z.string(),
      grantKind: z.string(),
    }),
  ]),
  reference: z.string().exactOptional(),
  body: z.string(),
});

const readsNames = (from: PostOptions): PostOptions => ({ ...from, headers: { [NAMES_HEADER]: NAMES_READS } });

describe("the sender's name in a fetch", () => {
  it("is the sending position's key, for a request that reads names", async () => {
    const { lead, worker } = await staffed();
    const delivery = onlyDelivery(await send(as(lead.token), toPosition(worker.position)));

    expect(fetchedAnswer.parse(resultOf(await fetchMail(readsNames(as(worker.token)), delivery))).sender).toEqual({
      kind: "position",
      position: lead.position,
      generation: 1,
      key: "payments/lead",
    });
  });

  it("is left out of the answer to a request that does not read names, which a CLI up to 0.5.0 reads", async () => {
    const { lead, worker } = await staffed();
    const delivery = onlyDelivery(await send(as(lead.token), toPosition(worker.position)));

    const released = RELEASED_FETCHED.parse(resultOf(await fetchMail(as(worker.token), delivery)));

    expect(released.sender).toEqual({ kind: "position", position: lead.position, generation: 1 });
  });

  it("is given to a request with another value of the header as to one without it", async () => {
    const { lead, worker } = await staffed();
    const delivery = onlyDelivery(await send(as(lead.token), toPosition(worker.position)));
    const other = { ...as(worker.token), headers: { [NAMES_HEADER]: "ignores" } };

    expect(RELEASED_FETCHED.parse(resultOf(await fetchMail(other, delivery))).sender).not.toHaveProperty("key");
  });

  it("is nothing more for a person, whose id is the name a person's mail gives", async () => {
    const { worker } = await staffed();
    const delivery = onlyDelivery(await send(ADA, toPosition(worker.position), { commandId: "from-ada" }));

    expect(fetchedAnswer.parse(resultOf(await fetchMail(readsNames(as(worker.token)), delivery))).sender).toEqual({
      kind: "person",
      person: "ada",
    });
  });

  it("is still the key once an apply has removed the sending position", async () => {
    const { lead, worker } = await staffed();
    const delivery = onlyDelivery(await send(as(lead.token), toPosition(worker.position)));
    const removed = { topology: "build", teams: { payments: { worker: { role: "worker" } } } };
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: "remove-lead", topology: "build", baseVersion: 1, document: removed },
        ADA,
      ),
    );

    expect(fetchedAnswer.parse(resultOf(await fetchMail(readsNames(as(worker.token)), delivery))).sender).toMatchObject(
      { key: "payments/lead" },
    );
  });
});

describe("which tokens each route takes", () => {
  type Ask = (from: PostOptions, delivery: string) => Promise<Answer>;
  const ROUTES: readonly (readonly [string, Ask])[] = [
    ["send", (from) => send(from, TO_OWNERS, { commandId: "any", kind: "inform" })],
    ["fetch", (from, delivery) => fetchMail(from, delivery)],
    ["ack_receipt", (from, delivery) => ackReceipt(from, delivery, "any")],
    [
      "ack_processing",
      async (from, delivery) => {
        await ackReceipt(from, delivery, "before");
        return ackProcessing(from, delivery, "any");
      },
    ],
    ["issue_mailbox_token", (from) => world.post("issue_mailbox_token", {}, from)],
  ];
  const RECEIVE: readonly [string, Ask] = ["receive", (from) => receive(from)];

  it.each([...ROUTES, RECEIVE])("%s takes a session token", async (_route, ask) => {
    const { lead, worker } = await staffed();
    const delivery = onlyDelivery(await send(as(lead.token), toPosition(worker.position)));
    resultOf(await fetchMail(as(worker.token), delivery));

    expect((await ask(as(worker.token), delivery)).status).toBe(200);
  });

  it("receive takes a mailbox token, and receives as the session it was issued to", async () => {
    const { lead, worker } = await staffed();
    const delivery = onlyDelivery(await send(as(lead.token), toPosition(worker.position)));

    const received = receivedAnswer.parse(resultOf(await receive(as(worker.mailboxToken))));

    expect(received.notices.map((notice) => notice.delivery)).toEqual([delivery]);
    const handovers = (await world.log()).filter((event) => event.type === "DeliveryHandedOver");
    expect(handovers.at(-1)?.payload).toEqual({ route: "receive", generation: 1 });
  });

  it.each(ROUTES)("%s refuses a mailbox token as session_token_invalid, and stores nothing", async (_route, ask) => {
    const { lead, worker } = await staffed();
    const delivery = onlyDelivery(await send(as(lead.token), toPosition(worker.position)));
    resultOf(await fetchMail(as(worker.token), delivery));
    const log = await world.log();

    expect(refusal(await ask(as(worker.mailboxToken), delivery))).toEqual({
      status: 401,
      error: { code: "session_token_invalid" },
    });
    expect(await world.log()).toEqual(log);
  });

  it("refuses a mailbox token whose code does not check as mailbox_token_invalid, not as a session token", async () => {
    const { worker } = await staffed();

    expect(refusal(await receive(as(`${worker.mailboxToken.slice(0, -1)}0`)))).toEqual({
      status: 401,
      error: { code: "mailbox_token_invalid" },
    });
    expect(refusal(await receive(as(`${worker.token.slice(0, -1)}0`)))).toEqual({
      status: 401,
      error: { code: "session_token_invalid" },
    });
  });

  it("checks a mailbox token at the call's time: valid at its last instant, refused a millisecond after", async () => {
    const { worker } = await staffed();

    expect((await receive({ ...as(worker.mailboxToken), now: REPORTED_AT + HOUR })).status).toBe(200);
    expect(refusal(await receive({ ...as(worker.mailboxToken), now: REPORTED_AT + HOUR + 1 })).error).toEqual({
      code: "mailbox_token_invalid",
    });
  });

  it("does not ask identity for a request with a mailbox token", async () => {
    const { worker } = await staffed();
    const asked = world.host.identity.asked;

    await receive(as(worker.mailboxToken));

    expect(world.host.identity.asked).toBe(asked);
  });
});

describe("a replaced session", () => {
  /** The worker reports in a second time, so its first session's tokens name an earlier generation. */
  async function replaced(): Promise<{ readonly first: Session; readonly lead: Session; readonly delivery: string }> {
    const { lead, worker } = await staffed();
    const delivery = onlyDelivery(await send(as(lead.token), toPosition(worker.position)));
    await reportIn(worker.position, "worker-2");
    return { first: worker, lead, delivery };
  }

  it.each([
    ["send", (from: PostOptions) => send(from, TO_OWNERS, { commandId: "late", kind: "inform" })],
    ["receive", (from: PostOptions) => receive(from)],
    ["fetch", (from: PostOptions, delivery: string) => fetchMail(from, delivery)],
    ["ack_receipt", (from: PostOptions, delivery: string) => ackReceipt(from, delivery, "late")],
    ["ack_processing", (from: PostOptions, delivery: string) => ackProcessing(from, delivery, "late")],
    ["issue_mailbox_token", (from: PostOptions) => world.post("issue_mailbox_token", {}, from)],
  ] as const)("is told to stop on %s, with session_replaced", async (_route, ask) => {
    const { first, delivery } = await replaced();

    expect(refusal(await ask(as(first.token), delivery))).toEqual({
      status: 401,
      error: { code: "session_replaced", stop: true },
    });
  });

  it("is told to stop when its listener receives with its mailbox token", async () => {
    const { first } = await replaced();

    expect(refusal(await receive(as(first.mailboxToken)))).toEqual({
      status: 401,
      error: { code: "session_replaced", stop: true },
    });
  });

  it("marks each of the three codes that mean a later session holds the position with stop, and only those", async () => {
    const codes = ["session_replaced", "mailbox_session_not_current", "message_sender_not_current"] as const;
    const others = ["mailbox_unknown", "session_token_invalid", "mailbox_token_invalid"] as const;
    const answers: Record<string, unknown> = {};
    for (const code of [...codes, ...others]) {
      const answer = await world.serveRoutes(
        ({ route, caller, result }: RouteModules) => ({
          routes: {
            refuse: route.route({
              caller: caller.CREDENTIAL_IN_BODY,
              input: z.strictObject({}),
              run: (): Promise<Result<JsonObject, { readonly code: typeof code }>> =>
                Promise.resolve(result.err({ code })),
              answer: (value) => value,
            }),
          },
          drainingSession: { refuse: "reads_no_token" },
        }),
        () =>
          new Request("https://workspace.example.org/v1/refuse", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
          }),
      );
      answers[code] = refusal(answer);
    }

    expect(answers).toEqual({
      session_replaced: { status: 401, error: { code: "session_replaced", stop: true } },
      mailbox_session_not_current: { status: 401, error: { code: "mailbox_session_not_current", stop: true } },
      message_sender_not_current: { status: 401, error: { code: "message_sender_not_current", stop: true } },
      mailbox_unknown: { status: 404, error: { code: "mailbox_unknown" } },
      session_token_invalid: { status: 401, error: { code: "session_token_invalid" } },
      mailbox_token_invalid: { status: 401, error: { code: "mailbox_token_invalid" } },
    });
  });
});

describe("a person's mailbox", () => {
  it("lets a person the host identifies send, receive, fetch and ack their own mail", async () => {
    const { worker } = await staffed();
    const sent = sentAnswer.parse(
      resultOf(await send(as(worker.token), TO_OWNERS, { kind: "inform", body: "Blocked: needs a person." })),
    );
    const [delivery] = sent.deliveries;
    if (delivery === undefined) throw new Error("No delivery");

    const received = receivedAnswer.parse(resultOf(await receive(ADA)));
    expect(received.notices.map((notice) => notice.delivery)).toEqual([delivery]);
    expect(fetchedAnswer.parse(resultOf(await fetchMail(ADA, delivery)))).toMatchObject({
      kind: "inform",
      sender: { kind: "position", position: worker.position, generation: 1 },
      body: "Blocked: needs a person.",
    });
    expect(resultOf(await ackReceipt(ADA, delivery))).toEqual({});
    expect(resultOf(await ackProcessing(ADA, delivery))).toEqual({});

    const reply = sentAnswer.parse(resultOf(await send(ADA, toPosition(worker.position), { commandId: "reply" })));
    expect(reply.deliveries).toHaveLength(1);
    expect(fetchedAnswer.parse(resultOf(await fetchMail(as(worker.token), reply.deliveries[0] ?? ""))).sender).toEqual({
      kind: "person",
      person: "ada",
    });
  });

  it("does not show one person another's mail", async () => {
    const { worker } = await staffed();
    const delivery = onlyDelivery(await send(as(worker.token), TO_OWNERS, { kind: "inform" }));

    expect(refusal(await fetchMail(BEA, delivery)).error).toEqual({ code: "mailbox_unknown" });
    expect(refusal(await receive(BEA))).toEqual({ status: 404, error: { code: "mailbox_unknown" } });
  });

  it("refuses a request with no caller before anything is read", async () => {
    await staffed();

    for (const answer of [await receive({}), await fetchMail({}, "id-9"), await ackReceipt({}, "id-9")]) {
      expect(refusal(answer)).toEqual({ status: 401, error: { code: "caller_unidentified" } });
    }
  });
});

describe("the wait", () => {
  it("tells the host to hold an empty receive for the session's position, as long as it asked", async () => {
    const { worker } = await staffed();

    const answer = await receive(as(worker.token), { wait: RECEIVE_WAIT_MAX });

    expect(receivedAnswer.parse(resultOf(answer))).toEqual({ notices: [], next: 0 });
    expect(answer.wait).toEqual({ position: worker.position, longest: 300_000 });
  });

  it("refuses a wait one millisecond past five minutes", async () => {
    const { worker } = await staffed();

    expect(refusal(await receive(as(worker.token), { wait: RECEIVE_WAIT_MAX + 1 }))).toEqual({
      status: 400,
      error: { code: "request_invalid", path: ["wait"] },
    });
  });

  it.each([[-1], [1.5], ["5"], [null]])("refuses a wait of %j", async (wait) => {
    const { worker } = await staffed();

    expect(refusal(await receive(as(worker.token), { wait })).error).toEqual({
      code: "request_invalid",
      path: ["wait"],
    });
  });

  it("gives no wait when none is asked, for a wait of 0, or when there is mail", async () => {
    const { lead, worker } = await staffed();

    expect((await receive(as(worker.token))).wait).toBeUndefined();
    expect((await receive(as(worker.token), { wait: 0 })).wait).toBeUndefined();
    expect((await receive(as(worker.token), { wait: 1 })).wait).toEqual({ position: worker.position, longest: 1 });
    await send(as(lead.token), toPosition(worker.position));
    expect((await receive(as(worker.token), { wait: 1_000 })).wait).toBeUndefined();
  });

  it("gives no wait for a refusal", async () => {
    const { worker } = await staffed();

    const answer = await receive(as(worker.token), { topology: "other", wait: 1_000 });

    expect(refusal(answer).error).toEqual({ code: "mailbox_unknown" });
    expect(answer.wait).toBeUndefined();
  });

  it("answers a person's request to wait at once, with no wait: a person is never notified", async () => {
    await staffed();

    const answer = await receive(ADA, { wait: 1_000 });

    expect(receivedAnswer.parse(resultOf(answer))).toEqual({ notices: [], next: 0 });
    expect(answer.wait).toBeUndefined();
  });

  it("holds a listener no longer than its mailbox token is valid", async () => {
    const { worker } = await staffed();
    const lastInstant = REPORTED_AT + HOUR;

    expect((await receive({ ...as(worker.mailboxToken), now: lastInstant - 1_000 }, { wait: 300_000 })).wait).toEqual({
      position: worker.position,
      longest: 1_000,
    });
    expect((await receive({ ...as(worker.mailboxToken), now: lastInstant }, { wait: 300_000 })).wait).toBeUndefined();
    expect((await receive({ ...as(worker.mailboxToken), now: lastInstant - 300_001 }, { wait: 300_000 })).wait).toEqual(
      { position: worker.position, longest: 300_000 },
    );
  });

  it("is held by the host and answered when the send's notice comes, each ask through the boundary", async () => {
    const { lead, worker } = await staffed();
    let asked = 0;
    let longest: number | undefined;
    const held = world.receiveHeld(
      { topology: "build", after: 0, wait: RECEIVE_WAIT_MAX },
      {
        ...as(worker.mailboxToken),
        limit: (given) => {
          longest = given;
          return new Promise(() => {});
        },
        answered: (ask) => {
          asked = ask;
        },
      },
    );
    // The first ask told the host the position; the second, with the hold taken, found nothing too.
    await expect.poll(() => asked).toBe(2);
    expect(longest).toBe(RECEIVE_WAIT_MAX);

    const delivery = onlyDelivery(await send(as(lead.token), toPosition(worker.position)));

    const answer = await held;
    expect(receivedAnswer.parse(resultOf(answer)).notices.map((notice) => notice.delivery)).toEqual([delivery]);
    expect(answer.wait).toBeUndefined();
    expect(asked).toBe(3);
  });

  it("is not answered by a notice for another mailbox, and ends with nothing at its limit", async () => {
    const { lead, worker } = await staffed();
    let endLimit = (): void => {};
    let asked = 0;
    const held = world.receiveHeld(
      { topology: "build", after: 0, wait: 1_000 },
      {
        ...as(worker.token),
        limit: () =>
          new Promise<void>((resolve) => {
            endLimit = resolve;
          }),
        answered: (ask) => {
          asked = ask;
        },
      },
    );
    await expect.poll(() => asked).toBe(2);

    await send(as(worker.token), toPosition(lead.position), { kind: "inform" });
    endLimit();

    expect(receivedAnswer.parse(resultOf(await held))).toEqual({ notices: [], next: 0 });
    // A last ask at the limit, as a host serves one, which still finds nothing for this mailbox.
    expect(asked).toBe(3);
    expect((await world.log()).filter((event) => event.type === "DeliveryHandedOver")).toEqual([]);
  });
});

describe("the receive cursor", () => {
  it.each([[-1], [1.5], ["0"], [null], [2 ** 53]])("refuses a cursor of %j at the boundary", async (after) => {
    const { worker } = await staffed();

    expect(refusal(await receive(as(worker.token), { after }))).toEqual({
      status: 400,
      error: { code: "request_invalid", path: ["after"] },
    });
  });

  it("refuses a missing cursor", async () => {
    const { worker } = await staffed();

    expect(refusal(await world.post("receive", { topology: "build" }, as(worker.token))).error).toEqual({
      code: "request_invalid",
      path: ["after"],
    });
  });

  it("takes the largest cursor a number holds exactly", async () => {
    const { worker } = await staffed();

    expect(receivedAnswer.parse(resultOf(await receive(as(worker.token), { after: Number.MAX_SAFE_INTEGER })))).toEqual(
      {
        notices: [],
        next: Number.MAX_SAFE_INTEGER,
      },
    );
  });

  it("offers no limit: a receive's page is the inbox's", async () => {
    const { worker } = await staffed();

    expect(refusal(await receive(as(worker.token), { limit: 1 })).error).toEqual({
      code: "request_invalid",
      path: ["limit"],
    });
  });

  it("receives from the cursor the last receive returned", async () => {
    const { lead, worker } = await staffed();
    const first = onlyDelivery(await send(as(lead.token), toPosition(worker.position), { commandId: "one" }));
    const { next } = receivedAnswer.parse(resultOf(await receive(as(worker.token))));
    const second = onlyDelivery(await send(as(lead.token), toPosition(worker.position), { commandId: "two" }));

    const later = receivedAnswer.parse(resultOf(await receive(as(worker.token), { after: next })));

    expect(first).not.toBe(second);
    expect(later.notices.map((notice) => notice.delivery)).toEqual([second]);
  });
});

describe("a send to one session of a position (#360)", () => {
  const toSession = (position: string, generation: number) => ({ kind: "session", position, generation });

  it("is received by that session, and notifies its position", async () => {
    const { lead, worker } = await staffed();

    const delivery = onlyDelivery(await send(as(lead.token), toSession(worker.position, 1)));

    expect(world.host.notify.sent).toEqual([worker.position]);
    const received = receivedAnswer.parse(resultOf(await receive(as(worker.token))));
    expect(received.notices.map((notice) => notice.delivery)).toEqual([delivery]);
  });

  it("is refused with 409 once a later session holds the position, and stores no message", async () => {
    const { lead, worker } = await staffed();
    await reportIn(worker.position, "worker-2");
    const before = (await world.log()).length;

    expect(refusal(await send(as(lead.token), toSession(worker.position, 1)))).toEqual({
      status: 409,
      error: { code: "message_recipient_session_not_current" },
    });
    expect(await world.log()).toHaveLength(before);
    expect(world.host.notify.sent).toEqual([]);
  });

  const readsSessions = (from: PostOptions): PostOptions => ({
    ...from,
    headers: { [SESSIONS_HEADER]: SESSIONS_READS },
  });

  it("is fetched as for that session, by a request that reads such mail", async () => {
    const { lead, worker } = await staffed();
    const delivery = onlyDelivery(await send(as(lead.token), toSession(worker.position, 1)));

    const fetched = fetchedAnswer.parse(resultOf(await fetchMail(readsSessions(as(worker.token)), delivery)));

    expect(fetched.to).toEqual({ kind: "session", generation: 1 });
  });

  it("is fetched as the position's mail by a request that does not read it, which a CLI up to 0.5.0 reads", async () => {
    const { lead, worker } = await staffed();
    const delivery = onlyDelivery(await send(as(lead.token), toSession(worker.position, 1)));
    const other = { ...as(worker.token), headers: { [SESSIONS_HEADER]: "ignores" } };

    for (const from of [as(worker.token), other]) {
      expect(RELEASED_FETCHED.parse(resultOf(await fetchMail(from, delivery)))).toMatchObject({ body: BODY });
    }
  });

  it("is told apart from the position's mail, which a fetch that reads such mail gives as before", async () => {
    const { lead, worker } = await staffed();
    const delivery = onlyDelivery(await send(as(lead.token), toPosition(worker.position)));

    const fetched = fetchedAnswer.parse(resultOf(await fetchMail(readsSessions(as(worker.token)), delivery)));

    expect(Object.hasOwn(fetched, "to")).toBe(false);
  });

  it("is listed to its sender under the position, with the session's generation beside it", async () => {
    const { lead, worker } = await staffed();
    const forSession = onlyDelivery(await send(as(lead.token), toSession(worker.position, 1)));
    const forPosition = onlyDelivery(
      await send(as(lead.token), toPosition(worker.position), { commandId: "to-position" }),
    );

    const listed = listedSentAnswer.parse(
      resultOf(await world.post("list_sent", { topology: "build" }, as(lead.token))),
    );
    const recipientOf = (delivery: string) => listed.sent.find((each) => each.delivery === delivery)?.recipient;

    expect(recipientOf(forSession)).toEqual({ kind: "position", position: worker.position, generation: 1 });
    expect(recipientOf(forPosition)).toEqual({ kind: "position", position: worker.position });
  });

  it("comes back to its sender once a later session holds the position, with whether the session had taken it", async () => {
    const { lead, worker } = await staffed();
    const taken = onlyDelivery(await send(as(lead.token), toSession(worker.position, 1), { commandId: "taken" }));
    const untaken = onlyDelivery(await send(as(lead.token), toSession(worker.position, 1), { commandId: "untaken" }));
    resultOf(await fetchMail(as(worker.token), taken));
    resultOf(await ackReceipt(as(worker.token), taken));
    await reportIn(worker.position, "worker-2");
    await world.core(
      (core, host, context) =>
        core.runDue(host, {
          context,
          passedOver: (passed) => {
            throw new Error(`A mark was passed over: ${JSON.stringify(passed)}`);
          },
        }),
      REPORTED_AT,
    );
    const fetchReturn = (from: PostOptions, delivery: string) =>
      world.post("fetch_return", { topology: "build", delivery }, from);

    for (const [delivery, wasTaken] of [
      [taken, true],
      [untaken, false],
    ] as const) {
      const read = fetchedReturnAnswer.parse(resultOf(await fetchReturn(readsSessions(as(lead.token)), delivery)));
      expect(read).toMatchObject({ reason: "session_replaced", generation: 1, taken: wasTaken });
      const passed = fetchedReturnAnswer.parse(resultOf(await fetchReturn(as(lead.token), delivery)));
      expect(passed).toMatchObject({ reason: "session_replaced" });
      expect(Object.hasOwn(passed, "generation") || Object.hasOwn(passed, "taken")).toBe(false);
    }
  });
});

describe("refusals", () => {
  it("passes a send's refusals through with their statuses", async () => {
    const { lead, worker } = await staffed();
    const from = as(worker.token);

    expect(refusal(await send(from, toPosition(lead.position)))).toEqual({
      status: 403,
      error: { code: "send_not_authorised", grantKind: "direct" },
    });
    expect(refusal(await send(from, toPosition("nowhere"), { commandId: "nowhere", kind: "inform" }))).toEqual({
      status: 404,
      error: { code: "message_recipient_unknown" },
    });
    expect(
      refusal(await send(from, toPosition(lead.position), { commandId: "other", topology: "other", kind: "inform" })),
    ).toEqual({
      status: 404,
      error: { code: "message_sender_unknown" },
    });
    expect(
      refusal(await send(from, toPosition(lead.position), { commandId: "empty", kind: "inform", body: "" })),
    ).toEqual({ status: 422, error: { code: "message_body_empty" } });
    expect(
      refusal(
        await send(from, toPosition(lead.position), { commandId: "large", kind: "inform", body: "x".repeat(65_537) }),
      ),
    ).toEqual({ status: 413, error: { code: "message_body_too_large" } });
    expect(
      refusal(await send(from, toPosition(lead.position), { commandId: "surrogate", kind: "inform", body: "\ud800" })),
    ).toEqual({
      status: 422,
      error: { code: "message_body_invalid" },
    });
    expect(
      refusal(
        await send(from, toPosition(lead.position), { commandId: "reference", kind: "inform", reference: "not a uri" }),
      ),
    ).toEqual({
      status: 422,
      error: { code: "message_reference_invalid" },
    });
  });

  it("refuses a send's request that does not parse, saying where", async () => {
    const { lead, worker } = await staffed();
    const from = as(lead.token);

    for (const [body, path] of [
      [{ kind: "shout" }, ["kind"]],
      [{ body: 7 }, ["body"]],
      [{ to: { kind: "position" } }, ["to", "position"]],
      [{ to: { kind: "person_role", role: "lead" } }, ["to", "role"]],
      [{ to: { kind: "session", position: "position-1" } }, ["to", "generation"]],
      [{ to: { kind: "session", position: "position-1", generation: 0 } }, ["to", "generation"]],
      [{ to: { kind: "session", position: "position-1", generation: "1" } }, ["to", "generation"]],
      [{ to: { kind: "session", position: "position-1", generation: 1.5 } }, ["to", "generation"]],
      [{ reference: 7 }, ["reference"]],
      [{ commandId: "" }, ["commandId"]],
    ] as const) {
      expect(refusal(await send(from, toPosition(worker.position), body)).error).toEqual({
        code: "request_invalid",
        path,
      });
    }
  });

  it("answers fetching mail that is not the caller's, or none, as delivery_unknown", async () => {
    const { lead, worker } = await staffed();
    const delivery = onlyDelivery(await send(as(lead.token), toPosition(worker.position)));

    expect(refusal(await fetchMail(as(lead.token), delivery))).toEqual({
      status: 404,
      error: { code: "delivery_unknown" },
    });
    expect(refusal(await fetchMail(as(worker.token), "never-sent")).error).toEqual({ code: "delivery_unknown" });
    expect(refusal(await fetchMail(as(worker.token), "not an id")).error).toEqual({
      code: "request_invalid",
      path: ["delivery"],
    });
  });

  it("answers the acks' refusals with 409", async () => {
    const { lead, worker } = await staffed();
    const delivery = onlyDelivery(await send(as(lead.token), toPosition(worker.position)));
    const from = as(worker.token);

    expect(refusal(await ackReceipt(from, delivery, "early"))).toEqual({
      status: 409,
      error: { code: "delivery_not_handed_over" },
    });
    expect(refusal(await ackProcessing(from, delivery, "early"))).toEqual({
      status: 409,
      error: { code: "delivery_receipt_not_acked" },
    });
    resultOf(await fetchMail(from, delivery));
    resultOf(await ackReceipt(from, delivery, "receipt"));
    expect(refusal(await ackReceipt(from, delivery, "again"))).toEqual({
      status: 409,
      error: { code: "delivery_receipt_already_acked" },
    });
    resultOf(await ackProcessing(from, delivery, "processing"));
    expect(refusal(await ackProcessing(from, delivery, "twice"))).toEqual({
      status: 409,
      error: { code: "delivery_processing_already_acked" },
    });
    expect(refusal(await ackProcessing(from, delivery, "bad", "done")).error).toEqual({
      code: "request_invalid",
      path: ["outcome"],
    });
  });
});

describe("command ids", () => {
  it("gives a retried send its first answer, appends nothing, and notifies again", async () => {
    const { lead, worker } = await staffed();
    const first = await send(as(lead.token), toPosition(worker.position));
    const log = await world.log();

    const changed = await send(as(lead.token), toPosition(worker.position), { body: "Something else." });
    expect(refusal(changed)).toEqual({ status: 409, error: { code: "send_request_changed" } });
    const retry = await send(as(lead.token), toPosition(worker.position));

    expect(retry.body).toEqual(first.body);
    expect(await world.log()).toEqual(log);
    expect(world.host.notify.sent).toEqual([worker.position, worker.position]);
  });

  it("commits one message and one delivery for two simultaneous sends on the same host", async () => {
    const { lead, worker } = await staffed();
    const before = await world.log();
    const [one, two] = await world.core((loaded, host, context) => {
      const command = {
        commandId: made(commandId("twice")),
        topology: made(topologyName("build")),
        sender: { kind: "position", position: made(positionId(lead.position)), generation: 1 },
        to: { kind: "position", position: made(positionId(worker.position)) },
        kind: "direct",
        body: BODY,
      } as const;
      return Promise.all([
        loaded.sendMessage(host, { command, context }),
        loaded.sendMessage(host, { command, context }),
      ]);
    });
    expect(one.ok).toBe(true);
    expect(two).toEqual(one);
    expect((await world.log()).slice(before.length).map((event) => event.type)).toEqual([
      "MessageStored",
      "DeliveryCreated",
    ]);
  });

  it("gives a later session of the same position, retrying a send, the first answer", async () => {
    const { lead, worker } = await staffed();
    const first = await send(as(lead.token), toPosition(worker.position));
    const later = await reportIn(lead.position, "lead-2");
    const log = await world.log();

    const retry = await send(as(later.token), toPosition(worker.position));

    expect(retry.body).toEqual(first.body);
    expect(await world.log()).toEqual(log);
  });

  it("tells a later session retrying a send that an earlier session's replacement refused, without telling it to stop", async () => {
    const { lead, worker } = await staffed();
    const later = await reportIn(lead.position, "lead-2");
    // The first session's send, under the id the boundary stores for "send", refused: a later session held the position by then.
    const stored = await storedCommandId({
      operation: "send",
      owner: { kind: "position", id: lead.position },
      given: made(commandId("send")),
    });
    const refused = await world.core((loaded, host, context) =>
      loaded.sendMessage(host, {
        command: {
          commandId: stored,
          topology: made(topologyName("build")),
          sender: { kind: "position", position: made(positionId(lead.position)), generation: 1 },
          to: { kind: "position", position: made(positionId(worker.position)) },
          kind: "direct",
          body: BODY,
        },
        context,
      }),
    );
    expect(refused).toEqual({ ok: false, error: { code: "message_sender_not_current" } });

    expect(refusal(await send(as(later.token), toPosition(worker.position)))).toEqual({
      status: 409,
      error: { code: "message_sender_earlier_session" },
    });
  });

  it("keeps the same send id from another caller as a separate command", async () => {
    const { lead, worker } = await staffed();
    const fromLead = sentAnswer.parse(resultOf(await send(as(lead.token), toPosition(worker.position))));

    // Before, the operation threw here: the stored outcome was another sender's.
    const fromWorker = sentAnswer.parse(
      resultOf(await send(as(worker.token), toPosition(lead.position), { kind: "inform" })),
    );
    const fromAda = sentAnswer.parse(resultOf(await send(ADA, toPosition(worker.position))));

    expect(new Set([fromLead.message, fromWorker.message, fromAda.message]).size).toBe(3);
  });

  it("gives a retried ack its first answer, and appends nothing", async () => {
    const { lead, worker } = await staffed();
    const delivery = onlyDelivery(await send(as(lead.token), toPosition(worker.position)));
    resultOf(await fetchMail(as(worker.token), delivery));
    resultOf(await ackReceipt(as(worker.token), delivery));
    resultOf(await ackProcessing(as(worker.token), delivery));
    const log = await world.log();

    expect(resultOf(await ackReceipt(as(worker.token), delivery))).toEqual({});
    expect(resultOf(await ackProcessing(as(worker.token), delivery))).toEqual({});
    expect(await world.log()).toEqual(log);
  });

  it("gives a retried refused ack its first refusal", async () => {
    const { lead, worker } = await staffed();
    const delivery = onlyDelivery(await send(as(lead.token), toPosition(worker.position)));
    const first = await ackReceipt(as(worker.token), delivery);
    resultOf(await fetchMail(as(worker.token), delivery));

    // Handed over since, but the retry replays the stored refusal.
    expect((await ackReceipt(as(worker.token), delivery)).body).toEqual(first.body);
  });

  it("keeps one ack id reused for another delivery as a separate command", async () => {
    const { lead, worker } = await staffed();
    const one = onlyDelivery(await send(as(lead.token), toPosition(worker.position), { commandId: "one" }));
    const two = onlyDelivery(await send(as(lead.token), toPosition(worker.position), { commandId: "two" }));
    resultOf(await receive(as(worker.token)));

    // Before, the operation threw here: the stored outcome was for another delivery.
    expect(resultOf(await ackReceipt(as(worker.token), one, "same"))).toEqual({});
    expect(resultOf(await ackReceipt(as(worker.token), two, "same"))).toEqual({});
    resultOf(await ackProcessing(as(worker.token), one, "same"));
    expect(resultOf(await ackProcessing(as(worker.token), two, "same"))).toEqual({});
    const acks = (await world.log()).filter(
      (event) => event.type === "ReceiptAcked" || event.type === "ProcessingAcked",
    );
    expect(acks.map((event) => [event.type, event.stream.id])).toEqual([
      ["ReceiptAcked", one],
      ["ReceiptAcked", two],
      ["ProcessingAcked", one],
      ["ProcessingAcked", two],
    ]);
  });

  it("gives a processing ack retried with the outcome it named the first answer, and one named finished retried with none", async () => {
    const { lead, worker } = await staffed();
    const delivery = onlyDelivery(await send(as(lead.token), toPosition(worker.position)));
    const other = onlyDelivery(await send(as(lead.token), toPosition(worker.position), { commandId: "send-2" }));
    for (const each of [delivery, other]) {
      resultOf(await fetchMail(as(worker.token), each));
      resultOf(await ackReceipt(as(worker.token), each));
    }
    resultOf(await ackProcessing(as(worker.token), delivery, "blocked", "blocked"));
    resultOf(await ackProcessing(as(worker.token), other, "finished", "finished"));
    const [log, outcomes] = [await world.log(), await world.outcomeIds()];

    expect(resultOf(await ackProcessing(as(worker.token), delivery, "blocked", "blocked"))).toEqual({});
    expect(resultOf(await ackProcessing(as(worker.token), other, "finished"))).toEqual({});
    expect(await world.log()).toEqual(log);
    expect(await world.outcomeIds()).toEqual(outcomes);
  });

  // An ack's retry repeats what it first sent, so another outcome under the
  // same id comes only from a person typing it: judged afresh, as before
  // #296. Once the first ack was recorded it is refused, so no second ack is.
  it("refuses a processing ack id given again with another outcome once the first was recorded", async () => {
    const { lead, worker } = await staffed();
    const delivery = onlyDelivery(await send(as(lead.token), toPosition(worker.position)));
    resultOf(await fetchMail(as(worker.token), delivery));
    resultOf(await ackReceipt(as(worker.token), delivery));
    resultOf(await ackProcessing(as(worker.token), delivery, "same", "declined"));

    expect(refusal(await ackProcessing(as(worker.token), delivery, "same", "blocked"))).toEqual({
      status: 409,
      error: { code: "delivery_processing_already_acked" },
    });
  });

  // The first ack under the id was refused, so nothing was recorded, and the
  // same id with another outcome is judged afresh and recorded.
  it("records a processing ack id given again with another outcome when the first was refused", async () => {
    const { lead, worker } = await staffed();
    const delivery = onlyDelivery(await send(as(lead.token), toPosition(worker.position)));
    resultOf(await fetchMail(as(worker.token), delivery));
    expect(refusal(await ackProcessing(as(worker.token), delivery, "same", "declined"))).toEqual({
      status: 409,
      error: { code: "delivery_receipt_not_acked" },
    });
    resultOf(await ackReceipt(as(worker.token), delivery));

    resultOf(await ackProcessing(as(worker.token), delivery, "same", "blocked"));

    expect(refusal(await ackProcessing(as(worker.token), delivery, "other", "blocked"))).toEqual({
      status: 409,
      error: { code: "delivery_processing_already_acked" },
    });
  });

  // Each id is SHA-256 over the text main's route stored before #296's second
  // pull request (`ack_processing:session:kept:id-6:<outcome>:id-2.1`), worked
  // out apart from `storedCommandId`, so a change to how the id is made, or to
  // its parts, fails here rather than moving every stored ack with it.
  it.each([
    ["no outcome", [], "01eb9c295223e82a97ec3c64f0da58a33f2ef04e3394d5d50816e1b9816c3f36"],
    ["finished", ["finished"], "01eb9c295223e82a97ec3c64f0da58a33f2ef04e3394d5d50816e1b9816c3f36"],
    ["declined", ["declined"], "7e58e1122d17177f54225e87387bc425c2c7faf844ffb4f99198dd1aa7d61368"],
    ["blocked", ["blocked"], "5435e95e8a75378369364679751b3c49357e4ffc7418f98fdef4f4953c6cdc26"],
  ] as const)("stores a processing ack with %s under the id it had before #296", async (_name, outcome, before) => {
    const { lead, worker } = await staffed();
    const delivery = onlyDelivery(await send(as(lead.token), toPosition(worker.position)));
    resultOf(await fetchMail(as(worker.token), delivery));
    resultOf(await ackReceipt(as(worker.token), delivery));
    expect([delivery, worker.position]).toEqual(["id-6", "id-2"]);

    resultOf(await ackProcessing(as(worker.token), delivery, "kept", ...outcome));

    expect(await world.outcomeIds()).toContain(before);
  });

  it("judges an ack id retried by a later session of the position as that session's own ack", async () => {
    const { lead, worker } = await staffed();
    const delivery = onlyDelivery(await send(as(lead.token), toPosition(worker.position)));
    resultOf(await fetchMail(as(worker.token), delivery));
    resultOf(await ackReceipt(as(worker.token), delivery));
    // The later session is handed the delivery when it reports in, as open mail.
    const later = await reportIn(worker.position, "worker-2");

    // Before, the operation threw here: the stored outcome was the first session's.
    expect(resultOf(await ackReceipt(as(later.token), delivery))).toEqual({});
    expect(refusal(await ackProcessing(as(worker.token), delivery, "stale"))).toEqual({
      status: 401,
      error: { code: "session_replaced", stop: true },
    });
    expect(resultOf(await ackProcessing(as(later.token), delivery))).toEqual({});
    const receipts = (await world.log()).filter((event) => event.type === "ReceiptAcked");
    expect(receipts.map((event) => event.payload)).toEqual([{ generation: 1 }, { generation: 2 }]);
  });

  it("keeps a person's ack id apart from a position's", async () => {
    const { lead, worker } = await staffed();
    const toWorker = onlyDelivery(await send(as(lead.token), toPosition(worker.position)));
    const toAda = onlyDelivery(await send(as(worker.token), TO_OWNERS, { kind: "inform" }));
    resultOf(await receive(as(worker.token)));
    resultOf(await receive(ADA));

    expect(resultOf(await ackReceipt(as(worker.token), toWorker, "same"))).toEqual({});
    expect(resultOf(await ackReceipt(ADA, toAda, "same"))).toEqual({});
  });
});

/**
 * How a released CLI, 0.9.0, sends a processing ack and reads its answer,
 * copied from its published build: it names an outcome, and reads the
 * answer as an object in an envelope, passing over keys it does not know.
 */
const RELEASED = {
  envelope: z.object({ result: z.unknown() }),
  acked: z.object({}),
} as const;

describe("a processing ack from a CLI released before #296", () => {
  it.each(["finished", "declined", "blocked"])("is accepted with %s, which is passed over", async (outcome) => {
    const { lead, worker } = await staffed();
    const delivery = onlyDelivery(await send(as(lead.token), toPosition(worker.position)));
    resultOf(await fetchMail(as(worker.token), delivery));
    resultOf(await ackReceipt(as(worker.token), delivery));

    const answer = await ackProcessing(as(worker.token), delivery, "processing", outcome);

    expect(answer.status).toBe(200);
    expect(RELEASED.acked.parse(RELEASED.envelope.parse(answer.body).result)).toEqual({});
    const acked = (await world.log()).filter((event) => event.type === "ProcessingAcked");
    expect(acked.map((event) => event.payload)).toEqual([{ generation: 1 }]);
  });

  it("and a request that names none are the same ack when the first named finished", async () => {
    const { lead, worker } = await staffed();
    const delivery = onlyDelivery(await send(as(lead.token), toPosition(worker.position)));
    resultOf(await fetchMail(as(worker.token), delivery));
    resultOf(await ackReceipt(as(worker.token), delivery));
    resultOf(await ackProcessing(as(worker.token), delivery, "processing"));

    const answer = await ackProcessing(as(worker.token), delivery, "processing", "finished");

    expect(RELEASED.acked.parse(RELEASED.envelope.parse(answer.body).result)).toEqual({});
    expect((await world.log()).filter((event) => event.type === "ProcessingAcked")).toHaveLength(1);
  });
});

describe("message bodies", () => {
  it.each([
    ["with an embedded NUL", "before\u0000after"],
    ["of 64 KiB", "x".repeat(65_536)],
    ["with escapes JSON must make", 'quote " backslash \\ newline \n tab \t'],
    ["outside the basic plane", "\u{1F680} launch"],
  ])("comes back equal through a fetch: one %s", async (_name, body) => {
    const { lead, worker } = await staffed();
    const delivery = onlyDelivery(await send(as(lead.token), toPosition(worker.position), { body }));

    expect(fetchedAnswer.parse(resultOf(await fetchMail(as(worker.token), delivery))).body).toBe(body);
  });
});

describe("a re-apply's grants judge the next send (#207)", () => {
  /** Ada applies `document` over the version before, as the next call after the sends before it. */
  async function reapply(document: JsonObject): Promise<void> {
    const answer = await world.post(
      "apply_topology",
      { commandId: "apply-2", topology: "build", baseVersion: 1, document },
      ADA,
    );
    expect(appliedTopologyAnswer.parse(resultOf(answer)).version).toBe(2);
  }

  it("replays a refused reply after a grant, then accepts a newly reviewed command", async () => {
    const { lead, worker } = await staffed();
    const source = onlyDelivery(await send(as(lead.token), toPosition(worker.position)));
    const reply = (commandId: string) =>
      world.post(
        "reply",
        {
          topology: "build",
          commandId,
          source,
          kind: "direct",
          body: "Please confirm.",
          to: { kind: "session", position: lead.position, generation: 1 },
        },
        as(worker.token),
      );
    const denied = refusal(await reply("original"));
    expect(denied).toMatchObject({ error: { code: "send_not_authorised" } });
    await reapply({ ...TEAM, roles: { worker: { grants: [{ may: "direct", over: "team", to: ["lead"] }] } } });
    const before = await world.log();
    expect(refusal(await reply("original"))).toEqual(denied);
    expect(await world.log()).toEqual(before);
    expect(onlyDelivery(await reply("reviewed-again"))).not.toBe(source);
  });

  it("lets the worker direct the lead in the call after an apply grants it", async () => {
    const { lead, worker } = await staffed();
    expect(refusal(await send(as(worker.token), toPosition(lead.position), { commandId: "before" }))).toEqual({
      status: 403,
      error: { code: "send_not_authorised", grantKind: "direct" },
    });

    await reapply({ ...TEAM, roles: { worker: { grants: [{ may: "direct", over: "team", to: ["lead"] }] } } });

    const sent = await send(as(worker.token), toPosition(lead.position), { commandId: "after" });
    expect(sentAnswer.parse(resultOf(sent)).deliveries).toHaveLength(1);
  });

  it("refuses the worker's inform to the lead in the call after an apply takes the grant away", async () => {
    const { lead, worker } = await staffed();
    const before = await send(as(worker.token), toPosition(lead.position), { commandId: "before", kind: "inform" });
    expect(sentAnswer.parse(resultOf(before)).deliveries).toHaveLength(1);

    await reapply({ ...TEAM, roles: { worker: { grants: [] } } });

    expect(
      refusal(await send(as(worker.token), toPosition(lead.position), { commandId: "after", kind: "inform" })),
    ).toEqual({ status: 403, error: { code: "send_not_authorised", grantKind: "message" } });
  });
});

it("leaves sentWith absent when the host identifies the person without a method", async () => {
  world.host.identity.signIn(ADA.person, "person-1");
  const { worker } = await staffed();
  const before = await world.log();
  resultOf(await send(ADA, toPosition(worker.position)));
  const [stored] = (await world.log()).slice(before.length);
  expect(stored).toMatchObject({ type: "MessageStored", v: 4 });
  expect(stored?.payload.sender).toEqual({ kind: "person", person: "person-1" });
  expect(stored?.payload).not.toHaveProperty("sentWith");
});

it.each(["token", "browser_session"] as const)(
  "records only the host's %s verification on a person's send",
  async (verifiedWith) => {
    world.host.identity.signIn(ADA.person, "person-1", verifiedWith);
    const { worker } = await staffed();
    // A token-only host can identify its owner without giving a standing.
    if (verifiedWith === "browser_session")
      world.host.identity.standing(ADA.person, { startsTopology: "yes", makesWorkspaces: "yes", raisesLimits: "yes" });
    const to = toPosition(worker.position);
    const before = await world.log();
    for (const field of [{ sentWith: "browser_session" }, { verifiedWith: "token" }, { collectBy: 60_000 }]) {
      expect(refusal(await send(ADA, to, field))).toMatchObject({
        error: { code: "request_invalid" },
      });
    }
    expect(await world.log()).toEqual(before);
    const sent = resultOf(await send(ADA, to));
    const log = await world.log();
    const [stored, delivered] = log.slice(before.length);
    expect(stored).toMatchObject({ type: "MessageStored", v: 4, payload: { sentWith: verifiedWith } });
    expect(stored?.payload.sender).toEqual({ kind: "person", person: "person-1" });
    expect(stored?.payload).not.toHaveProperty("collectBy");
    expect(JSON.stringify(log)).not.toContain("verifiedWith");
    expect(delivered).toMatchObject({ type: "DeliveryCreated", v: 4 });
    expect(delivered?.payload).not.toHaveProperty("sentWith");
    world.host.identity.signIn(ADA.person, "person-1", verifiedWith === "token" ? "browser_session" : "token");
    expect(resultOf(await send(ADA, to))).toEqual(sent);
    expect(await world.log()).toEqual(log);
  },
);

it.each([
  { to: { kind: "group", group: "payments/builders" }, code: "client_too_old_for_group" },
  { to: { kind: "group", group: "payments/builders.member" }, code: "request_invalid" },
  { to: [{ kind: "session", position: "id-2", generation: 1 }], code: "request_invalid" },
])("refuses %j from a client without session returns before writing any message", async ({ to, code }) => {
  const { lead } = await staffed();
  const before = await world.log();
  expect(refusal(await send(as(lead.token), to))).toMatchObject({ error: { code } });
  expect(await world.log()).toEqual(before);
});

it.each([
  { kind: "people", roles: ["owner"] },
  { kind: "person_role", role: "people" },
])("refuses a client-supplied role list or invalid mail address %j at the request boundary", async (to) => {
  const { lead } = await staffed();
  expect(refusal(await send(as(lead.token), to, { kind: "inform" }))).toMatchObject({
    error: { code: "request_invalid" },
  });
});

// The person branches of fetchedAnswer and listedSentAnswer in cli-v0.26.0.
// Both read a role as text, including one the CLI cannot itself bind.
it("keeps an admin's stamp and a delivery to an admin readable by CLI 0.26.0", async () => {
  const { worker } = await staffed();
  resultOf(
    await world.post("bind_role", { commandId: "bind-admin", topology: "build", person: "bea", role: "admin" }, ADA),
  );
  const directive = onlyDelivery(await send(BEA, toPosition(worker.position)));
  const fetched = z.object({
    kind: z.string(),
    sender: z.object({ kind: z.literal("person"), person: z.string() }),
    stamp: z.object({
      actedAs: z.literal("person"),
      topology: z.string(),
      topologyVersion: z.int(),
      person: z.string(),
      role: z.string(),
      grantKind: z.string(),
    }),
    reference: z.string().exactOptional(),
    body: z.string(),
    to: z.object({ kind: z.literal("session"), generation: z.int().min(1) }).exactOptional(),
  });
  const session = as(worker.token);
  const answer = await fetchMail(session, directive);
  expect(fetched.parse(RELEASED.envelope.parse(answer.body).result)).toMatchObject({
    body: BODY,
    stamp: { role: "admin" },
  });
  const reply = onlyDelivery(
    await send(session, { kind: "person_role", role: "admin" }, { commandId: "reply", kind: "inform" }),
  );
  const listed = z.object({
    sent: z.array(
      z.object({
        delivery: z.string(),
        message: z.string(),
        cursor: z.int(),
        kind: z.string(),
        recipient: z.object({ kind: z.literal("person"), role: z.string() }),
        reference: z.string().exactOptional(),
        state: z.string(),
        reason: z.string().exactOptional(),
      }),
    ),
    next: z.int().exactOptional(),
    more: z.boolean(),
  });
  const sent = await world.post("list_sent", { topology: "build", delivery: reply }, session);
  expect(listed.parse(RELEASED.envelope.parse(sent.body).result).sent).toMatchObject([
    { delivery: reply, recipient: { role: "admin" } },
  ]);
  expect(resultOf(await fetchMail(BEA, reply))).toMatchObject({ body: BODY });
});

describe("replying to one delivery", () => {
  it("receives the source once and recovers only the reply delivery on retry", async () => {
    const { lead, worker } = await staffed();
    const source = onlyDelivery(await send(as(lead.token), toPosition(worker.position)));
    const to = { kind: "session", position: lead.position, generation: 1 };
    const request = { topology: "build", commandId: "reply", kind: "inform", body: "Done.", source, to };
    const from = as(worker.token);
    const first = await world.post("reply", request, from);
    const delivery = onlyDelivery(first);
    expect(delivery).not.toBe(source);
    const log = await world.log();
    expect(log.slice(-4)).toMatchObject([
      { type: "MessageStored", payload: { to } },
      { type: "DeliveryCreated", stream: { id: delivery } },
      { type: "DeliveryHandedOver", stream: { id: source }, payload: { route: "reply" } },
      { type: "ReceiptAcked", stream: { id: source } },
    ]);
    expect(resultOf(await world.post("reply", request, from))).toEqual(resultOf(first));
    expect(refusal(await world.post("reply", { ...request, source: delivery }, from))).toEqual({
      status: 409,
      error: { code: "send_request_changed" },
    });
    expect(await world.log()).toEqual(log);
  });

  it("rejects substitution, missing authority and a stale sender without acknowledging the source", async () => {
    const { lead, worker } = await staffed();
    const source = onlyDelivery(await send(as(lead.token), toPosition(worker.position)));
    const to = { kind: "session", position: lead.position, generation: 1 };
    const request = { topology: "build", kind: "inform", body: "Done.", source, to };
    const post = (commandId: string, fields: object) =>
      world.post("reply", { ...request, commandId, ...fields }, as(worker.token));
    const before = await world.log();
    expect(refusal(await post("changed", { to: { ...to, generation: 2 } }))).toEqual({
      status: 409,
      error: { code: "reply_target_mismatch" },
    });
    expect(refusal(await post("direct", { kind: "direct" }))).toMatchObject({
      status: 403,
      error: { code: "send_not_authorised" },
    });
    expect(refusal(await post("role", { to: TO_OWNERS }))).toMatchObject({
      status: 400,
      error: { code: "request_invalid" },
    });
    expect(await world.log()).toEqual(before);
    await reportIn(lead.position, "lead-2");
    const rebound = await world.log();
    expect(refusal(await post("stale", {}))).toEqual({
      status: 409,
      error: { code: "message_recipient_session_not_current" },
    });
    expect(await world.log()).toEqual(rebound);
  });

  it("explains the wider audience of a reply to an owner only to the recipient", async () => {
    const { lead, worker } = await staffed();
    const source = onlyDelivery(await send(ADA, toPosition(worker.position)));
    const request = {
      topology: "build",
      commandId: "reply",
      kind: "inform",
      body: "Done.",
      source,
      to: { kind: "person" },
    };
    const before = await world.log();
    expect(refusal(await world.post("reply", request, as(lead.token)))).toEqual({
      status: 404,
      error: { code: "delivery_unknown" },
    });
    const refused = {
      status: 403,
      error: { code: "reply_to_person", message: "send --to-owners writes to all owners." },
    };
    expect(refusal(await world.post("reply", request, as(worker.token)))).toEqual(refused);
    expect(refusal(await world.post("reply", request, as(worker.token)))).toEqual(refused);
    expect(await world.log()).toEqual(before);
  });

  it("refuses a reply to an admin who is not an owner without suggesting the owners on either attempt", async () => {
    const { worker } = await staffed();
    const admin = { person: "admin-credential" };
    world.host.identity.signIn(admin.person, "admin-only");
    resultOf(
      await world.post(
        "bind_role",
        { commandId: "bind-admin", topology: "build", person: "admin-only", role: "admin" },
        ADA,
      ),
    );
    const source = onlyDelivery(await send(admin, toPosition(worker.position)));
    const request = {
      topology: "build",
      commandId: "reply",
      kind: "inform",
      body: "Done.",
      source,
      to: { kind: "person" },
    };
    const before = await world.log();
    const refused = { status: 403, error: { code: "reply_to_person" } };
    expect(refusal(await world.post("reply", request, as(worker.token)))).toEqual(refused);
    expect(refusal(await world.post("reply", request, as(worker.token)))).toEqual(refused);
    expect(await world.log()).toEqual(before);
  });
});

describe("a collection limit on a single send", () => {
  const min = 900_000;
  const max = 2_592_000_000;
  const marks = () =>
    world.core((_, host) =>
      host.storage.transaction((tx) => tx.query("SELECT stream_id, due_at FROM due WHERE kind = 'collection'", [])),
    );
  it.each([min, max])("fixes the deadline once at %i ms and binds the duration", async (collectWithin) => {
    const { lead, worker } = await staffed();
    const from = collectWithin === min ? ADA : as(lead.token);
    const to =
      collectWithin === min
        ? toPosition(worker.position)
        : { kind: "session", position: worker.position, generation: 1 };
    const collectBy = REPORTED_AT + collectWithin;
    const before = world.host.wake.asked.length;
    const sent = await send(from, to, { collectWithin });
    const delivery = onlyDelivery(sent);
    expect(resultOf(sent)).toMatchObject({ collectBy });
    const log = await world.log();
    expect(log.slice(-2)).toMatchObject([
      { type: "MessageStored", v: 4, payload: { collectBy } },
      { type: "DeliveryCreated", v: 4, payload: { collectBy } },
    ]);
    expect(await marks()).toEqual([{ stream_id: delivery, due_at: collectBy + 1 }]);
    const [unasked] = await world.core((_, host) =>
      host.storage.transaction((tx) =>
        tx.query("SELECT due_at FROM due WHERE kind = 'unasked' AND stream_id = ?", [worker.position]),
      ),
    );
    if (typeof unasked?.due_at !== "number") throw new Error("Expected an unread-mail alarm");
    const earlier = Math.min(unasked.due_at, collectBy + 1);
    expect(earlier === collectBy + 1).toBe(collectWithin === min);
    expect(world.host.wake.asked.slice(before)).toEqual([earlier]);
    const retry = world.host.wake.asked.length;
    expect(resultOf(await send({ ...from, now: REPORTED_AT + 500 }, to, { collectWithin }))).toEqual(resultOf(sent));
    expect(world.host.wake.asked.slice(retry)).toEqual([earlier]);
    for (const changed of [{}, { collectWithin: min + 60_000 }])
      expect(refusal(await send(from, to, changed)).error).toEqual({ code: "send_request_changed" });
    expect(await world.log()).toEqual(log);
    expect(await marks()).toEqual([{ stream_id: delivery, due_at: collectBy + 1 }]);
  });
  it("rejects invalid durations and other addresses before storing an outcome", async () => {
    const { worker } = await staffed();
    const to = toPosition(worker.position);
    const log = await world.log();
    const ids = await world.outcomeIds();
    for (const collectWithin of [min - 60_000, min + 1, max + 60_000, null, "15m", 0])
      expect(refusal(await send(ADA, to, { collectWithin })).error).toMatchObject({
        code: "request_invalid",
        path: ["collectWithin"],
      });
    for (const target of [
      TO_OWNERS,
      { kind: "people" },
      { kind: "team", team: "payments" },
      { kind: "group", group: "payments/builders" },
      { kind: "selection", sessions: [{ position: worker.position, generation: 1 }] },
    ])
      expect(refusal(await send(ADA, target, { collectWithin: min })).error).toMatchObject({
        code: "request_invalid",
        path: ["collectWithin"],
      });
    expect(await world.log()).toEqual(log);
    expect(await world.outcomeIds()).toEqual(ids);
    expect(await marks()).toEqual([]);
  });
  it("requires a safe first expiry millisecond", async () => {
    const { worker } = await staffed();
    const now = Number.MAX_SAFE_INTEGER - min;
    const before = await world.outcomeIds();
    expect(
      refusal(await send({ ...ADA, now }, toPosition(worker.position), { collectWithin: min })).error,
    ).toMatchObject({ code: "request_invalid", path: ["collectWithin"] });
    expect(await world.outcomeIds()).toEqual(before);
    const sent = resultOf(await send(ADA, toPosition(worker.position), { collectWithin: min }));
    expect(resultOf(await send({ ...ADA, now }, toPosition(worker.position), { collectWithin: min }))).toEqual(sent);
  });
});

it("shows only outstanding deadlines on compatible reads and keeps old clients' notices thin", async () => {
  const { lead, worker } = await staffed();
  const headers = { [CHARTER_HEADER]: CHARTER_READS };
  const current = { ...as(worker.token), headers };
  const collectBy = REPORTED_AT + 900_000;
  const sent = await send(as(lead.token), toPosition(worker.position), { collectWithin: 900_000 });
  const delivery = onlyDelivery(sent);
  const legacy = receivedAnswer.parse(resultOf(await receive(as(worker.token))));
  const next = legacy.next;
  const thin = { delivery, message: sentAnswer.parse(resultOf(sent)).message, cursor: next };
  expect(legacy.notices).toEqual([thin]);
  const unacked = async (options: PostOptions) =>
    resultOf(
      await world.post(
        "list_unacked",
        { topology: "build", after: 0, through: next },
        { ...as(worker.mailboxToken), ...options },
      ),
    );
  const listed = async () =>
    listedSentAnswer.parse(resultOf(await world.post("list_sent", { topology: "build" }, as(lead.token)))).sent[0];
  const positions = async () =>
    resultOf(await world.post("list_positions", { topology: "build", after: 0 }, { ...ADA, headers }));
  expect(await unacked({})).toHaveProperty("notices", [thin]);
  expect(resultOf(await worker.retry({}))).toHaveProperty("mail.notices", [thin]);
  expect(RELEASED_FETCHED.parse(resultOf(await fetchMail(as(worker.token), delivery)))).not.toHaveProperty("collectBy");
  const limited = { ...thin, collectBy };
  expect(resultOf(await receive(current))).toHaveProperty("notices", [limited]);
  expect(await unacked({ headers })).toHaveProperty("notices", [limited]);
  expect(resultOf(await worker.retry({ headers }))).toHaveProperty("mail.notices", [limited]);
  expect(resultOf(await fetchMail(current, delivery))).toHaveProperty("collectBy", collectBy);
  expect(await listed()).toMatchObject({ delivery, collectBy });
  await send(as(lead.token), toPosition(worker.position), { commandId: "later", collectWithin: 1_800_000 });
  const mail = expect.objectContaining({ mail: expect.objectContaining({ unread: 2, earliestCollectBy: collectBy }) });
  expect(await positions()).toMatchObject({ positions: expect.arrayContaining([mail]) });
  expect((await ackReceipt(current, delivery)).status).toBe(200);
  expect(resultOf(await fetchMail(current, delivery))).not.toHaveProperty("collectBy");
  expect(receivedAnswer.parse(resultOf(await receive(current))).notices[0]).toEqual(thin);
  expect(await positions()).toMatchObject({
    positions: expect.arrayContaining([
      expect.objectContaining({
        mail: expect.objectContaining({ unread: 1, earliestCollectBy: REPORTED_AT + 1_800_000 }),
      }),
    ]),
  });
  expect(resultOf(await world.post("list_sent", { topology: "build", delivery }, as(lead.token)))).not.toHaveProperty(
    "sent.0.collectBy",
  );
});

it.each([0, 1])("judges named mail at the receipt deadline plus %i ms, even without an alarm", async (delta) => {
  const { lead, worker } = await staffed();
  const from = as(lead.token);
  const sent = await send(
    from,
    { kind: "session", position: worker.position, generation: 1 },
    { collectWithin: 900_000 },
  );
  const delivery = onlyDelivery(sent);
  const collectBy = REPORTED_AT + 900_000;
  const message = sentAnswer.parse(resultOf(sent)).message;
  const view = async (reads: boolean, now: number) =>
    resultOf(
      await world.post(
        "fetch_sent",
        { topology: "build", message },
        { ...from, now, ...(reads ? { headers: { [CHARTER_HEADER]: CHARTER_READS } } : {}) },
      ),
    );
  const copy = { delivery, recipient: { kind: "position", position: worker.position, generation: 1 } };
  const created = { ...copy, state: "created" };
  expect(await view(false, REPORTED_AT)).toHaveProperty("deliveries", [created]);
  expect(await view(true, REPORTED_AT)).toHaveProperty("deliveries", [{ ...created, collectBy }]);
  const at = { ...as(worker.token), now: collectBy };
  expect((await fetchMail(at, delivery)).status).toBe(200);
  expect(await view(true, collectBy)).toHaveProperty("deliveries", [{ ...copy, state: "handed_over", collectBy }]);
  expect(await view(false, collectBy)).toHaveProperty("deliveries", [{ ...copy, state: "handed_over" }]);
  const ack = await ackReceipt({ ...at, now: collectBy + delta }, delivery);
  if (delta === 0) expect(ack.status).toBe(200);
  else expect(refusal(ack)).toMatchObject({ status: 409, error: { code: "delivery_collection_expired" } });
  const after = { ...at, now: collectBy + 2 };
  const ended =
    delta === 0 ? { state: "receipt_acked" } : { state: "returned", reason: "collection_expired", taken: false };
  for (const reads of [false, true])
    expect(await view(reads, after.now)).toHaveProperty("deliveries", [{ ...copy, ...ended }]);
  const fetched = await fetchMail(after, delivery);
  if (delta === 0) expect(resultOf(fetched)).toMatchObject({ body: BODY });
  else expect(refusal(fetched).error).toMatchObject({ code: "delivery_collection_expired" });
  const returns = (await world.log()).filter((e) => e.type === "DeliveryReturned");
  expect(returns).toHaveLength(delta);
  if (delta === 1) {
    expect(returns[0]).toMatchObject({ v: 4, payload: { recipient: { reason: "collection_expired", taken: false } } });
    const returned = resultOf(
      await world.post(
        "fetch_return",
        { topology: "build", delivery },
        { ...from, now: after.now, headers: { [SESSIONS_HEADER]: SESSIONS_READS } },
      ),
    );
    expect(returned).toMatchObject({ reason: "collection_expired", taken: false });
  }
});

it("counts a predecessor's unfinished mail without reviving its collection deadline", async () => {
  const { lead, worker } = await staffed();
  const from = as(lead.token);
  const to = toPosition(worker.position);
  const delivery = onlyDelivery(await send(from, to, { collectWithin: 900_000 }));
  expect((await fetchMail(as(worker.token), delivery)).status).toBe(200);
  expect((await ackReceipt(as(worker.token), delivery)).status).toBe(200);
  await reportIn(worker.position, "worker-2");
  const later = 1_800_000;
  expect(resultOf(await send(from, to, { commandId: "next", collectWithin: later }))).toMatchObject({
    collectBy: REPORTED_AT + later,
  });
  const listed = resultOf(
    await world.post(
      "list_positions",
      { topology: "build", after: 0 },
      { ...ADA, headers: { [CHARTER_HEADER]: CHARTER_READS } },
    ),
  );
  expect(listed).toMatchObject({
    positions: expect.arrayContaining([
      expect.objectContaining({ mail: expect.objectContaining({ unread: 2, earliestCollectBy: REPORTED_AT + later }) }),
    ]),
  });
});

it("keeps unlimited whole-message answers identical for a person reading deadlines", async () => {
  const { worker } = await staffed();
  const to = toPosition(worker.position);
  const { message, deliveries } = sentAnswer.parse(resultOf(await send(ADA, to)));
  for (const headers of [{}, { [CHARTER_HEADER]: CHARTER_READS }])
    expect(resultOf(await world.post("fetch_sent", { topology: "build", message }, { ...ADA, headers }))).toEqual({
      message,
      to,
      kind: "direct",
      deliveries: [{ recipient: to, delivery: deliveries[0], state: "created" }],
    });
});
