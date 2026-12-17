import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type Answer,
  type HttpWorld,
  httpWorld,
  type PostOptions,
  resultOf,
} from "../../test-support/http/http-world.ts";
import { made } from "../../test-support/topology/topology-world.ts";
import {
  type AppliedTopologyAnswer,
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  type ListedPositionsAnswer,
  listedPositionsAnswer,
  reportedInAnswer,
} from "../http-operations/http-operations.ts";

// Given a topology ada applied, and so owns, and sessions that reported in
// and called at given times, when a person lists its positions over HTTP,
// then each position with its binding and presence, page by page, or a
// refusal that says nothing of the positions.

let world: HttpWorld;
beforeEach(() => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
  world.host.identity.signIn("bea-credential", "bea");
});
afterEach(() => world.dispose());

const ADA = { person: "ada-credential" } as const;
const BEA = { person: "bea-credential" } as const;

/** A lead and two workers in one team, `payments`. */
const TEAM = {
  topology: "build",
  teams: { payments: { lead: { role: "lead" }, worker: { role: "worker", count: 2 } } },
};

/** When the lead's session reports in, in the tests that bind it. */
const REPORTED_AT = 20_000;
/** The presence window, 15 minutes, as the route is expected to apply it. */
const WINDOW = 900_000;

async function applied(document: object = TEAM): Promise<AppliedTopologyAnswer> {
  return appliedTopologyAnswer.parse(
    resultOf(
      await world.post("apply_topology", { commandId: "apply", topology: "build", baseVersion: 0, document }, ADA),
    ),
  );
}

async function codeFor(position: string, commandId: string): Promise<string> {
  const answer = await world.post("issue_enrolment_code", { commandId, topology: "build", position }, ADA);
  return issuedEnrolmentCodeAnswer.parse(resultOf(answer)).code;
}

/** Reports in over HTTP, which records the binding's first contact at `now`; returns the session token. */
async function reportIn(position: string, name: string, now = REPORTED_AT): Promise<string> {
  const code = await codeFor(position, `issue-${name}`);
  const answer = await world.post("report_in", { commandId: `report-${name}`, code }, { now });
  return reportedInAnswer.parse(resultOf(answer)).token;
}

/** Reports in through the core's own operation, past the boundary, so no contact is recorded: a binding never heard from. */
async function boundUnheard(position: string, name: string): Promise<void> {
  const code = await codeFor(position, `issue-${name}`);
  const reported = await world.core((core, host, context) =>
    core.reportIn(host, {
      command: { commandId: made(core.commandId(`report-${name}`)), code: new core.Secret(code) },
      context,
    }),
  );
  if (!reported.ok) throw new Error(`The report-in was refused: ${reported.error.code}`);
}

function list(from: PostOptions, body: object = {}): Promise<Answer> {
  return world.post("list_positions", { topology: "build", after: 0, ...body }, from);
}

async function listed(now: number, body: object = {}): Promise<ListedPositionsAnswer> {
  return listedPositionsAnswer.parse(resultOf(await list({ ...ADA, now }, body)));
}

async function listedOne(position: string, now: number): Promise<ListedPositionsAnswer["positions"][number]> {
  const found = (await listed(now)).positions.find((each) => each.id === position);
  if (found === undefined) throw new Error(`Position ${position} is not listed`);
  return found;
}

function refusal(answer: Answer): { readonly status: number; readonly body: unknown } {
  if (answer.status === 200) throw new Error(`Expected a refusal, got ${JSON.stringify(answer.body)}`);
  return { status: answer.status, body: answer.body };
}

describe("an owner lists a topology's positions", () => {
  it("lists each in the order the apply gave them, with its key, team and role, and no binding while none is bound", async () => {
    const { positions } = await applied();

    const answer = await listed(REPORTED_AT);

    expect(answer.positions).toEqual(
      positions.map(({ id, key }) => ({
        id,
        key,
        team: "payments",
        role: key === "payments/lead" ? "lead" : "worker",
        present: false,
      })),
    );
    expect(answer.positions.map((each) => each.key)).toEqual([
      "payments/lead",
      "payments/worker-1",
      "payments/worker-2",
    ]);
    expect(answer.more).toBe(false);
    for (const position of answer.positions) {
      expect(Object.hasOwn(position, "generation")).toBe(false);
      expect(Object.hasOwn(position, "lastHeardAt")).toBe(false);
    }
  });

  it("gives a bound position its binding's generation, when its session was last heard from, and present", async () => {
    const [lead] = (await applied()).positions;
    if (lead === undefined) throw new Error("The apply made no position");
    await reportIn(lead.id, "first");

    expect(await listedOne(lead.id, REPORTED_AT)).toEqual({
      id: lead.id,
      key: "payments/lead",
      team: "payments",
      role: "lead",
      generation: 1,
      lastHeardAt: REPORTED_AT,
      present: true,
    });
  });

  it("is present at the window's end and not a millisecond past it, still saying when it was last heard from", async () => {
    const [lead] = (await applied()).positions;
    if (lead === undefined) throw new Error("The apply made no position");
    await reportIn(lead.id, "first");

    expect(await listedOne(lead.id, REPORTED_AT + WINDOW)).toMatchObject({ lastHeardAt: REPORTED_AT, present: true });
    expect(await listedOne(lead.id, REPORTED_AT + WINDOW + 1)).toMatchObject({
      generation: 1,
      lastHeardAt: REPORTED_AT,
      present: false,
    });
  });

  it("is present again after a heartbeat, from the heartbeat's time", async () => {
    const [lead] = (await applied()).positions;
    if (lead === undefined) throw new Error("The apply made no position");
    const token = await reportIn(lead.id, "first");
    const later = REPORTED_AT + 5 * WINDOW;

    resultOf(await world.post("heartbeat", {}, { authorization: `Bearer ${token}`, now: later }));

    expect(await listedOne(lead.id, later + WINDOW)).toMatchObject({ lastHeardAt: later, present: true });
  });

  it("is not present, and says no time, for a bound session never heard from", async () => {
    const [lead] = (await applied()).positions;
    if (lead === undefined) throw new Error("The apply made no position");
    await boundUnheard(lead.id, "first");

    const position = await listedOne(lead.id, REPORTED_AT);

    expect(position).toMatchObject({ generation: 1, present: false });
    expect(Object.hasOwn(position, "lastHeardAt")).toBe(false);
  });

  it("does not read an earlier session's contact as the current binding's, however recent", async () => {
    const [lead] = (await applied()).positions;
    if (lead === undefined) throw new Error("The apply made no position");
    await reportIn(lead.id, "first");
    await boundUnheard(lead.id, "second");

    const position = await listedOne(lead.id, REPORTED_AT);

    expect(position).toMatchObject({ generation: 2, present: false });
    expect(Object.hasOwn(position, "lastHeardAt")).toBe(false);
  });

  it("is a read: it appends nothing, stores no outcome and records no contact", async () => {
    const [lead] = (await applied()).positions;
    if (lead === undefined) throw new Error("The apply made no position");
    await reportIn(lead.id, "first");
    const before = await world.everyValue();

    resultOf(await list({ ...ADA, now: REPORTED_AT + 1 }));
    await list({ ...BEA, now: REPORTED_AT + 1 });

    expect(await world.everyValue()).toEqual(before);
  });

  it("is for any owner, not only the one who applied", async () => {
    await applied();
    resultOf(
      await world.post("bind_role", { commandId: "bind", topology: "build", person: "bea", role: "owner" }, ADA),
    );

    expect(listedPositionsAnswer.parse(resultOf(await list(BEA))).positions).toHaveLength(3);
  });
});

describe("refusals", () => {
  const NOT_OWNER = { status: 403, body: { error: { code: "position_list_not_owner" } } };

  it("refuses a person who is not an owner, saying nothing of the positions", async () => {
    await applied();

    expect(refusal(await list(BEA))).toEqual(NOT_OWNER);
  });

  it("refuses a topology never applied the same way, to anyone, so its existence is not told", async () => {
    await applied();

    expect(refusal(await list(ADA, { topology: "never" }))).toEqual(NOT_OWNER);
    expect(refusal(await list(BEA, { topology: "never" }))).toEqual(NOT_OWNER);
  });

  it("refuses an owner whose role was unbound", async () => {
    await applied();
    resultOf(
      await world.post("bind_role", { commandId: "bind", topology: "build", person: "bea", role: "owner" }, ADA),
    );
    resultOf(
      await world.post("unbind_role", { commandId: "unbind", topology: "build", person: "ada", role: "owner" }, BEA),
    );

    expect(refusal(await list(ADA))).toEqual(NOT_OWNER);
  });

  it("refuses a session, which is not a person", async () => {
    const [lead] = (await applied()).positions;
    if (lead === undefined) throw new Error("The apply made no position");
    const token = await reportIn(lead.id, "first");

    expect(refusal(await list({ authorization: `Bearer ${token}` }))).toEqual({
      status: 403,
      body: { error: { code: "caller_not_allowed" } },
    });
  });

  it.each([
    ["no cursor", { after: undefined }, ["after"]],
    ["a cursor of -1", { after: -1 }, ["after"]],
    ["a cursor past the largest a number holds exactly", { after: Number.MAX_SAFE_INTEGER + 1 }, ["after"]],
    ["a command id, which a read does not take", { commandId: "list" }, ["commandId"]],
    ["a topology that is not a name", { topology: "not a name" }, ["topology"]],
  ])("refuses %s as request_invalid", async (_name, body, path) => {
    await applied();

    expect(refusal(await list(ADA, body))).toEqual({ status: 400, body: { error: { code: "request_invalid", path } } });
  });
});

describe("pages", () => {
  /** A topology of one lead and `workers` workers. */
  const sized = (workers: number) => ({
    topology: "build",
    teams: { payments: { lead: { role: "lead" }, worker: { role: "worker", count: workers } } },
  });

  it("lists 100 positions in one page, with no more after it", async () => {
    const { positions } = await applied(sized(99));

    const page = await listed(REPORTED_AT);

    expect(page.positions.map((each) => each.id)).toEqual(positions.map((each) => each.id));
    expect(page.more).toBe(false);
  });

  it("lists nothing from the largest cursor there is", async () => {
    await applied();

    expect(await listed(REPORTED_AT, { after: Number.MAX_SAFE_INTEGER })).toEqual({
      positions: [],
      next: Number.MAX_SAFE_INTEGER,
      more: false,
    });
  });

  it("lists 101 positions in two pages, 100 and then the 101st, from the cursor the first gives", async () => {
    const { positions } = await applied(sized(100));
    expect(positions).toHaveLength(101);

    const first = await listed(REPORTED_AT);
    const second = await listed(REPORTED_AT, { after: first.next });

    expect(first.positions.map((each) => each.id)).toEqual(positions.slice(0, 100).map((each) => each.id));
    expect(first.more).toBe(true);
    expect(second.positions.map((each) => each.id)).toEqual(positions.slice(100).map((each) => each.id));
    expect(second.more).toBe(false);
    expect(await listed(REPORTED_AT, { after: second.next })).toEqual({
      positions: [],
      next: second.next,
      more: false,
    });
  });
});
