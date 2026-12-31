import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type Answer,
  type HttpWorld,
  httpWorld,
  type PostOptions,
  resultOf,
} from "../../test-support/http/http-world.ts";
import { deliveryCreated } from "../../test-support/message/message-world.ts";
import { command, made } from "../../test-support/topology/topology-world.ts";
import type { AssertedBy, NewEvent } from "../event/event.ts";
import {
  type AppliedTopologyAnswer,
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  issuedRoleInviteAnswer,
  reportedInAnswer,
  sentAnswer,
  type TopologyPlanAnswer,
  topologyPlanAnswer,
} from "../http-operations/http-operations.ts";
import type { JsonObject } from "../json/json.ts";
import { positionId } from "../position-id/position-id.ts";
import { POSITION_LIST_PAGE_MAX } from "../position-list/position-list.ts";
import { instant } from "../time/time.ts";

// Given a topology ada applied, and so owns, with sessions bound and mail
// open, when a person plans applying a document over it through the
// HTTP boundary, then every change the document makes, what it would reach,
// and a hash over the base version, its document and the new one, or a
// refusal that says nothing of the topology; and nothing is stored.

let world: HttpWorld;
beforeEach(() => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
  world.host.identity.signIn("bea-credential", "bea");
});
afterEach(() => world.dispose());

const ADA = { person: "ada-credential" } as const;

/**
 * Gives a delivery to `position`'s first session, from the same position,
 * acked as received or as done by that session, as the routes would record
 * it: no send makes mail to one session yet (#360). The inbox is rebuilt from
 * the log on the next call, since given events reach no projector.
 */
async function giveSessionMail(position: string, id: string, reached: "receipt_acked" | "done"): Promise<void> {
  const by = { kind: "position", id: position } as const;
  const given = deliveryCreated(id, { kind: "session", position: made(positionId(position)), generation: 1 });
  const step = (type: string, v: number, payload: JsonObject, assertedBy: AssertedBy): NewEvent => ({
    type,
    v,
    stream: { kind: "delivery", id },
    assertedBy,
    occurredAt: made(instant(6_000)),
    commandId: command(`${type}-${id}`),
    payload,
  });
  const events: NewEvent[] = [
    {
      ...given,
      payload: { ...given.payload, sender: { kind: "position", position: made(positionId(position)), generation: 1 } },
    },
    step("DeliveryHandedOver", 1, { route: "receive", generation: 1 }, { kind: "control_plane" }),
    step("ReceiptAcked", 1, { generation: 1 }, by),
  ];
  if (reached === "done") events.push(step("ProcessingAcked", 2, { generation: 1 }, by));
  await world.core((core, host) =>
    host.storage.transaction(async (tx) => {
      const appended = await core.appendEvents(tx, {
        stream: { kind: "delivery", id },
        expectedVersion: 0,
        recordedAt: made(instant(6_000)),
        events,
      });
      if (!appended.ok) throw new Error(`Given events did not append: ${appended.error.code}`);
      await tx.exec("DELETE FROM projector_versions WHERE projector = 'inbox'", []);
    }),
  );
}
const BEA = { person: "bea-credential" } as const;

/** A lead and two workers in one team, `payments`. */
const TEAM = {
  topology: "build",
  teams: { payments: { lead: { role: "lead" }, worker: { role: "worker", count: 2 } } },
};

/** TEAM with a third worker. */
const GROWN = {
  topology: "build",
  teams: { payments: { lead: { role: "lead" }, worker: { role: "worker", count: 3 } } },
};

async function applied(document: object = TEAM, baseVersion = 0): Promise<AppliedTopologyAnswer> {
  return appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: `apply-${baseVersion}`, topology: "build", baseVersion, document },
        ADA,
      ),
    ),
  );
}

function idOf(answer: AppliedTopologyAnswer, key: string): string {
  const found = answer.positions.find((position) => position.key === key);
  if (found === undefined) throw new Error(`No position ${key}`);
  return found.id;
}

/** Reports in to `position`; returns the session token. */
async function reportIn(position: string, name: string): Promise<string> {
  const issued = await world.post(
    "issue_enrolment_code",
    { commandId: `issue-${name}`, topology: "build", position },
    ADA,
  );
  const code = issuedEnrolmentCodeAnswer.parse(resultOf(issued)).code;
  const answer = await world.post("report_in", { commandId: `report-${name}`, code }, { now: 20_000 });
  return reportedInAnswer.parse(resultOf(answer)).token;
}

/** Sends a directive from the session `token` to `position`. */
async function direct(token: string, position: string, commandId: string): Promise<void> {
  sentAnswer.parse(
    resultOf(
      await world.post(
        "send",
        { commandId, topology: "build", to: { kind: "position", position }, kind: "direct", body: "Ship it." },
        { authorization: `Bearer ${token}` },
      ),
    ),
  );
}

function plan(from: PostOptions, body: object = {}): Promise<Answer> {
  return world.post("plan_topology", { topology: "build", document: TEAM, ...body }, from);
}

async function planned(document: object): Promise<TopologyPlanAnswer> {
  return topologyPlanAnswer.parse(resultOf(await plan(ADA, { document })));
}

function refusal(answer: Answer): { readonly status: number; readonly body: unknown } {
  if (answer.status === 200) throw new Error(`Expected a refusal, got ${JSON.stringify(answer.body)}`);
  return { status: answer.status, body: answer.body };
}

describe("an owner plans an apply", () => {
  it("lists every change the document makes, by key, in the order an apply decides from", async () => {
    await applied();
    const changed = {
      topology: "build",
      teams: {
        payments: { lead: { role: "lead" }, worker: { role: "lead", count: 1 }, assistant: { role: "worker" } },
      },
    };

    const result = await planned(changed);

    expect(result.changes).toEqual([
      { change: "position_added", key: "payments/assistant", mark: "taken" },
      { change: "position_role_changed", key: "payments/worker-1", mark: "refused" },
      // Nothing holds it, so an apply would retire it (#247).
      { change: "position_removed", key: "payments/worker-2", mark: "taken" },
    ]);
  });

  it("shows a change marked refused, not an unused drain limit, as the apply judges the changes first (#297)", async () => {
    await applied();
    const changed = {
      topology: "build",
      teams: {
        payments: { lead: { role: "lead" }, worker: { role: "lead", count: 1 }, assistant: { role: "worker" } },
      },
    };

    const result = topologyPlanAnswer.parse(resultOf(await plan(ADA, { document: changed, drainLimit: 900_000 })));

    expect(result.changes).toContainEqual({
      change: "position_role_changed",
      key: "payments/worker-1",
      mark: "refused",
    });
  });

  it("lists the teams, memberships and roles after the keys, each that differs", async () => {
    await applied();
    const changed = {
      topology: "build",
      teams: {
        payments: { lead: { role: "lead" }, worker: { role: "worker", count: 2 } },
        review: { reviewer: { role: "reviewer" } },
      },
      roles: { reviewer: { grants: [] } },
    };

    const result = await planned(changed);

    expect(result.changes).toEqual([
      { change: "position_added", key: "review/reviewer", mark: "taken" },
      { change: "teams", mark: "taken" },
      { change: "memberships", mark: "taken" },
      { change: "roles", mark: "taken" },
    ]);
  });

  it("lists no change for the document applied, and names the version it would replace", async () => {
    await applied();

    const result = await planned(TEAM);

    expect(result.changes).toEqual([]);
    expect(result.baseVersion).toBe(1);
    expect(result.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("gives each position of the version applied, kept or removed, whether a session is bound and its open mail", async () => {
    const answer = await applied();
    const lead = await reportIn(idOf(answer, "payments/lead"), "lead");
    await reportIn(idOf(answer, "payments/worker-2"), "worker-2");
    await direct(lead, idOf(answer, "payments/worker-2"), "send-1");
    await direct(lead, idOf(answer, "payments/worker-2"), "send-2");
    await direct(lead, idOf(answer, "payments/worker-1"), "send-3");
    const shrunk = { topology: "build", teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } };

    const result = await planned(shrunk);

    expect(result.consequences).toEqual({
      positions: [
        { key: "payments/lead", fate: "kept", bound: true, outstanding: 0 },
        { key: "payments/worker-1", fate: "removed", bound: false, outstanding: 1 },
        { key: "payments/worker-2", fate: "removed", bound: true, outstanding: 2 },
      ],
      olderCharters: [],
      standingDirectives: [],
    });
  });

  it("finds a session bound past the position list's first page", async () => {
    // A lead and a hundred workers: 101 positions, one more than a page of the position list holds.
    const large = {
      topology: "build",
      teams: { payments: { lead: { role: "lead" }, worker: { role: "worker", count: 100 } } },
    };
    const answer = await applied(large);
    expect(answer.positions.length).toBeGreaterThan(POSITION_LIST_PAGE_MAX);
    const keys = answer.positions.map((position) => position.key);
    const bound = new Set([keys[0], keys[keys.length - 1]]);
    for (const key of bound) if (key !== undefined) await reportIn(idOf(answer, key), key.replace("/", "-"));

    const result = await planned(large);

    expect(result.consequences.positions).toHaveLength(answer.positions.length);
    expect(result.consequences.positions.filter((position) => position.bound).map(({ key }) => key)).toEqual([
      ...bound,
    ]);
  }, 60_000);

  it("counts as open a delivery acked as received, and not one acked as processed", async () => {
    const answer = await applied();
    const lead = await reportIn(idOf(answer, "payments/lead"), "lead");
    const worker = await reportIn(idOf(answer, "payments/worker-1"), "worker");
    const deliveries = [];
    for (const name of ["send-1", "send-2", "send-3"]) {
      const sent = sentAnswer.parse(
        resultOf(
          await world.post(
            "send",
            {
              commandId: name,
              topology: "build",
              to: { kind: "position", position: idOf(answer, "payments/worker-1") },
              kind: "direct",
              body: "Ship it.",
            },
            { authorization: `Bearer ${lead}` },
          ),
        ),
      );
      deliveries.push(...sent.deliveries);
    }
    const [received, processed] = deliveries;
    if (received === undefined || processed === undefined) throw new Error("Too few deliveries");
    const asWorker = { authorization: `Bearer ${worker}` };
    resultOf(await world.post("receive", { topology: "build", after: 0 }, asWorker));
    resultOf(
      await world.post("ack_receipt", { commandId: "receipt", topology: "build", delivery: received }, asWorker),
    );
    resultOf(
      await world.post("ack_receipt", { commandId: "receipt-2", topology: "build", delivery: processed }, asWorker),
    );
    resultOf(
      await world.post(
        "ack_processing",
        { commandId: "processing", topology: "build", delivery: processed, outcome: "finished" },
        asWorker,
      ),
    );

    const result = await planned(TEAM);
    const reading = topologyPlanAnswer.parse(
      resultOf(await plan({ ...ADA, headers: { "politburo-charter": "reads" } }, { document: TEAM })),
    );

    // Of the two open, the one acked as received was collected; the other, only handed over, was not (#326).
    expect(result.consequences.positions.find((position) => position.key === "payments/worker-1")).toEqual({
      key: "payments/worker-1",
      fate: "kept",
      bound: true,
      outstanding: 2,
    });
    expect(reading.consequences.positions.find((position) => position.key === "payments/worker-1")).toMatchObject({
      outstanding: 2,
      uncollected: 1,
    });
  });

  it("counts as uncollected, for a key removed, exactly the mail an apply that terminates it returns (#326)", async () => {
    const answer = await applied();
    const lead = await reportIn(idOf(answer, "payments/lead"), "lead");
    const worker = await reportIn(idOf(answer, "payments/worker-2"), "worker");
    const toWorker = async (name: string): Promise<string> => {
      const sent = sentAnswer.parse(
        resultOf(
          await world.post(
            "send",
            {
              commandId: name,
              topology: "build",
              to: { kind: "position", position: idOf(answer, "payments/worker-2") },
              kind: "direct",
              body: "Ship it.",
            },
            { authorization: `Bearer ${lead}` },
          ),
        ),
      );
      const [delivery] = sent.deliveries;
      if (delivery === undefined) throw new Error("The send made no delivery");
      return delivery;
    };
    const asWorker = { authorization: `Bearer ${worker}` };
    // The first is handed over and acked as received, the second only handed over, the third left as sent.
    const collected = await toWorker("send-1");
    await toWorker("send-2");
    resultOf(await world.post("receive", { topology: "build", after: 0 }, asWorker));
    resultOf(
      await world.post("ack_receipt", { commandId: "receipt", topology: "build", delivery: collected }, asWorker),
    );
    await toWorker("send-3");
    // And mail to the worker's session itself, which goes back once received and not done with, but not once done (#360).
    await giveSessionMail(idOf(answer, "payments/worker-2"), "session-received", "receipt_acked");
    await giveSessionMail(idOf(answer, "payments/worker-2"), "session-done", "done");
    const shrunk = { topology: "build", teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } };
    const terminate = ["payments/worker-2"];

    const reading = topologyPlanAnswer.parse(
      resultOf(await plan({ ...ADA, headers: { "politburo-charter": "reads" } }, { document: shrunk, terminate })),
    );
    resultOf(
      await world.post(
        "apply_topology",
        {
          commandId: "apply-2",
          topology: "build",
          baseVersion: 1,
          document: shrunk,
          terminate,
          planHash: reading.hash,
        },
        ADA,
      ),
    );

    expect(reading.consequences.positions.find(({ key }) => key === "payments/worker-2")).toMatchObject({
      fate: "removed",
      outstanding: 4,
      uncollected: 3,
    });
    const returned = (await world.log())
      .filter(({ type }) => type === "DeliveryReturned")
      .map(({ stream }) => stream.id);
    expect(returned).toHaveLength(3);
    expect(returned).toContain("session-received");
    expect(returned).not.toContain(collected);
    expect(returned).not.toContain("session-done");
  });

  it("names keys, never a position's id", async () => {
    const answer = await applied();

    const text = JSON.stringify((await plan(ADA, { document: GROWN })).body);

    for (const position of answer.positions) expect(text).not.toContain(position.id);
    expect(text).toContain("payments/worker-3");
  });

  it("is a read: it appends nothing, stores no outcome and takes no new id", async () => {
    const answer = await applied();
    await reportIn(idOf(answer, "payments/lead"), "lead");
    const before = await world.everyValue();

    resultOf(await plan(ADA, { document: GROWN }));
    await plan(BEA, { document: GROWN });
    await plan(ADA, { document: { topology: "build" } });

    expect(await world.everyValue()).toEqual(before);
  });
});

/** TEAM whose lead may message its subtree but direct no one: the lead's grant to direct, removed. */
const NO_DIRECT = {
  ...TEAM,
  roles: {
    lead: {
      grants: [
        { may: "message", over: "subtree" },
        { may: "read_threads", over: "subtree" },
      ],
    },
  },
};

/** Sends a message of `kind` from `from` to `position` at `now`; returns its message id and its one delivery. */
async function sent(
  from: PostOptions,
  to: object,
  { kind, commandId, now }: { readonly kind: "direct" | "inform"; readonly commandId: string; readonly now: number },
): Promise<{ readonly message: string; readonly delivery: string }> {
  const answer = sentAnswer.parse(
    resultOf(
      await world.post(
        "send",
        { commandId, topology: "build", to, kind, body: "Ship the secret plan." },
        { ...from, now },
      ),
    ),
  );
  const [delivery] = answer.deliveries;
  if (delivery === undefined) throw new Error("A send with no delivery");
  return { message: answer.message, delivery };
}

describe("the directives a plan lists as standing on no grant of the document", () => {
  it("looks up both open group keys for an outstanding directive and the session holding the old grant", async () => {
    const document = {
      topology: "build",
      teams: {
        payments: {
          leads: { role: "lead", up_to: 1 },
          workers: { role: "worker", up_to: 1 },
        },
      },
    };
    await applied(document);
    async function join(name: string) {
      const { code } = issuedRoleInviteAnswer.parse(
        resultOf(
          await world.post(
            "issue_role_invite",
            { topology: "build", group: `payments/${name}`, commandId: `issue-${name}` },
            ADA,
          ),
        ),
      );
      return reportedInAnswer.parse(resultOf(await world.post("report_in", { commandId: `join-${name}`, code })));
    }
    const lead = await join("leads");
    const worker = await join("workers");
    const sender = { authorization: `Bearer ${lead.token}`, headers: { "politburo-sessions": "reads" } };
    const { message } = await sent(
      sender,
      { kind: "position", position: worker.position },
      { kind: "direct", commandId: "directive", now: 30_000 },
    );
    const changed = { ...document, roles: NO_DIRECT.roles };
    const { consequences } = await planned(changed);
    expect(consequences.olderCharters).toContainEqual({ key: lead.key, generation: lead.generation });
    expect(consequences.standingDirectives).toEqual([
      { message, sender: { key: lead.key }, recipient: { key: worker.key }, sentAt: 30_000 },
    ]);
    resultOf(await world.post("hand_over", { commandId: "leave" }, sender));
    const after = (await planned(changed)).consequences;
    expect(after.standingDirectives).toEqual([]);
    expect(after.olderCharters).not.toContainEqual({ key: lead.key, generation: lead.generation });
  });

  it("lists each directive no grant of the document covers, by message, keys and time sent, never the body", async () => {
    const answer = await applied();
    const lead = { authorization: `Bearer ${await reportIn(idOf(answer, "payments/lead"), "lead")}` };
    const toWorker = (key: string) => ({ kind: "position", position: idOf(answer, key) });
    const first = await sent(lead, toWorker("payments/worker-2"), { kind: "direct", commandId: "d-1", now: 30_000 });
    const second = await sent(lead, toWorker("payments/worker-1"), { kind: "direct", commandId: "d-2", now: 31_000 });

    const result = await plan(ADA, { document: NO_DIRECT });

    expect(topologyPlanAnswer.parse(resultOf(result)).consequences.standingDirectives).toEqual([
      {
        message: second.message,
        sender: { key: "payments/lead" },
        recipient: { key: "payments/worker-1" },
        sentAt: 31_000,
      },
      {
        message: first.message,
        sender: { key: "payments/lead" },
        recipient: { key: "payments/worker-2" },
        sentAt: 30_000,
      },
    ]);
    const text = JSON.stringify(result.body);
    expect(text).not.toContain("secret");
    for (const position of answer.positions) expect(text).not.toContain(position.id);
  });

  it("lists none while a grant of the directive's kind still reaches the recipient, though the grant is narrowed", async () => {
    const answer = await applied();
    const lead = { authorization: `Bearer ${await reportIn(idOf(answer, "payments/lead"), "lead")}` };
    const worker = { kind: "position", position: idOf(answer, "payments/worker-1") };
    await sent(lead, worker, { kind: "direct", commandId: "d-1", now: 30_000 });
    const narrowed = { ...TEAM, roles: { lead: { grants: [{ may: "direct", over: "team", to: ["worker"] }] } } };
    const elsewhere = { ...TEAM, roles: { lead: { grants: [{ may: "direct", over: "subtree", to: ["lead"] }] } } };

    expect((await planned(TEAM)).consequences.standingDirectives).toEqual([]);
    expect((await planned(narrowed)).consequences.standingDirectives).toEqual([]);
    expect((await planned(elsewhere)).consequences.standingDirectives).toHaveLength(1);
  });

  it("judges the recipient by its role in the new document, so moving it out of a grant's reach lists the directive", async () => {
    const answer = await applied();
    const lead = { authorization: `Bearer ${await reportIn(idOf(answer, "payments/lead"), "lead")}` };
    const worker = { kind: "position", position: idOf(answer, "payments/worker-1") };
    const directive = await sent(lead, worker, { kind: "direct", commandId: "d-1", now: 30_000 });
    const roles = { lead: { grants: [{ may: "direct", over: "team", to: ["worker"] }] } };
    const workers = { ...TEAM, roles };
    const reviewers = {
      topology: "build",
      teams: { payments: { lead: { role: "lead" }, worker: { role: "reviewer", count: 2 } } },
      roles: { ...roles, reviewer: { grants: [] } },
    };

    expect((await planned(workers)).consequences.standingDirectives).toEqual([]);
    expect((await planned(reviewers)).consequences.standingDirectives).toEqual([
      {
        message: directive.message,
        sender: { key: "payments/lead" },
        recipient: { key: "payments/worker-1" },
        sentAt: 30_000,
      },
    ]);
  });

  it("lists no inform, and no directive acked as finished, declined or blocked, but one acked as received", async () => {
    const answer = await applied();
    const lead = { authorization: `Bearer ${await reportIn(idOf(answer, "payments/lead"), "lead")}` };
    const asWorker = { authorization: `Bearer ${await reportIn(idOf(answer, "payments/worker-1"), "worker")}` };
    const worker = { kind: "position", position: idOf(answer, "payments/worker-1") };
    await sent(lead, worker, { kind: "inform", commandId: "inform", now: 30_000 });
    const received = await sent(lead, worker, { kind: "direct", commandId: "received", now: 31_000 });
    const acked = [];
    for (const outcome of ["finished", "declined", "blocked"] as const) {
      const directive = await sent(lead, worker, { kind: "direct", commandId: outcome, now: 32_000 });
      acked.push({ outcome, delivery: directive.delivery });
    }
    resultOf(await world.post("receive", { topology: "build", after: 0 }, asWorker));
    for (const { delivery } of [{ delivery: received.delivery }, ...acked]) {
      resultOf(await world.post("ack_receipt", { commandId: `r-${delivery}`, topology: "build", delivery }, asWorker));
    }
    for (const { outcome, delivery } of acked) {
      resultOf(
        await world.post(
          "ack_processing",
          { commandId: `p-${outcome}`, topology: "build", delivery, outcome },
          asWorker,
        ),
      );
    }

    const result = await planned(NO_DIRECT);

    expect(result.consequences.standingDirectives?.map(({ message }) => message)).toEqual([received.message]);
  });

  it("lists no directive from or to a position the document removes, which is the rule for removing positions", async () => {
    const answer = await applied(GROWN);
    const lead = { authorization: `Bearer ${await reportIn(idOf(answer, "payments/lead"), "lead")}` };
    const kept = await sent(
      lead,
      { kind: "position", position: idOf(answer, "payments/worker-1") },
      {
        kind: "direct",
        commandId: "kept",
        now: 30_000,
      },
    );
    await sent(
      lead,
      { kind: "position", position: idOf(answer, "payments/worker-3") },
      {
        kind: "direct",
        commandId: "removed",
        now: 31_000,
      },
    );
    const noLead = { topology: "build", teams: { payments: { worker: { role: "worker", count: 2 } } } };

    expect((await planned(NO_DIRECT)).consequences.standingDirectives?.map(({ message }) => message)).toEqual([
      kept.message,
    ]);
    expect((await planned(noLead)).consequences.standingDirectives).toEqual([]);
  });

  it("lists no directive an owner sent, since the grants of people's roles are built in", async () => {
    const answer = await applied();
    await reportIn(idOf(answer, "payments/worker-1"), "worker");
    await sent(
      ADA,
      { kind: "position", position: idOf(answer, "payments/worker-1") },
      {
        kind: "direct",
        commandId: "owner",
        now: 30_000,
      },
    );

    expect((await planned(NO_DIRECT)).consequences.standingDirectives).toEqual([]);
  });
});

describe("the plan's marks", () => {
  // A document is drawn as its parts, and the plan's document as the base's
  // parts with some of them drawn again, so that the two often differ in one
  // part alone: a team's lead, its workers' role or count, a second team, or
  // a role's grants. Two documents drawn apart would rarely share their teams,
  // and a change to the roles alone would almost never come up.
  // A change to the memberships always comes with a key whose role changed,
  // so this property cannot tell its mark; the test after it names each mark.
  const roleOf = fc.constantFrom("lead", "worker", "reviewer");
  const parts = fc.record({
    lead: roleOf,
    worker: roleOf,
    count: fc.integer({ min: 1, max: 3 }),
    review: fc.boolean(),
    grants: fc.boolean(),
  });
  type Parts = typeof parts extends fc.Arbitrary<infer T> ? T : never;
  // What each position of the base holds, drawn by its place in key order: a
  // session, mail, both or neither, so a key removed is refused for what
  // holds it or retired.
  const holds = fc.array(fc.constantFrom("none", "session", "mail", "both"), { minLength: 5, maxLength: 5 });
  const pairs = fc
    .tuple(parts, parts, fc.subarray(["lead", "worker", "count", "review", "grants"] as const))
    .map(([base, other, redrawn]): readonly [Parts, Parts] => [
      base,
      { ...base, ...Object.fromEntries(redrawn.map((part) => [part, other[part]])) },
    ]);
  function documentOf({ lead, worker, count, review, grants }: Parts): object {
    const payments = { lead: { role: lead }, worker: { role: worker, count } };
    return {
      topology: "build",
      teams: review ? { payments, review: { reviewer: { role: "reviewer" } } } : { payments },
      roles: { reviewer: { grants: grants ? [{ may: "message", over: "team" }] : [] } },
    };
  }

  it("marks every change taken exactly when an apply on the plan's base goes through, and the first refused is the refusal's detail", async () => {
    await fc.assert(
      fc.asyncProperty(pairs, holds, async ([baseParts, nextParts], held) => {
        const base = documentOf(baseParts);
        const next = documentOf(nextParts);
        const own = httpWorld();
        try {
          own.host.identity.signIn("ada-credential", "ada");
          const applied = appliedTopologyAnswer.parse(
            resultOf(
              await own.post(
                "apply_topology",
                { commandId: "base", topology: "build", baseVersion: 0, document: base },
                ADA,
              ),
            ),
          );
          for (const [index, { id }] of applied.positions.entries()) {
            const drawn = held[index] ?? "none";
            if (drawn === "session" || drawn === "both") {
              const issued = await own.post(
                "issue_enrolment_code",
                { commandId: `issue-${index}`, topology: "build", position: id },
                ADA,
              );
              const { code } = issuedEnrolmentCodeAnswer.parse(resultOf(issued));
              resultOf(await own.post("report_in", { commandId: `report-${index}`, code }, { now: 20_000 }));
            }
            if (drawn === "mail" || drawn === "both") {
              const to = { kind: "position", position: id };
              const body = { commandId: `send-${index}`, topology: "build", to, kind: "direct", body: "Ship it." };
              resultOf(await own.post("send", body, { ...ADA, now: 30_000 }));
            }
          }
          const plan = topologyPlanAnswer.parse(
            resultOf(await own.post("plan_topology", { topology: "build", document: next }, ADA)),
          );
          const answer = await own.post(
            "apply_topology",
            {
              commandId: "next",
              topology: "build",
              baseVersion: plan.baseVersion,
              document: next,
              planHash: plan.hash,
            },
            ADA,
          );
          // A key removed is taken whatever was drawn to hold its position,
          // since a session's is drained and mail goes back once it retires.
          for (const change of plan.changes) {
            if (change.change !== "position_removed") continue;
            expect(change.mark).toBe("taken");
          }
          const refused = plan.changes.find(({ mark }) => mark === "refused");
          if (refused === undefined) {
            expect(answer.status).toBe(200);
          } else {
            const { mark: _mark, ...detail } = refused;
            expect({ status: answer.status, body: answer.body }).toEqual({
              status: 409,
              body: { error: { code: "topology_reapply_not_supported", detail } },
            });
          }
        } finally {
          own.dispose();
        }
      }),
    );
  }, 240_000);

  it("marks a key removed taken whether a session was bound to it, it holds mail, or neither", async () => {
    const answer = await applied(GROWN);
    await reportIn(idOf(answer, "payments/worker-1"), "worker-1");
    await sent(
      ADA,
      { kind: "position", position: idOf(answer, "payments/worker-2") },
      {
        kind: "direct",
        commandId: "to-worker-2",
        now: 30_000,
      },
    );

    const marks = (await planned({ topology: "build", teams: { payments: { lead: { role: "lead" } } } })).changes;

    expect(marks).toEqual([
      { change: "position_removed", key: "payments/worker-1", mark: "taken" },
      { change: "position_removed", key: "payments/worker-2", mark: "taken" },
      { change: "position_removed", key: "payments/worker-3", mark: "taken" },
      { change: "memberships", mark: "taken" },
      { change: "roles", mark: "taken" },
    ]);
  });

  it("marks a key added, a key removed and a charter's sources taken, and a key whose role changed refused", async () => {
    const answer = await applied();
    // A session holds the second worker, whose removal drains it.
    await reportIn(idOf(answer, "payments/worker-2"), "worker-2");
    const changed = {
      topology: "build",
      teams: {
        payments: { lead: { role: "lead" }, worker: { role: "lead", count: 1 }, assistant: { role: "worker" } },
        review: { reviewer: { role: "reviewer" } },
      },
      roles: { reviewer: { grants: [] } },
    };

    const marks = (await planned(changed)).changes.map(({ change, mark }) => [change, mark]);

    expect(marks).toEqual([
      ["position_added", "taken"],
      ["position_added", "taken"],
      ["position_role_changed", "refused"],
      ["position_removed", "taken"],
      ["teams", "taken"],
      ["memberships", "taken"],
      ["roles", "taken"],
    ]);
  });
});

describe("the plan's hash", () => {
  it("is the same over mail and bindings that changed, since it covers only the base and the two documents", async () => {
    const answer = await applied();
    const first = (await planned(GROWN)).hash;
    const lead = await reportIn(idOf(answer, "payments/lead"), "lead");
    await direct(lead, idOf(answer, "payments/worker-1"), "send");

    expect((await planned(GROWN)).hash).toBe(first);
  });

  it("is the same for one topology written in another order", async () => {
    await applied();
    const reordered = {
      teams: { payments: { worker: { count: 3, role: "worker" }, lead: { role: "lead" } } },
      topology: "build",
    };

    expect((await planned(reordered)).hash).toBe((await planned(GROWN)).hash);
  });

  it("changes with the document", async () => {
    await applied();

    expect((await planned(GROWN)).hash).not.toBe((await planned(TEAM)).hash);
  });

  it("changes with the base version, for the same document", async () => {
    await applied();
    const first = (await planned(GROWN)).hash;
    await applied(TEAM, 1);

    const after = await planned(GROWN);
    expect(after.baseVersion).toBe(2);
    expect(after.hash).not.toBe(first);
  });
});

describe("refusals", () => {
  const NOT_OWNER = { status: 403, body: { error: { code: "topology_plan_not_owner" } } };

  it("refuses a person who is not an owner, saying nothing of the topology or the document", async () => {
    await applied();

    expect(refusal(await plan(BEA))).toEqual(NOT_OWNER);
    expect(refusal(await plan(BEA, { document: { topology: "build" } }))).toEqual(NOT_OWNER);
  });

  it("refuses a topology never applied the same way, to anyone, so its existence is not told", async () => {
    await applied();

    expect(refusal(await plan(ADA, { topology: "never", document: { ...TEAM, topology: "never" } }))).toEqual(
      NOT_OWNER,
    );
    expect(refusal(await plan(BEA, { topology: "never" }))).toEqual(NOT_OWNER);
  });

  it("refuses a document that is not a topology, as an apply does", async () => {
    await applied();

    const refused = refusal(await plan(ADA, { document: { topology: "build" } }));
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({ error: { code: "topology_invalid" } });
  });

  it("refuses a document naming another topology", async () => {
    await applied();

    expect(refusal(await plan(ADA, { document: { ...TEAM, topology: "other" } }))).toEqual({
      status: 422,
      body: { error: { code: "topology_name_mismatch" } },
    });
  });

  it("refuses a request with a command id, since a plan is no command", async () => {
    await applied();

    expect(refusal(await plan(ADA, { commandId: "plan" })).status).toBe(400);
  });
});

describe("the plan's hash in two workspaces", () => {
  /** TEAM with one worker, a version 1 of another workspace. */
  const SMALL = { topology: "build", teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } };
  let other: HttpWorld;
  beforeEach(() => {
    other = httpWorld();
    other.host.identity.signIn("ada-credential", "ada");
  });
  afterEach(() => other.dispose());

  async function planIn(target: HttpWorld, document: object): Promise<TopologyPlanAnswer> {
    return topologyPlanAnswer.parse(resultOf(await target.post("plan_topology", { topology: "build", document }, ADA)));
  }

  it("differs for one file planned over two different version 1 documents, and the first is stale in the second", async () => {
    await applied();
    resultOf(
      await other.post(
        "apply_topology",
        { commandId: "apply-0", topology: "build", baseVersion: 0, document: SMALL },
        ADA,
      ),
    );

    const here = await planIn(world, GROWN);
    const there = await planIn(other, GROWN);
    const refused = refusal(
      await other.post(
        "apply_topology",
        { commandId: "guarded", topology: "build", baseVersion: 1, document: GROWN, planHash: here.hash },
        ADA,
      ),
    );

    expect([here.baseVersion, there.baseVersion]).toEqual([1, 1]);
    expect(here.hash).not.toBe(there.hash);
    expect(refused).toEqual({ status: 409, body: { error: { code: "topology_plan_stale", current: there.hash } } });
  });
});

describe("an apply through the boundary that names the plan's hash", () => {
  function applyNaming(planHash: string, commandId = "again"): Promise<Answer> {
    return world.post(
      "apply_topology",
      { commandId, topology: "build", baseVersion: 1, document: GROWN, planHash },
      ADA,
    );
  }

  it("goes through with the hash the plan gave", async () => {
    await applied();
    const { hash } = await planned(GROWN);

    const answer = appliedTopologyAnswer.parse(resultOf(await applyNaming(hash)));

    expect(answer.version).toBe(2);
  });

  it("is 409 topology_plan_stale, with the current hash, once another apply has moved the version", async () => {
    await applied();
    const { hash } = await planned(GROWN);
    await applied(TEAM, 1);
    const current = (await planned(GROWN)).hash;

    const refused = refusal(
      await world.post(
        "apply_topology",
        { commandId: "late", topology: "build", baseVersion: 2, document: GROWN, planHash: hash },
        ADA,
      ),
    );

    expect(refused).toEqual({
      status: 409,
      body: {
        error: { code: "topology_plan_stale", current },
      },
    });
  });

  it("refuses a hash with no plan hash's shape as request_invalid, before anything is decided", async () => {
    await applied();
    const { hash } = await planned(GROWN);

    for (const shapeless of [hash.toUpperCase(), hash.slice(1), `${hash}0`, ""]) {
      expect(refusal(await applyNaming(shapeless, `shapeless-${shapeless.length}`))).toEqual({
        status: 400,
        body: { error: { code: "request_invalid", path: ["planHash"] } },
      });
    }
  });
});

describe("an apply that names a plan's hash, when a session binds or is replaced between the plan and the apply (#259)", () => {
  /** TEAM with one worker: it removes `payments/worker-2`. */
  const SHRUNK = {
    topology: "build",
    teams: { payments: { lead: { role: "lead" }, worker: { role: "worker", count: 1 } } },
  };
  const REMOVED = "payments/worker-2";

  async function plannedShrunk(terminate?: readonly string[]): Promise<TopologyPlanAnswer> {
    return topologyPlanAnswer.parse(
      resultOf(await plan(ADA, { document: SHRUNK, ...(terminate === undefined ? {} : { terminate }) })),
    );
  }

  function applyShrunk(planHash: string, terminate?: readonly string[]): Promise<Answer> {
    return world.post(
      "apply_topology",
      {
        commandId: "shrink",
        topology: "build",
        baseVersion: 1,
        document: SHRUNK,
        planHash,
        ...(terminate === undefined ? {} : { terminate }),
      },
      ADA,
    );
  }

  /** Expects `answer` to be refused as a changed plan, carrying the hash a plan made now gives, with nothing appended. */
  async function refusedAsStale(
    answer: () => Promise<Answer>,
    terminate: readonly string[] | undefined,
  ): Promise<void> {
    // One call at a time: two harness calls at once lock the SQLite file.
    const before = await world.log();
    const refused = refusal(await answer());
    const current = (await plannedShrunk(terminate)).hash;

    expect(refused).toEqual({ status: 409, body: { error: { code: "topology_plan_stale", current } } });
    expect(await world.log()).toEqual(before);
  }

  it("refuses a session bound to a key to terminate after the plan, which showed none", async () => {
    const answer = await applied();
    const { hash } = await plannedShrunk([REMOVED]);
    await reportIn(idOf(answer, REMOVED), "joined");

    await refusedAsStale(() => applyShrunk(hash, [REMOVED]), [REMOVED]);
  });

  it("refuses a key to terminate whose session was replaced after the plan, which showed another session", async () => {
    const answer = await applied();
    await reportIn(idOf(answer, REMOVED), "first");
    const { hash } = await plannedShrunk([REMOVED]);
    await reportIn(idOf(answer, REMOVED), "second");

    await refusedAsStale(() => applyShrunk(hash, [REMOVED]), [REMOVED]);
  });

  it("refuses a session bound after the plan to a key the plan said would retire", async () => {
    const answer = await applied();
    const { hash, consequences } = await plannedShrunk();
    expect(consequences.positions.find(({ key }) => key === REMOVED)).toMatchObject({ bound: false });
    await reportIn(idOf(answer, REMOVED), "joined");

    await refusedAsStale(() => applyShrunk(hash), undefined);
  });

  it("goes through for a drained key whose session was replaced after the plan, since a drain is for whichever session is there", async () => {
    const answer = await applied();
    await reportIn(idOf(answer, REMOVED), "first");
    const { hash } = await plannedShrunk();
    await reportIn(idOf(answer, REMOVED), "second");

    const done = appliedTopologyAnswer.parse(resultOf(await applyShrunk(hash)));

    expect(done.version).toBe(2);
  });
});
