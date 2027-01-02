import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type Answer,
  type HttpWorld,
  httpWorld,
  type PostOptions,
  resultOf,
} from "../../test-support/http/http-world.ts";
import { command, made } from "../../test-support/topology/topology-world.ts";
import type { NewEvent } from "../event/event.ts";
import { grantSet } from "../grant-set/grant-set.ts";
import {
  type AppliedTopologyAnswer,
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  issuedRoleInviteAnswer,
  type ListedPositionsAnswer,
  listedPositionsAnswer,
  receivedAnswer,
  reportedInAnswer,
  sentAnswer,
  topologyPlanAnswer,
} from "../http-operations/http-operations.ts";
import type { JsonObject } from "../json/json.ts";
import { positionId } from "../position-id/position-id.ts";
import { instant } from "../time/time.ts";
import type { PositionIdEntry, TopologyApplied } from "../topology/topology.ts";
import { normaliseTopology } from "../topology-document/topology-document.ts";
import type { PositionKey } from "../topology-document/topology-names.ts";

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
const READS_CHARTER = { "politburo-charter": "reads" } as const;
const BEA = { person: "bea-credential" } as const;

/** A lead and two workers in one team, `payments`. */
const TEAM = {
  topology: "build",
  teams: { payments: { lead: { role: "lead" }, worker: { role: "worker", count: 2 } } },
};

/** When the lead's session reports in, in the tests that bind it. */
const REPORTED_AT = 20_000;
/**
 * How long after the time kept a position reads present, as the route is
 * expected to apply it: the window, 15 minutes, plus the minute by which the
 * time kept may lag the last contact.
 */
const WINDOW = 960_000;
/** A listener's gap: the presence window and the ask's granularity, five minutes, since the ask kept may lag the last ask by that much. */
const LISTENER_GAP = 1_200_000;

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

/** Reports in over HTTP as {@link reportIn} does; returns the session token and the listener's mailbox token. */
async function reportInListening(
  position: string,
  name: string,
): Promise<{ readonly token: string; readonly listener: string }> {
  const code = await codeFor(position, `issue-${name}`);
  const answer = await world.post("report_in", { commandId: `report-${name}`, code }, { now: REPORTED_AT });
  const reported = reportedInAnswer.parse(resultOf(answer));
  return { token: reported.token, listener: reported.mailboxToken.text };
}

/** Reports in through the core's own operation, past the boundary, so no contact is recorded: a binding never heard from. */
async function boundUnheard(position: string, name: string): Promise<void> {
  const code = await codeFor(position, `issue-${name}`);
  const reported = await world.core((core, host, context) =>
    core.reportIn(host, {
      command: { commandId: made(core.commandId(`report-${name}`)), code: new core.Secret(code) },
      context,
      returns: "passed_over",
    }),
  );
  if (!reported.ok) throw new Error(`The report-in was refused: ${reported.error.code}`);
}

function list(from: PostOptions, body: object = {}): Promise<Answer> {
  return world.post("list_positions", { topology: "build", after: 0, ...body }, from);
}

/** An owner's list as a CLI from #205 asks for it, saying it reads the charter header, so its answer holds `mail`. */
async function listed(now: number, body: object = {}): Promise<ListedPositionsAnswer> {
  return listedPositionsAnswer.parse(resultOf(await list({ ...ADA, now, headers: READS_CHARTER }, body)));
}

async function listedOne(position: string, now: number): Promise<ListedPositionsAnswer["positions"][number]> {
  const found = (await listed(now)).positions.find((each) => each.id === position);
  if (found === undefined) throw new Error(`Position ${position} is not listed`);
  const tree = await world.core(
    (core, host, context) => core.workspaceTree(host, { person: "ada", now: context.now }),
    now,
  );
  const row = tree?.topologies.find((t) => t.name === "build")?.positions.find((p) => p.id === position);
  expect(row).toBeDefined();
  for (const field of ["present", "lastHeardAt", "generation", "drainingSince", "drainEndsBy", "retiredIn"] as const)
    expect(row?.[field]).toEqual(found[field]);
  for (const field of ["listening", "lastAskedAt", "unread", "unattended", "reason", "takenUnfinished"] as const)
    expect(row?.[field]).toEqual(found.mail?.[field]);
  return found;
}

/**
 * Retires `position`, which no session holds, as a re-apply to version 2
 * would, and rebuilds the position list, since an event appended outside
 * `handle` reaches no projector.
 */
async function retire(position: string): Promise<void> {
  await world.core((core, host, context) =>
    host.storage.transaction(async (tx) => {
      await core.appendEvents(tx, {
        stream: { kind: "position", id: position },
        expectedVersion: 1,
        recordedAt: context.now,
        events: [
          {
            type: "PositionRetired",
            v: 1,
            stream: { kind: "position", id: position },
            assertedBy: { kind: "control_plane" },
            occurredAt: context.now,
            commandId: made(core.commandId(`retire-${position}`)),
            payload: { topologyVersion: 2 },
          },
        ],
      });
      await core.rebuildProjector(tx, { projector: core.positionListProjector, at: context.now });
    }),
  );
}

/** What an owner is shown of a position no mail has come to and whose session never asked for any. */
const NO_MAIL = { unread: 0, listening: false, unattended: false } as const;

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
        mail: NO_MAIL,
        sentInDay: 0,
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
      // An owner may direct every position, so none says how.
      expect(Object.hasOwn(position, "addressing")).toBe(false);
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
      mail: NO_MAIL,
      sentInDay: 0,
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

describe("an owner sees whether each position's mail is read", () => {
  /** When the lead sends the worker its first message. */
  const SENT_AT = REPORTED_AT + 60_000;

  type Staffed = { readonly lead: string; readonly worker: string; readonly idle: string; readonly token: string };

  /** The lead and the first worker reported in; the second worker has no session. Returns their ids and the lead's token. */
  async function staffed(): Promise<Staffed & { readonly workerToken: string; readonly workerListener: string }> {
    const { positions } = await applied();
    const id = (key: string) => {
      const found = positions.find((position) => position.key === key);
      if (found === undefined) throw new Error(`No position ${key}`);
      return found.id;
    };
    const [lead, worker, idle] = [id("payments/lead"), id("payments/worker-1"), id("payments/worker-2")];
    const token = await reportIn(lead, "lead");
    const { token: workerToken, listener: workerListener } = await reportInListening(worker, "worker");
    return { lead, worker, idle, token, workerToken, workerListener };
  }

  /** The lead directs `to`, at `now`, under a command id of its own; returns the delivery. */
  async function direct(token: string, to: string, commandId: string, now: number): Promise<string> {
    const answer = await world.post(
      "send",
      { commandId, topology: "build", to: { kind: "position", position: to }, kind: "direct", body: "hello" },
      { authorization: `Bearer ${token}`, now },
    );
    const [delivery] = sentAnswer.parse(resultOf(answer)).deliveries;
    if (delivery === undefined) throw new Error("The send made no delivery");
    return delivery;
  }

  /** The worker's listener asks for its mail at `now`, under its mailbox token, which hands over what waits; returns the deliveries. */
  async function receive(listener: string, now: number): Promise<readonly string[]> {
    const answer = await world.post(
      "receive",
      { topology: "build", after: 0 },
      { authorization: `Bearer ${listener}`, now },
    );
    return receivedAnswer.parse(resultOf(answer)).notices.map((notice) => notice.delivery);
  }

  function ackReceipt(token: string, delivery: string, now: number): Promise<Answer> {
    return world.post(
      "ack_receipt",
      { commandId: `receipt-${delivery}`, topology: "build", delivery },
      { authorization: `Bearer ${token}`, now },
    );
  }

  it("shows mail never handed over as unread since it was sent, and marks it only once it has waited past the gap", async () => {
    const { lead, worker, token } = await staffed();
    await direct(token, worker, "send", SENT_AT);

    expect((await listedOne(worker, SENT_AT + 15 * 60_000)).mail).not.toHaveProperty("reason");
    expect((await listedOne(worker, SENT_AT + WINDOW)).mail).toEqual({
      unread: 1,
      oldestUnreadAt: SENT_AT,
      listening: false,
      unattended: false,
    });
    expect((await listedOne(worker, SENT_AT + WINDOW + 1)).mail).toEqual({
      unread: 1,
      oldestUnreadAt: SENT_AT,
      listening: false,
      unattended: true,
      reason: "unread_without_listener",
    });
    // The worker's session is still present: a heartbeat would keep it so, and it says nothing of its mail.
    expect(await listedOne(worker, SENT_AT)).toMatchObject({ present: true });
    expect((await listedOne(lead, SENT_AT + WINDOW + 1)).mail).toEqual(NO_MAIL);
  });

  it("counts mail handed over and never acknowledged as unread, from when it was sent", async () => {
    const { worker, token, workerListener } = await staffed();
    const delivery = await direct(token, worker, "send", SENT_AT);
    const askedAt = SENT_AT + 60_000;

    expect(await receive(workerListener, askedAt)).toEqual([delivery]);

    expect((await listedOne(worker, askedAt)).mail).toEqual({
      unread: 1,
      oldestUnreadAt: SENT_AT,
      lastAskedAt: askedAt,
      listening: true,
      unattended: false,
    });
  });

  it("does not mark mail waiting past the gap while the listener asks, and marks it a millisecond after the listener's gap", async () => {
    const { worker, token, workerListener } = await staffed();
    await direct(token, worker, "send", SENT_AT);
    const askedAt = SENT_AT + 60_000;
    await receive(workerListener, askedAt);

    expect((await listedOne(worker, askedAt + LISTENER_GAP)).mail).toEqual({
      unread: 1,
      oldestUnreadAt: SENT_AT,
      lastAskedAt: askedAt,
      listening: true,
      unattended: false,
    });
    expect((await listedOne(worker, askedAt + LISTENER_GAP + 1)).mail).toEqual({
      unread: 1,
      oldestUnreadAt: SENT_AT,
      lastAskedAt: askedAt,
      listening: false,
      unattended: true,
      reason: "unread_without_listener",
    });
  });

  it("shows a listener gone, with no mail waiting, as not listening and not marked", async () => {
    const { worker, workerListener } = await staffed();
    const askedAt = SENT_AT;
    await receive(workerListener, askedAt);

    expect((await listedOne(worker, askedAt + LISTENER_GAP + 1)).mail).toEqual({
      unread: 0,
      lastAskedAt: askedAt,
      listening: false,
      unattended: false,
    });
  });

  it("counts no delivery whose receipt was acknowledged, and gives the oldest of those left", async () => {
    const { worker, token, workerToken, workerListener } = await staffed();
    const first = await direct(token, worker, "first", SENT_AT);
    const second = await direct(token, worker, "second", SENT_AT + 1_000);
    await receive(workerListener, SENT_AT + 60_000);

    resultOf(await ackReceipt(workerToken, first, SENT_AT + 61_000));

    expect((await listedOne(worker, SENT_AT + 61_000)).mail).toMatchObject({
      unread: 1,
      oldestUnreadAt: SENT_AT + 1_000,
    });

    resultOf(await ackReceipt(workerToken, second, SENT_AT + 62_000));
    resultOf(
      await world.post(
        "ack_processing",
        { commandId: "done", topology: "build", delivery: second, outcome: "finished" },
        { authorization: `Bearer ${workerToken}`, now: SENT_AT + 63_000 },
      ),
    );

    const { mail } = await listedOne(worker, SENT_AT + 63_000);
    expect(mail).toEqual({ unread: 0, lastAskedAt: SENT_AT + 60_000, listening: true, unattended: false });
    expect(mail !== undefined && Object.hasOwn(mail, "oldestUnreadAt")).toBe(false);
  });

  it("marks mail waiting past the gap for a position no session holds", async () => {
    const { idle, token } = await staffed();
    await direct(token, idle, "send", SENT_AT);

    expect(await listedOne(idle, SENT_AT + WINDOW + 1)).toMatchObject({
      present: false,
      mail: {
        unread: 1,
        oldestUnreadAt: SENT_AT,
        listening: false,
        unattended: true,
        reason: "unread_without_listener",
      },
    });
  });

  it("counts mail an earlier session acked the receipt of as unread by the session now bound, until that session acks it", async () => {
    const { worker, token, workerToken, workerListener } = await staffed();
    const delivery = await direct(token, worker, "send", SENT_AT);
    await receive(workerListener, SENT_AT + 60_000);
    resultOf(await ackReceipt(workerToken, delivery, SENT_AT + 61_000));
    expect((await listedOne(worker, SENT_AT + 61_000)).mail).toMatchObject({ unread: 0 });

    // A second session replaces the first and never listens: it has not read the mail the first acked.
    const replacedAt = SENT_AT + 120_000;
    const second = await reportIn(worker, "second", replacedAt);

    expect((await listedOne(worker, SENT_AT + WINDOW + 1)).mail).toEqual({
      unread: 1,
      oldestUnreadAt: SENT_AT,
      listening: false,
      unattended: true,
      reason: "unread_without_listener",
    });

    resultOf(await ackReceipt(second, delivery, replacedAt + 1_000));

    expect((await listedOne(worker, SENT_AT + WINDOW + 1)).mail).toEqual({
      unread: 0,
      listening: false,
      unattended: false,
    });
  });

  /**
   * How the released CLI, 0.4.1, reads an owner's list, copied from its
   * published build: strict, with no `mail`, and blind to the charter
   * header, which it does not send.
   */
  const RELEASED = z.strictObject({
    result: z.strictObject({
      positions: z.array(
        z.strictObject({
          id: z.string(),
          key: z.string(),
          team: z.string(),
          role: z.string(),
          generation: z.int().exactOptional(),
          lastHeardAt: z.int().exactOptional(),
          present: z.boolean(),
          addressing: z.enum(["self", "direct", "message"]).exactOptional(),
        }),
      ),
      next: z.int(),
      more: z.boolean(),
    }),
  });

  describe.each(["numbered", "group"])("a retired %s position", (origin) => {
    it.each(["hand_over", "end_drain", "expiry", "termination", "interrupted hand-over"])(
      "separates waiting and unfinished mail after %s",
      async (end) => {
        const topology = "build";
        const group = origin === "group";
        const worker = group ? { role: "worker", up_to: 1 } : { role: "worker", count: 2 };
        const initial = await applied({ topology, teams: { payments: { worker } } });
        const code = group
          ? issuedRoleInviteAnswer.parse(
              resultOf(
                await world.post("issue_role_invite", { commandId: "invite", topology, group: "payments/worker" }, ADA),
              ),
            ).code
          : await codeFor(initial.positions.find((p) => p.key === "payments/worker-2")?.id ?? "", "issue");
        const { position, token } = reportedInAnswer.parse(
          resultOf(await world.post("report_in", { commandId: "join", code })),
        );
        const session = { authorization: `Bearer ${token}` };
        const interrupted = end === "interrupted hand-over";
        const waitingLimit = 50 * 60_000;
        const deadline = 10_000 + waitingLimit;
        const send = async (to: { readonly kind: string }, state: "waiting" | "taken") => {
          const commandId = `${state}-${to.kind}`;
          const [delivery] = sentAnswer.parse(
            resultOf(
              await world.post(
                "send",
                {
                  commandId,
                  topology,
                  to,
                  kind: "inform",
                  body: "Hello",
                  ...(interrupted ? { collectWithin: state === "waiting" ? waitingLimit : 15 * 60_000 } : {}),
                },
                { ...ADA, headers: { "politburo-sessions": "reads" } },
              ),
            ),
          ).deliveries;
          if (!delivery) throw new Error("Missing delivery");
          return delivery;
        };
        const expected = [];
        for (const to of [
          { kind: "position", position },
          { kind: "session", position, generation: 1 },
        ]) {
          expected.push(await send(to, "waiting"));
          const delivery = await send(to, "taken");
          resultOf(await world.post("fetch", { topology, delivery }, session));
          resultOf(await world.post("ack_receipt", { commandId: `receipt-${to.kind}`, topology, delivery }, session));
          if (group || to.kind === "session") expected.push(delivery);
        }
        const document = { topology, teams: { payments: {} } };
        const options =
          end === "termination" ? { terminate: "removed" } : end === "expiry" ? { drainLimit: 900_000 } : {};
        const request = { topology, document, ...options };
        const reader = { ...ADA, headers: READS_CHARTER };
        const plan = topologyPlanAnswer.parse(resultOf(await world.post("plan_topology", request, reader)));
        resultOf(
          await world.post(
            "apply_topology",
            { ...request, commandId: "remove", baseVersion: 1, planHash: plan.hash },
            reader,
          ),
        );
        if (interrupted) {
          // Retirement commits before returns. Stop the first return to observe both kinds of receipt.
          await world.core((_, host) =>
            host.storage.transaction((tx) =>
              tx.exec(
                "CREATE TRIGGER interrupt_return BEFORE INSERT ON events WHEN NEW.type = 'DeliveryReturned' BEGIN SELECT RAISE(ABORT, 'cut off'); END",
                [],
              ),
            ),
          );
          await expect(
            world.core((core, host, context) =>
              core.handOver(host, {
                command: { commandId: command("cut-off"), position: made(positionId(position)), generation: 1 },
                context,
              }),
            ),
          ).rejects.toThrow("cut off");
          await world.core((_, host) => host.storage.transaction((tx) => tx.exec("DROP TRIGGER interrupt_return", [])));
          // Receipts with an earlier limit never supply the waiting deadline.
          expect((await listedOne(position, deadline)).mail).toEqual({
            ...NO_MAIL,
            earliestCollectBy: deadline,
            unread: 2,
            oldestUnreadAt: 10_000,
            unattended: true,
            reason: "unread_without_listener",
            takenUnfinished: group ? 0 : 1,
          });
          expect((await listedOne(position, deadline + 1)).mail).toEqual({
            ...NO_MAIL,
            takenUnfinished: group ? 0 : 1,
          });
          expect(
            await world.post("end_drain", { commandId: "retry", topology, position }, { ...ADA, now: deadline + 2 }),
          ).toMatchObject({
            status: 409,
            body: { error: { code: "position_retired" } },
          });
        }
        if (end === "hand_over") resultOf(await world.post("hand_over", { commandId: "leave" }, session));
        if (end === "end_drain") resultOf(await world.post("end_drain", { commandId: "end", topology, position }, ADA));
        for (const now of interrupted ? [10_000_000] : [910_001, 2_000_000, 10_000_000]) {
          await world.core(
            (core, host, context) =>
              core.runDue(host, {
                context,
                passedOver: ({ error }) => {
                  throw error;
                },
              }),
            now,
          );
        }
        const row = await listedOne(position, 10_000_000);
        expect(row.retiredIn).toBe(2);
        expect(row.mail).toEqual({ ...NO_MAIL, takenUnfinished: group ? 0 : 1 });
        const log = await world.log();
        expect(
          log
            .filter((e) => e.type === "DeliveryReturned")
            .map((e) => e.stream.id)
            .sort(),
        ).toEqual(expected.sort());
        expect(log.some((e) => e.type === "PositionAskLapsed")).toBe(false);
        expect(world.host.tellPeople.told).toEqual([]);
        // The charter-aware CLI before #696 strips additional keys in its mail schema.
        const previous = z
          .object({
            unread: z.int().min(0),
            oldestUnreadAt: z.int().exactOptional(),
            earliestCollectBy: z.int().exactOptional(),
            lastAskedAt: z.int().exactOptional(),
            listening: z.boolean(),
            unattended: z.boolean(),
          })
          .refine((mail) => (mail.unread === 0) === (mail.oldestUnreadAt === undefined));
        expect(previous.parse(row.mail)).toEqual(NO_MAIL);
        const legacy = RELEASED.parse((await list(ADA)).body);
        expect(legacy.result.positions.find((p) => p.id === position)).not.toHaveProperty("mail");
      },
    );
  });
  it("serves a request that does not say it reads the charter header as before, with no mail, which 0.4.1 reads", async () => {
    const { worker, token } = await staffed();
    await direct(token, worker, "send", SENT_AT);
    const now = SENT_AT + WINDOW + 1;

    const released = await list({ ...ADA, now });
    const read = RELEASED.parse(released.body);

    expect(read.result.positions.map((position) => Object.hasOwn(position, "mail"))).toEqual([false, false, false]);
    expect(read.result.positions.find((position) => position.id === worker)).toMatchObject({ generation: 1 });
    const told = (await listedOne(worker, now)).mail;
    expect(told).toMatchObject({ unread: 1, unattended: true, reason: "unread_without_listener" });
    // The same list asked for by a CLI that reads the header holds `mail`, which 0.4.1 would refuse.
    const current = await list({ ...ADA, now, headers: READS_CHARTER });
    expect(RELEASED.safeParse(current.body).success).toBe(false);
  });

  it("does not read an earlier session's ask as the current binding's", async () => {
    const { worker, token, workerListener } = await staffed();
    // Within the gap of the list's time, so the ask would read as listening were it the current binding's.
    await receive(workerListener, SENT_AT + 60_000);
    await boundUnheard(worker, "second");
    await direct(token, worker, "send", SENT_AT);

    const { mail } = await listedOne(worker, SENT_AT + WINDOW + 1);

    expect(mail).toEqual({
      unread: 1,
      oldestUnreadAt: SENT_AT,
      listening: false,
      unattended: true,
      reason: "unread_without_listener",
    });
    expect(mail !== undefined && Object.hasOwn(mail, "lastAskedAt")).toBe(false);
  });

  it("is read by a client only when its count and its oldest time agree", () => {
    const answer = (mail: object) => ({
      positions: [{ id: "p", key: "k", team: "t", role: "r", present: false, mail }],
      next: 1,
      more: false,
    });
    const watch = { listening: false, unattended: false };
    const old = { ...watch, unread: 0, unattended: true };
    expect(listedPositionsAnswer.parse(answer(old)).positions[0]?.mail).toEqual(old);
    const future = listedPositionsAnswer.parse(answer({ ...old, reason: "unknown" })).positions[0]?.mail;
    expect(future).toEqual(old);
    expect(future).not.toHaveProperty("reason");
    for (const reason of [null, 1, false, [], {}]) {
      expect(listedPositionsAnswer.safeParse(answer({ ...old, reason })).success).toBe(false);
    }
    expect(listedPositionsAnswer.safeParse(answer({ ...watch, unread: 0 })).success).toBe(true);
    expect(listedPositionsAnswer.safeParse(answer({ ...watch, unread: 2, oldestUnreadAt: 5 })).success).toBe(true);
    expect(listedPositionsAnswer.safeParse(answer({ ...watch, unread: 3 })).success).toBe(false);
    expect(listedPositionsAnswer.safeParse(answer({ ...watch, unread: 0, oldestUnreadAt: 5 })).success).toBe(false);
  });
});

describe("an owner is given the link of each position's session", () => {
  const LINK = "https://example.test/code/session_lead";
  const LINKED = { "politburo-session-link": LINK } as const;

  /** Reports in over HTTP with the session's link in its header, as {@link reportIn} does; returns the session token. */
  async function reportInLinked(position: string, name: string, link: string = LINK): Promise<string> {
    const code = await codeFor(position, `issue-${name}`);
    const answer = await world.post(
      "report_in",
      { commandId: `report-${name}`, code },
      { now: REPORTED_AT, headers: { "politburo-session-link": link } },
    );
    return reportedInAnswer.parse(resultOf(answer)).token;
  }

  async function lead(): Promise<string> {
    const [position] = (await applied()).positions;
    if (position === undefined) throw new Error("The apply made no position");
    return position.id;
  }

  it("gives the link report-in carried, and none for a position whose session gave none", async () => {
    const id = await lead();
    await reportInLinked(id, "lead");

    const answer = await listed(REPORTED_AT);

    expect(answer.positions.map((each) => each.link)).toEqual([LINK, undefined, undefined]);
    expect(answer.positions.slice(1).map((each) => Object.hasOwn(each, "link"))).toEqual([false, false]);
  });

  it("gives the link a later call carried, under a session token or a listener's mailbox token", async () => {
    const id = await lead();
    const { token, listener } = await reportInListening(id, "lead");
    expect(Object.hasOwn(await listedOne(id, REPORTED_AT), "link")).toBe(false);

    await world.post("heartbeat", {}, { authorization: `Bearer ${token}`, now: REPORTED_AT + 1, headers: LINKED });
    expect((await listedOne(id, REPORTED_AT + 1)).link).toBe(LINK);

    const other = "https://example.test/code/session_again";
    await world.post(
      "receive",
      { topology: "build", after: 0 },
      { authorization: `Bearer ${listener}`, now: REPORTED_AT + 2, headers: { "politburo-session-link": other } },
    );
    expect((await listedOne(id, REPORTED_AT + 2)).link).toBe(other);
  });

  it("passes over a header that does not check, and serves the call as before", async () => {
    const id = await lead();
    const token = await reportIn(id, "lead");

    const answer = await world.post(
      "heartbeat",
      {},
      {
        authorization: `Bearer ${token}`,
        now: REPORTED_AT + 60_000,
        headers: { "politburo-session-link": "http://example.test/" },
      },
    );

    expect(answer.status).toBe(200);
    expect(await listedOne(id, REPORTED_AT + 60_000)).toMatchObject({ lastHeardAt: REPORTED_AT + 60_000 });
    expect(Object.hasOwn(await listedOne(id, REPORTED_AT + 60_000), "link")).toBe(false);
  });

  it("does not give an earlier session's link as the current binding's", async () => {
    const id = await lead();
    await reportInLinked(id, "first");
    await boundUnheard(id, "second");

    const position = await listedOne(id, REPORTED_AT);

    expect(position).toMatchObject({ generation: 2 });
    expect(Object.hasOwn(position, "link")).toBe(false);
  });

  it("does not give it to a request that does not say it reads the charter header, which 0.4.1 would refuse", async () => {
    const id = await lead();
    await reportInLinked(id, "lead");

    const released = await list({ ...ADA, now: REPORTED_AT });

    expect(resultOf(released)).toMatchObject({ positions: [{ id }, {}, {}] });
    expect(
      listedPositionsAnswer.parse(resultOf(released)).positions.map((each) => Object.hasOwn(each, "link")),
    ).toEqual([false, false, false]);
  });

  it("is not given to a session, which lists the positions it may send to", async () => {
    const id = await lead();
    const token = await reportInLinked(id, "lead");

    const answer = listedPositionsAnswer.parse(
      resultOf(await list({ authorization: `Bearer ${token}`, now: REPORTED_AT, headers: READS_CHARTER })),
    );

    expect(answer.positions.find((each) => each.id === id)).toMatchObject({ addressing: "self" });
    // Not empty, so the check below cannot pass on a list with no row.
    expect(answer.positions.length).toBeGreaterThan(0);
    expect(answer.positions.map((each) => Object.hasOwn(each, "link"))).toEqual(answer.positions.map(() => false));
  });
});

describe("an owner is given how many deliveries each position made in the last day", () => {
  /** Sent in the third minute, which starts at 120,000. */
  const SENT_AT = 120_000;
  /** The last instant whose day still holds the minute of {@link SENT_AT}: its last instant, 179,999, plus a day less one. */
  const LAST_COUNTED = 179_999 + 86_400_000 - 1;

  async function staffedLead(): Promise<{ readonly lead: string; readonly worker: string; readonly token: string }> {
    const { positions } = await applied();
    const [lead, worker] = positions.map((position) => position.id);
    if (lead === undefined || worker === undefined) throw new Error("The apply made too few positions");
    return { lead, worker, token: await reportIn(lead, "lead") };
  }

  async function send(token: string, body: object, commandId: string, now = SENT_AT): Promise<void> {
    const answer = await world.post(
      "send",
      { commandId, topology: "build", body: "hello", ...body },
      { authorization: `Bearer ${token}`, now },
    );
    sentAnswer.parse(resultOf(answer));
  }

  function direct(token: string, to: string, commandId: string, now = SENT_AT): Promise<void> {
    return send(token, { to: { kind: "position", position: to }, kind: "direct" }, commandId, now);
  }

  it("counts each delivery a position made to a position, and gives none to a position that sent nothing", async () => {
    const { lead, worker, token } = await staffedLead();
    await direct(token, worker, "send-1");
    await direct(token, worker, "send-2", SENT_AT + 60_000);
    await direct(token, lead, "send-to-itself");

    const answer = await listed(SENT_AT + 60_000);

    expect(answer.positions.map((each) => each.sentInDay)).toEqual([3, 0, 0]);
  });

  it("leaves out mail to the owners, which no day's limit counts", async () => {
    const { token } = await staffedLead();
    await send(token, { to: { kind: "person_role", role: "owner" }, kind: "inform" }, "to-owners");

    expect((await listed(SENT_AT)).positions.map((each) => each.sentInDay)).toEqual([0, 0, 0]);
  });

  it("counts a minute's deliveries until its last instant has left the day, and not after", async () => {
    const { lead, worker, token } = await staffedLead();
    await direct(token, worker, "send");

    expect((await listedOne(lead, LAST_COUNTED)).sentInDay).toBe(1);
    expect((await listedOne(lead, LAST_COUNTED + 1)).sentInDay).toBe(0);
  });

  it("is not given to a CLI released before it, which does not say it reads the charter header", async () => {
    const { worker, token } = await staffedLead();
    await direct(token, worker, "send");

    const released = listedPositionsAnswer.parse(resultOf(await list({ ...ADA, now: SENT_AT })));

    expect(released.positions.map((each) => Object.hasOwn(each, "sentInDay"))).toEqual([false, false, false]);
  });

  it("is not given to a session, which lists the positions it may send to", async () => {
    const { worker, token } = await staffedLead();
    await direct(token, worker, "send");

    const answer = listedPositionsAnswer.parse(
      resultOf(await list({ authorization: `Bearer ${token}`, now: SENT_AT, headers: READS_CHARTER })),
    );

    // Not empty, so the check below cannot pass on a list with no row.
    expect(answer.positions.length).toBeGreaterThan(0);
    expect(answer.positions.map((each) => Object.hasOwn(each, "sentInDay"))).toEqual(answer.positions.map(() => false));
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

describe("a position an apply retired", () => {
  it("is not listed to an owner, and the others are", async () => {
    const { positions } = await applied();
    const [lead, first, second] = positions;
    if (lead === undefined || first === undefined || second === undefined) throw new Error("Three positions");
    await retire(first.id);

    expect((await listed(REPORTED_AT)).positions.map((each) => each.id)).toEqual([lead.id, second.id]);
  });

  it("is passed over by an owner's page, which still holds 100 of those not retired, with no more after it", async () => {
    const { positions } = await applied({
      topology: "build",
      teams: { payments: { lead: { role: "lead" }, worker: { role: "worker", count: 100 } } },
    });
    const gone = positions[50];
    if (gone === undefined) throw new Error("101 positions");
    await retire(gone.id);

    const page = await listed(REPORTED_AT);

    expect(page.positions.map((each) => each.id)).toEqual(
      positions.filter((each) => each.id !== gone.id).map((each) => each.id),
    );
    expect(page.more).toBe(false);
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

describe("a session lists the positions it may send to", () => {
  /**
   * Two teams, `payments` with a team `cards` inside it, and `ledger`, under
   * the built-in roles: a lead directs and messages its team and the teams
   * inside it, and a worker messages its own team's leads.
   */
  const TEAMS = {
    topology: "build",
    teams: {
      payments: {
        lead: { role: "lead" },
        worker: { role: "worker", count: 2 },
        teams: { cards: { worker: { role: "worker" } } },
      },
      ledger: { lead: { role: "lead" }, worker: { role: "worker" } },
    },
  };

  /** The topology applied, and the id of each position by its key. */
  async function teams(): Promise<(key: string) => string> {
    const { positions } = await applied(TEAMS);
    return (key) => {
      const found = positions.find((each) => each.key === key);
      if (found === undefined) throw new Error(`No position ${key}`);
      return found.id;
    };
  }

  const bearer = (token: string, now = REPORTED_AT): PostOptions => ({ authorization: `Bearer ${token}`, now });

  async function listedBy(
    token: string,
    { now = REPORTED_AT, body = {} }: { readonly now?: number; readonly body?: object } = {},
  ): Promise<ListedPositionsAnswer> {
    return listedPositionsAnswer.parse(resultOf(await list(bearer(token, now), body)));
  }

  /** How the list addresses each position it gives, by key. */
  const addressed = (answer: ListedPositionsAnswer): Readonly<Record<string, string | undefined>> =>
    Object.fromEntries(answer.positions.map((each) => [each.key, each.addressing]));

  it("gives a lead its own position and each it may direct, saying how, and passes over those it may not reach", async () => {
    const id = await teams();
    const token = await reportIn(id("payments/lead"), "lead");

    const answer = await listedBy(token);

    expect(addressed(answer)).toEqual({
      "payments/lead": "self",
      "payments/worker-1": "direct",
      "payments/worker-2": "direct",
      "payments/cards/worker": "direct",
    });
    // In the order of the list, as an owner sees it.
    expect(answer.positions.map((each) => each.key)).toEqual(
      (await listed(REPORTED_AT)).positions.map((each) => each.key).filter((key) => key.startsWith("payments/")),
    );
    expect(answer.more).toBe(false);
  });

  it("gives a worker the lead it may only message, and not the worker beside it, which no grant of its reaches", async () => {
    const id = await teams();
    const token = await reportIn(id("payments/worker-1"), "worker");

    expect(addressed(await listedBy(token))).toEqual({ "payments/worker-1": "self", "payments/lead": "message" });
  });

  it("gives a session no other position when no grant of its reaches one, but always its own", async () => {
    const id = await teams();
    const token = await reportIn(id("payments/cards/worker"), "cards");

    expect(addressed(await listedBy(token))).toEqual({ "payments/cards/worker": "self" });
  });

  it("gives each position with its binding and presence, as an owner sees them, its own from the contact the call itself is", async () => {
    const id = await teams();
    const token = await reportIn(id("payments/lead"), "lead");
    await reportIn(id("payments/worker-1"), "worker", REPORTED_AT + 1_000);
    const at = REPORTED_AT + 60_000;

    const answer = await listedBy(token, { now: at });

    expect(answer.positions.find((each) => each.key === "payments/lead")).toEqual({
      id: id("payments/lead"),
      key: "payments/lead",
      team: "payments",
      role: "lead",
      generation: 1,
      lastHeardAt: at,
      present: true,
      addressing: "self",
    });
    expect(answer.positions.find((each) => each.key === "payments/worker-1")).toEqual({
      id: id("payments/worker-1"),
      key: "payments/worker-1",
      team: "payments",
      role: "worker",
      generation: 1,
      lastHeardAt: REPORTED_AT + 1_000,
      present: true,
      addressing: "direct",
    });
    const unbound = answer.positions.find((each) => each.key === "payments/worker-2");
    expect(unbound).toMatchObject({ present: false, addressing: "direct" });
    // What an owner is shown of each position's mail is the owner's alone.
    for (const position of answer.positions) expect(Object.hasOwn(position, "mail")).toBe(false);
    expect(unbound === undefined || Object.hasOwn(unbound, "generation")).toBe(false);
  });

  it("counts as a contact from the session, which an owner then sees", async () => {
    const id = await teams();
    const token = await reportIn(id("payments/lead"), "lead");
    const later = REPORTED_AT + 5 * WINDOW;

    await listedBy(token, { now: later });

    expect(await listedOne(id("payments/lead"), later)).toMatchObject({ lastHeardAt: later, present: true });
  });

  it("is a read: it appends nothing and stores no outcome", async () => {
    const id = await teams();
    const token = await reportIn(id("payments/lead"), "lead");
    const log = await world.log();
    const outcomes = await world.outcomeIds();

    await listedBy(token);
    await list(bearer(token), { topology: "other" });

    expect(await world.log()).toEqual(log);
    expect(await world.outcomeIds()).toEqual(outcomes);
  });

  it("does not give a lead a position of its team an apply retired, and gives the rest", async () => {
    const id = await teams();
    const token = await reportIn(id("payments/lead"), "lead");
    const before = (await listedBy(token)).positions.map((each) => each.key);
    expect(before).toContain("payments/worker-1");
    await retire(id("payments/worker-1"));

    expect((await listedBy(token)).positions.map((each) => each.key)).toEqual(
      before.filter((key) => key !== "payments/worker-1"),
    );
  });

  describe("pages", () => {
    /**
     * A boss who directs every `x` in the topology, and teams of `x` and
     * `y` (ten of each, but `lastX` in the last), then a team of `y` alone:
     * positions the boss is given (its own and every `x`), with positions it
     * is not given between them, across every page, and after the last.
     */
    const crowd = ({ teams, lastX }: { readonly teams: number; readonly lastX: number }) => ({
      topology: "build",
      roles: {
        boss: { grants: [{ may: "direct", over: "topology", to: ["x"] }] },
        x: { grants: [] },
        y: { grants: [] },
      },
      teams: {
        t00: { boss: { role: "boss" } },
        ...Object.fromEntries(
          Array.from({ length: teams }, (_, index) => [
            `t${String(index + 1).padStart(2, "0")}`,
            { x: { role: "x", count: index + 1 === teams ? lastX : 10 }, y: { role: "y", count: 10 } },
          ]),
        ),
        t99: { y: { role: "y", count: 10 } },
      },
    });

    /** The boss's token, every position the boss is given in the order an owner lists them, and the owner's last cursor. */
    async function boss(document: object): Promise<{
      readonly token: string;
      readonly given: readonly string[];
      readonly last: number;
    }> {
      const { positions } = await applied(document);
      const found = positions.find((each) => each.key === "t00/boss");
      if (found === undefined) throw new Error("No boss");
      const token = await reportIn(found.id, "boss");
      const given: string[] = [];
      let last = 0;
      for (let more = true; more; ) {
        const page = await listed(REPORTED_AT, { after: last });
        given.push(...page.positions.filter((each) => each.role !== "y").map((each) => each.id));
        last = page.next;
        more = page.more;
      }
      return { token, given, last };
    }

    it("pages through exactly the positions the session is given, each once, 100 to a page, with more saying whether one it is given follows", async () => {
      const { token, given, last } = await boss(crowd({ teams: 12, lastX: 10 }));
      expect(given).toHaveLength(121);

      const first = await listedBy(token);
      const second = await listedBy(token, { body: { after: first.next } });
      const third = await listedBy(token, { body: { after: second.next } });

      expect(first.positions).toHaveLength(100);
      expect(first.more).toBe(true);
      expect(second.more).toBe(false);
      expect([...first.positions, ...second.positions].map((each) => each.id)).toEqual(given);
      expect(third).toEqual({ positions: [], next: second.next, more: false });
      // The cursor stops at the last position given, so it tells nothing of those passed over after it.
      expect(second.next).toBeLessThan(last);
    });

    it("gives 100 positions in one page, with no more after it, though positions it is not given follow", async () => {
      const { token, given } = await boss(crowd({ teams: 10, lastX: 9 }));
      expect(given).toHaveLength(100);

      const page = await listedBy(token);

      expect(page.positions.map((each) => each.id)).toEqual(given);
      expect(page.more).toBe(false);
    });
  });
});

describe("refusals of a session", () => {
  async function leadToken(): Promise<string> {
    const [lead] = (await applied()).positions;
    if (lead === undefined) throw new Error("The apply made no position");
    return reportIn(lead.id, "first");
  }

  const UNKNOWN = { status: 404, body: { error: { code: "position_list_session_unknown" } } };

  it("refuses a session naming another topology, applied or never, alike, so another topology's existence is not told", async () => {
    const token = await leadToken();
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: "apply-other", topology: "other", baseVersion: 0, document: { ...TEAM, topology: "other" } },
        ADA,
      ),
    );

    expect(refusal(await list({ authorization: `Bearer ${token}` }, { topology: "other" }))).toEqual(UNKNOWN);
    expect(refusal(await list({ authorization: `Bearer ${token}` }, { topology: "never" }))).toEqual(UNKNOWN);
  });

  it("tells a session a later one replaced to stop", async () => {
    const [lead] = (await applied()).positions;
    if (lead === undefined) throw new Error("The apply made no position");
    const first = await reportIn(lead.id, "first");
    await reportIn(lead.id, "second");

    expect(refusal(await list({ authorization: `Bearer ${first}` }))).toEqual({
      status: 401,
      body: { error: { code: "session_replaced", stop: true } },
    });
  });

  it("refuses as session_replaced a session a later one replaced after its token was checked", async () => {
    const [lead] = (await applied()).positions;
    if (lead === undefined) throw new Error("The apply made no position");
    await boundUnheard(lead.id, "first");
    await boundUnheard(lead.id, "second");

    const listedAsFirst = await world.core((core, host, context) =>
      core.listPositions(host, {
        request: {
          topology: made(core.topologyName("build")),
          caller: { kind: "position", position: made(core.positionId(lead.id)), generation: 1 },
          after: 0,
        },
        context,
      }),
    );

    expect(listedAsFirst).toEqual({ ok: false, error: { code: "session_replaced" } });
  });

  it("tells a replaced session to stop whatever topology it names, before it is judged in that topology", async () => {
    const [lead] = (await applied()).positions;
    if (lead === undefined) throw new Error("The apply made no position");
    await boundUnheard(lead.id, "first");
    await boundUnheard(lead.id, "second");

    const listedElsewhere = await world.core((core, host, context) =>
      core.listPositions(host, {
        request: {
          topology: made(core.topologyName("other")),
          caller: { kind: "position", position: made(core.positionId(lead.id)), generation: 1 },
          after: 0,
        },
        context,
      }),
    );

    expect(listedElsewhere).toEqual({ ok: false, error: { code: "session_replaced" } });
  });

  it("tells a session of a position an apply retired to stop, with session_position_retired, before its generation is judged", async () => {
    const [, worker] = (await applied()).positions;
    if (worker === undefined) throw new Error("The apply made no worker");
    await retire(worker.id);

    const listedAsRetired = await world.core((core, host, context) =>
      core.listPositions(host, {
        request: {
          topology: made(core.topologyName("build")),
          caller: { kind: "position", position: made(core.positionId(worker.id)), generation: 1 },
          after: 0,
        },
        context,
      }),
    );

    expect(listedAsRetired).toEqual({ ok: false, error: { code: "session_position_retired" } });
  });

  it("refuses a listener's mailbox token, which is for receiving alone", async () => {
    const [lead] = (await applied()).positions;
    if (lead === undefined) throw new Error("The apply made no position");
    const code = await codeFor(lead.id, "issue-listener");
    const answer = await world.post("report_in", { commandId: "report-listener", code });
    const { mailboxToken } = reportedInAnswer.parse(resultOf(answer));

    expect(refusal(await list({ authorization: `Bearer ${mailboxToken.text}` }))).toEqual({
      status: 401,
      body: { error: { code: "session_token_invalid" } },
    });
  });
});

describe("a draining session", () => {
  /** A session's list over HTTP, read with the token it reported in with. */
  async function drainerLists(token: string, body: object = {}): Promise<ListedPositionsAnswer> {
    return listedPositionsAnswer.parse(
      resultOf(await list({ authorization: `Bearer ${token}`, now: REPORTED_AT }, body)),
    );
  }

  /** {@link reappliedAt} at version 2, the first re-apply. */
  async function drainedAt2(
    ids: (key: string) => string,
    change: { readonly before: object; readonly after: object; readonly drained: readonly string[] },
  ): Promise<void> {
    await reappliedAt(ids, { ...change, version: 2 });
  }

  /**
   * Gives version `version` of `build`, `after`, as a re-apply from `before`,
   * the version before it, would record it, a tenth of a second after the
   * last: every key it keeps carried to that version, every key it drops in
   * its `retired`, the keys in `drained` drained for their first session and
   * the others retired. Given as events, since no apply drains a position yet
   * (step 8 of package 13), and appended outside `handle`, which reaches no
   * projector, so the position list is rebuilt over them as the next open
   * does it. The topology is then loaded, which throws on a log no apply
   * could have written.
   */
  async function reappliedAt(
    ids: (key: string) => string,
    change: {
      readonly version: number;
      readonly before: object;
      readonly after: object;
      readonly drained: readonly string[];
    },
  ): Promise<void> {
    const { version } = change;
    const before = normaliseTopology(change.before);
    const document = normaliseTopology(change.after);
    if (!before.ok || !document.ok) throw new Error("A given topology does not normalise");
    const entry = (key: PositionKey): PositionIdEntry => ({ key, id: made(positionId(ids(key))) });
    const kept = document.value.positions.map((each) => each.key);
    const dropped = before.value.positions.map((each) => each.key).filter((key) => !kept.includes(key));
    const at = made(instant(REPORTED_AT + 1_000 + (version - 2) * 100));
    const control = { kind: "control_plane" } as const;
    const applied: TopologyApplied = {
      type: "TopologyApplied",
      v: 6,
      stream: { kind: "topology", id: "build" },
      assertedBy: control,
      occurredAt: at,
      commandId: command(`apply-${version}`),
      payload: {
        version,
        document: document.value,
        grants: grantSet(document.value),
        positions: kept.map(entry),
        added: [],
        kept,
        retired: dropped.map(entry),
        terminated: [],
        appliedBy: { kind: "person", id: "ada" },
      },
    };
    const onPosition = (key: string, type: string, payload: JsonObject): NewEvent => ({
      type,
      v: 1,
      stream: { kind: "position", id: ids(key) },
      assertedBy: control,
      occurredAt: at,
      commandId: command(`apply-${version}`),
      payload,
    });
    const given = [
      applied,
      ...kept.map((key) => onPosition(key, "PositionVersionApplied", { topologyVersion: version })),
      ...dropped.map((key) =>
        change.drained.includes(key)
          ? onPosition(key, "PositionDrainApplied", { topologyVersion: version, generation: 1 })
          : onPosition(key, "PositionRetired", { topologyVersion: version }),
      ),
    ];
    await world.core((core, host) =>
      host.storage.transaction(async (tx) => {
        // One after another: calls on one storage transaction are never made together.
        for (const event of given) {
          const appended = await core.appendEvents(tx, {
            stream: event.stream,
            expectedVersion: (await core.readStream(tx, event.stream)).length,
            recordedAt: at,
            events: [event],
          });
          if (!appended.ok) throw new Error(`Given events did not append: ${appended.error.code}`);
        }
        await tx.exec("DELETE FROM projector_versions WHERE projector = 'position_list'", []);
      }),
    );
    const loaded = await world.core((core, host) =>
      host.storage.transaction(async (tx) => {
        const { model } = await core.load(tx, core.Topology, made(core.topologyName("build")));
        return model.state.status === "applied" ? model.state.version : undefined;
      }),
    );
    expect(loaded).toBe(version);
  }

  /** The topology applied from `document`, and the id of each position by its key. */
  async function appliedIds(document: object): Promise<(key: string) => string> {
    const { positions } = await applied(document);
    return (key) => {
      const found = positions.find((each) => each.key === key);
      if (found === undefined) throw new Error(`No position ${key}`);
      return found.id;
    };
  }

  it("is given its supervisors at the version its position last held, as positions it may message, and not its own or its peer", async () => {
    const ids = await appliedIds(TEAM);
    const token = await reportIn(ids("payments/worker-1"), "worker");
    await drainedAt2(ids, {
      before: TEAM,
      after: { topology: "build", teams: { payments: { lead: { role: "lead" } } } },
      drained: ["payments/worker-1"],
    });

    const answer = await drainerLists(token);

    expect(answer.positions.map(({ key, addressing }) => ({ key, addressing }))).toEqual([
      { key: "payments/lead", addressing: "message" },
    ]);
    expect(answer.more).toBe(false);
  });

  it("is still given a supervisor whose grant to direct it the apply that drained it took away, as the send to it still goes through", async () => {
    // Version 2 declares a lead that may only message its subtree, so its grant to direct the worker is gone at
    // once; a draining session's list, like its informs, is still read at the version it last held.
    const ids = await appliedIds(TEAM);
    const token = await reportIn(ids("payments/worker-1"), "worker");
    await drainedAt2(ids, {
      before: TEAM,
      after: {
        topology: "build",
        roles: { lead: { grants: [{ may: "message", over: "subtree" }] } },
        teams: { payments: { lead: { role: "lead" } } },
      },
      drained: ["payments/worker-1"],
    });

    const answer = await drainerLists(token);

    expect(answer.positions.map(({ key, addressing }) => ({ key, addressing }))).toEqual([
      { key: "payments/lead", addressing: "message" },
    ]);
  });

  it("is not given its own position, even where its role directs its own, and is given a peer of that role", async () => {
    // A peer directs and messages its own team, its own role included, so each peer supervises the other.
    const peers = (count: number) => ({
      topology: "build",
      roles: {
        peer: {
          grants: [
            { may: "direct", over: "team" },
            { may: "message", over: "team" },
          ],
        },
      },
      teams: { payments: { peer: { role: "peer", count } } },
    });
    const ids = await appliedIds(peers(2));
    const token = await reportIn(ids("payments/peer-2"), "peer");
    await drainedAt2(ids, { before: peers(2), after: peers(1), drained: ["payments/peer-2"] });

    const answer = await drainerLists(token);

    expect(answer.positions.map(({ key, addressing }) => ({ key, addressing }))).toEqual([
      { key: "payments/peer-1", addressing: "message" },
    ]);
  });

  it("is given a peer that supervises it and that the same apply drained, by removing the role they shared, as the send to it goes through", async () => {
    const peers = {
      topology: "build",
      roles: {
        peer: {
          grants: [
            { may: "direct", over: "team" },
            { may: "message", over: "team" },
          ],
        },
      },
      teams: { payments: { lead: { role: "lead" }, peer: { role: "peer", count: 2 } } },
    };
    const ids = await appliedIds(peers);
    const token = await reportIn(ids("payments/peer-2"), "peer");
    await drainedAt2(ids, {
      before: peers,
      after: { topology: "build", teams: { payments: { lead: { role: "lead" } } } },
      drained: ["payments/peer-1", "payments/peer-2"],
    });

    const answer = await drainerLists(token);

    expect(answer.positions.map(({ key, addressing }) => ({ key, addressing }))).toEqual([
      { key: "payments/lead", addressing: "message" },
      { key: "payments/peer-1", addressing: "message" },
    ]);
  });

  /**
   * What the send lets the session holding `token` address to `position`:
   * `direct` when a directive to it goes through, else `message` when an
   * inform does, else nothing. Each try is a send of its own, under an id of
   * its own, so no try replays another.
   */
  async function sendAllows(token: string, position: string): Promise<"direct" | "message" | undefined> {
    const tryKind = async (kind: "direct" | "inform"): Promise<boolean> => {
      const answer = await world.post(
        "send",
        {
          commandId: `probe-${kind}-${position}`,
          topology: "build",
          to: { kind: "position", position },
          kind,
          body: "Probe.",
        },
        { authorization: `Bearer ${token}`, now: REPORTED_AT + 2_000 },
      );
      // A refusal is 403 or 409; anything else is a fault of the send itself, which must not read as one.
      if (answer.status !== 200 && answer.status !== 403 && answer.status !== 409) {
        throw new Error(`A probe's send answered ${answer.status}`);
      }
      return answer.status === 200;
    };
    if (await tryKind("direct")) return "direct";
    return (await tryKind("inform")) ? "message" : undefined;
  }

  /**
   * Each position an owner lists but `own`, with how the session holding
   * `token` is given it in its list and how the send lets it address it, so
   * a test compares the two whole.
   */
  async function listedAndSent(
    token: string,
    own: string,
  ): Promise<{ readonly listed: Record<string, string>; readonly sent: Record<string, string> }> {
    const given = new Map((await sessionLists(token)).positions.map((each) => [each.key, each.addressing]));
    const inList: Record<string, string> = {};
    const bySend: Record<string, string> = {};
    for (const each of (await listed(REPORTED_AT)).positions) {
      if (each.id === own) continue;
      inList[each.key] = given.get(each.key) ?? "not given";
      bySend[each.key] = (await sendAllows(token, each.id)) ?? "refused";
    }
    return { listed: inList, sent: bySend };
  }

  /** A session's list over HTTP, as a CLI from #205 asks for it. */
  async function sessionLists(token: string): Promise<ListedPositionsAnswer> {
    return listedPositionsAnswer.parse(
      resultOf(await list({ authorization: `Bearer ${token}`, now: REPORTED_AT + 2_000, headers: READS_CHARTER })),
    );
  }

  /** {@link TEAM} with a third worker, `scribe`, which the re-applies that drain a worker keep. */
  const SCRIBED = {
    topology: "build",
    teams: {
      payments: { lead: { role: "lead" }, worker: { role: "worker", count: 2 }, scribe: { role: "worker" } },
    },
  };

  describe("in an owner's list", () => {
    it("is shown draining since the drain was recorded, still bound, and a released client is told neither", async () => {
      const ids = await appliedIds(SCRIBED);
      await reportIn(ids("payments/worker-1"), "worker");
      await drainedAt2(ids, {
        before: SCRIBED,
        after: { topology: "build", teams: { payments: { lead: { role: "lead" }, scribe: { role: "worker" } } } },
        drained: ["payments/worker-1"],
      });

      const reads = await listed(REPORTED_AT + 2_000);
      const released = listedPositionsAnswer.parse(resultOf(await list({ ...ADA, now: REPORTED_AT + 2_000 })));

      const drainer = reads.positions.find((each) => each.key === "payments/worker-1");
      expect(drainer).toMatchObject({ generation: 1, drainingSince: REPORTED_AT + 1_000 });
      expect(reads.positions.filter((each) => Object.hasOwn(each, "drainingSince"))).toHaveLength(1);
      expect(released.positions.some((each) => Object.hasOwn(each, "drainingSince"))).toBe(false);
    });
  });

  describe("once its drain ended", () => {
    const AFTER = { topology: "build", teams: { payments: { lead: { role: "lead" }, scribe: { role: "worker" } } } };

    /** worker-1 drained at version 2 and its drain ended by an owner, its session's lead reported in. */
    async function drainEnded(): Promise<{ readonly ids: (key: string) => string; readonly lead: string }> {
      const ids = await appliedIds(SCRIBED);
      const lead = await reportIn(ids("payments/lead"), "lead");
      await reportIn(ids("payments/worker-1"), "worker");
      await drainedAt2(ids, { before: SCRIBED, after: AFTER, drained: ["payments/worker-1"] });
      const ended = await world.post(
        "end_drain",
        { commandId: "end", topology: "build", position: ids("payments/worker-1") },
        { ...ADA, now: REPORTED_AT + 1_500 },
      );
      expect(ended.status).toBe(200);
      return { ids, lead };
    }

    it("is shown to an owner with the version it retired in and no session, and a released client is told no version", async () => {
      const { ids } = await drainEnded();

      const reads = await listed(REPORTED_AT + 2_000);
      const released = listedPositionsAnswer.parse(resultOf(await list({ ...ADA, now: REPORTED_AT + 2_000 })));

      const ended = reads.positions.find((each) => each.key === "payments/worker-1");
      expect(ended).toMatchObject({ id: ids("payments/worker-1"), retiredIn: 2, present: false });
      expect(ended !== undefined && (Object.hasOwn(ended, "generation") || Object.hasOwn(ended, "drainingSince"))).toBe(
        false,
      );
      expect(reads.positions.filter((each) => Object.hasOwn(each, "retiredIn"))).toHaveLength(1);
      // The released client is given the row as a position with no session, which it is.
      expect(released.positions.map((each) => each.key)).toEqual(reads.positions.map((each) => each.key));
      expect(released.positions.some((each) => Object.hasOwn(each, "retiredIn"))).toBe(false);
    });

    it("is passed over in a session's list, as the send to it is refused", async () => {
      const { ids, lead } = await drainEnded();

      const { listed, sent } = await listedAndSent(lead, ids("payments/lead"));

      expect(listed["payments/worker-1"]).toBe("not given");
      expect(sent["payments/worker-1"]).toBe("refused");
      expect(listed["payments/scribe"]).toBe("direct");
    });

    it("is passed over in a draining session's list, though it was the session's supervisor at its last version", async () => {
      const ids = await appliedIds(SCRIBED);
      await reportIn(ids("payments/lead"), "lead");
      const worker = await reportIn(ids("payments/worker-1"), "worker");
      await drainedAt2(ids, {
        before: SCRIBED,
        after: { topology: "build", teams: { payments: { scribe: { role: "worker" } } } },
        drained: ["payments/lead", "payments/worker-1"],
      });
      const before = await drainerLists(worker);
      const ended = await world.post(
        "end_drain",
        { commandId: "end-lead", topology: "build", position: ids("payments/lead") },
        { ...ADA, now: REPORTED_AT + 1_500 },
      );
      expect(ended.status).toBe(200);

      // While both drain, the worker never directed its lead, so the lead is not given. Once the lead's drain
      // ended its row holds no drain, and would read as a supervisor the worker may inform at its last version.
      expect(before.positions).toEqual([]);
      expect((await drainerLists(worker)).positions).toEqual([]);
    });

    it("is no longer shown to an owner once an apply gives its key to a new position", async () => {
      const { ids } = await drainEnded();
      const applied = await world.post(
        "apply_topology",
        { commandId: "apply-3", topology: "build", baseVersion: 2, document: SCRIBED },
        { ...ADA, now: REPORTED_AT + 1_800 },
      );
      expect(applied.status).toBe(200);

      const workers = (await listed(REPORTED_AT + 2_000)).positions.filter((each) => each.key === "payments/worker-1");

      expect(workers).toHaveLength(1);
      expect(workers[0]?.id).not.toBe(ids("payments/worker-1"));
      expect(workers[0] !== undefined && Object.hasOwn(workers[0], "retiredIn")).toBe(false);
    });
  });

  describe("in the plan of an apply", () => {
    // The plan reads the drains from the list the owners read, so this compares it with that list's own answer.
    it("is named with when its drain was recorded, as the owner's list shows it, and a released client is told neither", async () => {
      const ids = await appliedIds(SCRIBED);
      await reportIn(ids("payments/worker-1"), "worker");
      const after = { topology: "build", teams: { payments: { lead: { role: "lead" }, scribe: { role: "worker" } } } };
      // worker-1 drains, and worker-2, which no session held, is retired.
      await drainedAt2(ids, { before: SCRIBED, after, drained: ["payments/worker-1"] });
      const plan = (headers: Readonly<Record<string, string>>) =>
        world.post("plan_topology", { topology: "build", document: after }, { ...ADA, headers });

      const reads = topologyPlanAnswer.parse(resultOf(await plan(READS_CHARTER)));
      const released = topologyPlanAnswer.parse(resultOf(await plan({})));
      const owners = await listed(REPORTED_AT + 2_000);

      expect(reads.consequences.draining).toEqual([{ key: "payments/worker-1", since: REPORTED_AT + 1_000 }]);
      expect(reads.consequences.draining).toEqual(
        owners.positions.flatMap(({ key, drainingSince }) =>
          drainingSince === undefined ? [] : [{ key, since: drainingSince }],
        ),
      );
      expect(Object.hasOwn(released.consequences, "draining")).toBe(false);
    });

    it("names none of another topology's, whose owners its own owners may not be", async () => {
      const ids = await appliedIds(SCRIBED);
      await reportIn(ids("payments/worker-1"), "worker");
      const after = { topology: "build", teams: { payments: { lead: { role: "lead" }, scribe: { role: "worker" } } } };
      await drainedAt2(ids, { before: SCRIBED, after, drained: ["payments/worker-1"] });
      const ops = { topology: "ops", teams: { ops: { lead: { role: "lead" } } } };
      expect(
        (
          await world.post(
            "apply_topology",
            { commandId: "apply-ops", topology: "ops", baseVersion: 0, document: ops },
            ADA,
          )
        ).status,
      ).toBe(200);
      const plan = (topology: string, document: object) =>
        world.post("plan_topology", { topology, document }, { ...ADA, headers: READS_CHARTER });

      const opsPlan = topologyPlanAnswer.parse(resultOf(await plan("ops", ops)));
      const buildPlan = topologyPlanAnswer.parse(resultOf(await plan("build", after)));

      expect(opsPlan.consequences.draining).toEqual([]);
      // The drain is there to be found, in its own topology's plan.
      expect(buildPlan.consequences.draining?.map(({ key }) => key)).toEqual(["payments/worker-1"]);
    });

    it("names none while no position drains", async () => {
      await appliedIds(SCRIBED);

      const planned = topologyPlanAnswer.parse(
        resultOf(
          await world.post(
            "plan_topology",
            { topology: "build", document: SCRIBED },
            { ...ADA, headers: READS_CHARTER },
          ),
        ),
      );

      expect(planned.consequences.draining).toEqual([]);
    });
  });

  describe("in a holding session's list", () => {
    it("is given as a position it directs when it directed it at its last version and directs its role at the current one, as the send to it goes through", async () => {
      const ids = await appliedIds(SCRIBED);
      const lead = await reportIn(ids("payments/lead"), "lead");
      await reportIn(ids("payments/worker-1"), "worker");
      await drainedAt2(ids, {
        before: SCRIBED,
        after: { topology: "build", teams: { payments: { lead: { role: "lead" }, scribe: { role: "worker" } } } },
        drained: ["payments/worker-1"],
      });

      const { listed, sent } = await listedAndSent(lead, ids("payments/lead"));

      expect(listed).toEqual({ "payments/scribe": "direct", "payments/worker-1": "direct" });
      expect(sent).toEqual(listed);
    });

    it("is passed over once the current version no longer lets it direct the drained position's role, as the send to it is refused", async () => {
      // Version 2's lead may only message its subtree: an inform to the drained worker would reach a session
      // that is ending, and the send refuses it as it refuses the directive.
      const ids = await appliedIds(SCRIBED);
      const lead = await reportIn(ids("payments/lead"), "lead");
      await reportIn(ids("payments/worker-1"), "worker");
      await drainedAt2(ids, {
        before: SCRIBED,
        after: {
          topology: "build",
          roles: { lead: { grants: [{ may: "message", over: "subtree" }] } },
          teams: { payments: { lead: { role: "lead" }, scribe: { role: "worker" } } },
        },
        drained: ["payments/worker-1"],
      });

      const { listed, sent } = await listedAndSent(lead, ids("payments/lead"));

      expect(listed["payments/worker-1"]).toBe("not given");
      expect(sent["payments/worker-1"]).toBe("refused");
      expect(Object.keys(sent)).toEqual(Object.keys(listed));
      for (const key of Object.keys(listed)) {
        expect(sent[key]).toBe(listed[key] === "not given" ? "refused" : listed[key]);
      }
    });

    it("is passed over when it did not direct the drained position at its last version, though it directs its role now, as the send to it is refused", async () => {
      // Version 1's lead may only message the team; version 2 lets a lead direct it, too late for a session the
      // apply drained.
      const before = { ...SCRIBED, roles: { lead: { grants: [{ may: "message", over: "team" }] } } };
      const ids = await appliedIds(before);
      const lead = await reportIn(ids("payments/lead"), "lead");
      await reportIn(ids("payments/worker-1"), "worker");
      await drainedAt2(ids, {
        before,
        after: { topology: "build", teams: { payments: { lead: { role: "lead" }, scribe: { role: "worker" } } } },
        drained: ["payments/worker-1"],
      });

      const { listed, sent } = await listedAndSent(lead, ids("payments/lead"));

      expect(listed["payments/worker-1"]).toBe("not given");
      expect(sent["payments/worker-1"]).toBe("refused");
      expect(Object.keys(sent)).toEqual(Object.keys(listed));
      for (const key of Object.keys(listed)) {
        expect(sent[key]).toBe(listed[key] === "not given" ? "refused" : listed[key]);
      }
    });
  });

  describe("judged at the version each drained position last held", () => {
    // The lead may only message its team at version 1 and version 3, and directs it at 2 and 4. Version 3 drains
    // w1, last held at 2, and version 4 drains w2, last held at 3, so neither drained position's last version is
    // the first or the current one, and w1's is not the one before the current one either.
    const crew = (grants: "message" | "direct", workers: readonly string[]) => ({
      topology: "build",
      ...(grants === "message" ? { roles: { lead: { grants: [{ may: "message", over: "team" }] } } } : {}),
      teams: {
        payments: {
          lead: { role: "lead" },
          ...Object.fromEntries(workers.map((name) => [name, { role: "worker" }])),
          scribe: { role: "worker" },
        },
      },
    });

    it("gives a holding session the one it directed at its last version and passes over the one it did not, as the send judges each", async () => {
      const v1 = crew("message", ["w1", "w2"]);
      const v2 = crew("direct", ["w1", "w2"]);
      const v3 = crew("message", ["w2"]);
      const v4 = crew("direct", []);
      const ids = await appliedIds(v1);
      const lead = await reportIn(ids("payments/lead"), "lead");
      await reportIn(ids("payments/w1"), "w1");
      await reportIn(ids("payments/w2"), "w2");
      await reappliedAt(ids, { version: 2, before: v1, after: v2, drained: [] });
      await reappliedAt(ids, { version: 3, before: v2, after: v3, drained: ["payments/w1"] });
      await reappliedAt(ids, { version: 4, before: v3, after: v4, drained: ["payments/w2"] });

      const { listed, sent } = await listedAndSent(lead, ids("payments/lead"));

      expect(listed).toEqual({ "payments/w1": "direct", "payments/w2": "not given", "payments/scribe": "direct" });
      expect(sent).toEqual({ "payments/w1": "direct", "payments/w2": "refused", "payments/scribe": "direct" });
    });

    // Peers direct each other at versions 1, 3 and 4, and at 2 as well or only message each other there. Version 2
    // drains peer-2, last held at 1, and version 3 drains peer-1, last held at 2; version 4 changes nothing more,
    // so peer-2's own last version, the first, the current one and the one before it each differ from the one
    // peer-1 is judged at. peer-3, which every version keeps, holds the role at each, so a charter of any of them
    // names it.
    const peers = (grants: "message" | "direct", keys: readonly string[]) => ({
      topology: "build",
      roles: {
        peer: {
          grants: [...(grants === "direct" ? [{ may: "direct", over: "team" }] : []), { may: "message", over: "team" }],
        },
      },
      teams: {
        payments: {
          lead: { role: "lead" },
          ...Object.fromEntries(keys.map((key) => [key, { role: "peer" }])),
        },
      },
    });

    /** What peer-2's session, drained at version 2, is listed and let send, with peers' grants at version 2 given. */
    async function peerDrainedLater(atVersion2: "message" | "direct"): Promise<{
      readonly listed: Record<string, string>;
      readonly sent: Record<string, string>;
    }> {
      const v1 = peers("direct", ["peer-1", "peer-2", "peer-3"]);
      const v2 = peers(atVersion2, ["peer-1", "peer-3"]);
      const v3 = peers("direct", ["peer-3"]);
      const v4 = peers("direct", ["peer-3"]);
      const ids = await appliedIds(v1);
      const drainer = await reportIn(ids("payments/peer-2"), "peer-2");
      await reportIn(ids("payments/peer-1"), "peer-1");
      await reappliedAt(ids, { version: 2, before: v1, after: v2, drained: ["payments/peer-2"] });
      await reappliedAt(ids, { version: 3, before: v2, after: v3, drained: ["payments/peer-1"] });
      await reappliedAt(ids, { version: 4, before: v3, after: v4, drained: [] });
      return listedAndSent(drainer, ids("payments/peer-2"));
    }

    it("passes over for a draining session a peer that drained later, when it did not direct it at the version that peer last held, as the send refuses it", async () => {
      const { listed, sent } = await peerDrainedLater("message");

      expect(listed).toEqual({
        "payments/lead": "message",
        "payments/peer-1": "not given",
        "payments/peer-3": "message",
      });
      expect(sent).toEqual({ "payments/lead": "message", "payments/peer-1": "refused", "payments/peer-3": "message" });
    });

    it("gives a draining session a peer that drained later, when it directed it at the version that peer last held, as the send reaches it", async () => {
      const { listed, sent } = await peerDrainedLater("direct");

      expect(listed).toEqual({
        "payments/lead": "message",
        "payments/peer-1": "message",
        "payments/peer-3": "message",
      });
      expect(sent).toEqual(listed);
    });

    it("gives a draining session a draining position it directed at the version that position last held but not at its own, as the send reaches it", async () => {
      // Two roles, so directing goes one way: at version 1 a beta directs an alpha, which may only message it, and
      // from version 2 each directs the other. Version 2 drains alpha-1, last held at 1, and version 3 drains beta-1,
      // last held at 2; version 4 changes nothing more. alpha-1 did not direct beta-1 at its own last version, and
      // did at beta-1's, which is where the send judges it. alpha-2 and beta-2, which every version keeps, hold the
      // roles at each, so a charter of any of them names both.
      const crossed = (alpha: "message" | "direct", keys: readonly string[]) => ({
        topology: "build",
        roles: {
          alpha: {
            grants: [
              ...(alpha === "direct" ? [{ may: "direct", over: "team" }] : []),
              { may: "message", over: "team" },
            ],
          },
          beta: { grants: [{ may: "direct", over: "team" }] },
        },
        teams: {
          payments: {
            lead: { role: "lead" },
            ...Object.fromEntries(keys.map((key) => [key, { role: key.startsWith("alpha") ? "alpha" : "beta" }])),
          },
        },
      });
      const v1 = crossed("message", ["alpha-1", "alpha-2", "beta-1", "beta-2"]);
      const v2 = crossed("direct", ["alpha-2", "beta-1", "beta-2"]);
      const v3 = crossed("direct", ["alpha-2", "beta-2"]);
      const v4 = crossed("direct", ["alpha-2", "beta-2"]);
      const ids = await appliedIds(v1);
      const drainer = await reportIn(ids("payments/alpha-1"), "alpha-1");
      await reportIn(ids("payments/beta-1"), "beta-1");
      await reappliedAt(ids, { version: 2, before: v1, after: v2, drained: ["payments/alpha-1"] });
      await reappliedAt(ids, { version: 3, before: v2, after: v3, drained: ["payments/beta-1"] });
      await reappliedAt(ids, { version: 4, before: v3, after: v4, drained: [] });

      const { listed, sent } = await listedAndSent(drainer, ids("payments/alpha-1"));

      expect(listed).toEqual({
        "payments/lead": "message",
        "payments/alpha-2": "not given",
        "payments/beta-1": "message",
        "payments/beta-2": "message",
      });
      expect(sent).toEqual({
        "payments/lead": "message",
        "payments/alpha-2": "refused",
        "payments/beta-1": "message",
        "payments/beta-2": "message",
      });
    });
  });

  describe("in a draining session's list", () => {
    it("is passed over when it supervises the session and it did not direct the supervisor, as the send to it is refused", async () => {
      // The case of a draining session whose supervisor drains too: neither may reach the other, and the owners
      // are who the draining session may still inform.
      const ids = await appliedIds(SCRIBED);
      await reportIn(ids("payments/lead"), "lead");
      const worker = await reportIn(ids("payments/worker-1"), "worker");
      await drainedAt2(ids, {
        before: SCRIBED,
        after: { topology: "build", teams: { payments: { scribe: { role: "worker" } } } },
        drained: ["payments/lead", "payments/worker-1"],
      });

      const { listed, sent } = await listedAndSent(worker, ids("payments/worker-1"));

      expect(listed).toEqual({ "payments/lead": "not given", "payments/scribe": "not given" });
      expect(sent).toEqual({ "payments/lead": "refused", "payments/scribe": "refused" });
      // The same token's inform to the owners goes through, so the refusals above are the drain's, not a broken send.
      const owners = await world.post(
        "send",
        {
          commandId: "probe-owners",
          topology: "build",
          to: { kind: "person_role", role: "owner" },
          kind: "inform",
          body: "Probe.",
        },
        { authorization: `Bearer ${worker}`, now: REPORTED_AT + 2_000 },
      );
      expect(owners.status).toBe(200);
    });
  });

  describe("paging", () => {
    /**
     * The drainer, `t00/x`, which version 2 drops; then `teams` teams of ten
     * bosses (`lastBoss` in the last) and ten `y`, then a team of a chief, a
     * peer `x` and ten `y`. A boss directs every `x` and `x` may message
     * every boss and every `x`; a chief directs every `x` too, but no `x` may
     * message it. So the drainer is given every boss, with positions it
     * passes over between them, across every page, and after the last: the
     * `y`, which no grant joins to it, the chief, a supervisor it may not
     * inform, and the peer, which it may inform but which is no supervisor.
     */
    const crowd = ({
      teams,
      lastBoss,
      drainer,
    }: {
      readonly teams: number;
      readonly lastBoss: number;
      readonly drainer: boolean;
    }) => ({
      topology: "build",
      roles: {
        boss: { grants: [{ may: "direct", over: "topology", to: ["x"] }] },
        chief: { grants: [{ may: "direct", over: "topology", to: ["x"] }] },
        x: { grants: [{ may: "message", over: "topology", to: ["boss", "x"] }] },
        y: { grants: [] },
      },
      teams: {
        ...(drainer ? { t00: { x: { role: "x" } } } : {}),
        ...Object.fromEntries(
          Array.from({ length: teams }, (_, index) => [
            `t${String(index + 1).padStart(2, "0")}`,
            { boss: { role: "boss", count: index + 1 === teams ? lastBoss : 10 }, y: { role: "y", count: 10 } },
          ]),
        ),
        t99: { chief: { role: "chief" }, x: { role: "x" }, y: { role: "y", count: 10 } },
      },
    });

    /** The drainer's token once drained, every boss in the order an owner lists them, and the owner's last cursor. */
    async function drainer(shape: { readonly teams: number; readonly lastBoss: number }): Promise<{
      readonly token: string;
      readonly bosses: readonly string[];
      readonly last: number;
    }> {
      const before = crowd({ ...shape, drainer: true });
      const ids = await appliedIds(before);
      const token = await reportIn(ids("t00/x"), "drainer");
      await drainedAt2(ids, { before, after: crowd({ ...shape, drainer: false }), drained: ["t00/x"] });
      const bosses: string[] = [];
      let last = 0;
      for (let more = true; more; ) {
        const page = await listed(REPORTED_AT, { after: last });
        bosses.push(...page.positions.filter((each) => each.role === "boss").map((each) => each.id));
        last = page.next;
        more = page.more;
      }
      return { token, bosses, last };
    }

    it("pages through exactly its supervisors, each once, 100 to a page, with more saying whether one it is given follows", async () => {
      const { token, bosses, last } = await drainer({ teams: 11, lastBoss: 1 });
      expect(bosses).toHaveLength(101);

      const first = await drainerLists(token);
      const second = await drainerLists(token, { after: first.next });
      const third = await drainerLists(token, { after: second.next });

      expect(first.positions).toHaveLength(100);
      expect(first.more).toBe(true);
      expect(second.positions).toHaveLength(1);
      expect(second.more).toBe(false);
      expect([...first.positions, ...second.positions].map((each) => each.id)).toEqual(bosses);
      expect([...first.positions, ...second.positions].every((each) => each.addressing === "message")).toBe(true);
      expect(third).toEqual({ positions: [], next: second.next, more: false });
      // The cursor stops at the last supervisor given, so it tells nothing of those passed over after it.
      expect(second.next).toBeLessThan(last);
    });

    it("gives 100 supervisors in one page, with no more after it, though positions it is not given follow", async () => {
      const { token, bosses } = await drainer({ teams: 10, lastBoss: 10 });
      expect(bosses).toHaveLength(100);

      const page = await drainerLists(token);

      expect(page.positions.map((each) => each.id)).toEqual(bosses);
      expect(page.more).toBe(false);
    });
  });
});
