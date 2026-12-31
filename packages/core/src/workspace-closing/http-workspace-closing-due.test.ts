import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { drainingWorker, type ReportedSession } from "../../test-support/http/draining-session.ts";
import { type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import { made } from "../../test-support/topology/topology-world.ts";
import { deliveryId } from "../delivery-id/delivery-id.ts";
import { type DueKind, markDue } from "../due/due.ts";
import { commandId } from "../event/event.ts";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  reportedInAnswer,
  sentAnswer,
} from "../http-operations/http-operations.ts";
import { positionId } from "../position-id/position-id.ts";
import { instant } from "../time/time.ts";
import { TELL_AFTER, UNREAD_GAP } from "../unattended/unattended.ts";

// Given due work marked before the deployment's owner closes the workspace,
// when the alarm calls while it is closed, then it runs nothing and asks wake
// for nothing, and every mark stays; when the owner opens it again, then the
// opening asks wake for a call at once, each mark held runs once, and mail
// nobody asked for is timed afresh from the opening (#455, part 2).

type Session = { readonly position: string; readonly token: string; readonly mailboxToken: string };

const ADA = { person: "ada-credential" } as const;
const OWNER = { person: "owner-credential" } as const;
const TEAMS = { payments: { lead: { role: "lead" }, worker: { role: "worker" } } };
const NOW = 10_000;
/** Before the mail sent at {@link NOW} could have lapsed. */
const CLOSED_AT = NOW + 1_000;
/** The first instant mail sent at {@link NOW} to a session that never asked has been unattended for {@link TELL_AFTER}. */
const MAIL_DUE = NOW + UNREAD_GAP + 1 + TELL_AFTER;
/** Long after the mail's lapse was first due. */
const OPENED_AT = MAIL_DUE + 3_600_000;

/** Each kind by name, so a kind added to {@link DueKind} fails to compile here until the test holds it too. */
const KINDS: { readonly [Kind in DueKind]: Kind } = {
  collection: "collection",
  returns: "returns",
  drain: "drain",
  unasked: "unasked",
  tell: "tell",
  session_returns: "session_returns",
  standing_join: "standing_join",
  limit_tell: "limit_tell",
  wake: "wake",
  wake_answer: "wake_answer",
};
const EVERY_KIND: readonly DueKind[] = Object.values(KINDS);

let world: HttpWorld;
afterEach(() => world.dispose());

function newWorld(): HttpWorld {
  const made = httpWorld();
  made.host.identity.signIn("ada-credential", "ada");
  made.host.identity.signIn("owner-credential", "olu");
  made.host.identity.ownDeployment("owner-credential");
  return made;
}

async function close(at: number): Promise<void> {
  resultOf(await world.post("close_workspace", { commandId: "close" }, { ...OWNER, now: at }));
}

async function open(at: number): Promise<void> {
  resultOf(await world.post("open_workspace", { commandId: "open" }, { ...OWNER, now: at }));
}

function unexpected(mark: { readonly error: unknown }): never {
  throw new Error("A mark was passed over", { cause: mark.error });
}

/** `runDue` at `at`, as the host's alarm runs it, without asking the fake wake to fire. */
async function runAt(at: number): Promise<void> {
  await world.core((core, host, context) => core.runDue(host, { context, passedOver: unexpected }), at);
}

/** The alarm's call: fires the fake wake at `at` and runs `runDue` then. */
async function alarm(at: number): Promise<void> {
  world.host.wake.fire(made(instant(at)));
  await runAt(at);
}

async function dueRows(): Promise<readonly unknown[]> {
  return world.core((_core, host) =>
    host.storage.transaction((tx) => tx.query("SELECT kind, stream_id, due_at FROM due ORDER BY kind, stream_id", [])),
  );
}

async function eventTypes(): Promise<readonly string[]> {
  return (await world.log()).map((event) => event.type);
}

describe("due work while the workspace is closed", () => {
  let position: string;
  beforeEach(async () => {
    world = newWorld();
    const applied = appliedTopologyAnswer.parse(
      resultOf(
        await world.post(
          "apply_topology",
          { commandId: "apply", topology: "build", baseVersion: 0, document: { topology: "build", teams: TEAMS } },
          ADA,
        ),
      ),
    );
    const first = applied.positions[0]?.id;
    if (first === undefined) throw new Error("The apply made no position");
    position = first;
  });

  it("keeps a mark of every kind, runs none and asks wake for nothing, however late the alarm calls", async () => {
    await world.core((_core, host) =>
      host.storage.transaction(async (tx) => {
        for (const kind of EVERY_KIND) {
          if (kind === "collection")
            await markDue(tx, { kind, delivery: made(deliveryId(position)), at: made(instant(NOW)) });
          else await markDue(tx, { kind, position: made(positionId(position)), at: made(instant(NOW)) });
        }
      }),
    );
    await close(CLOSED_AT);
    const marks = await dueRows();
    const events = await eventTypes();
    const asked = world.host.wake.asked.length;

    await runAt(OPENED_AT);

    expect(marks).toHaveLength(EVERY_KIND.length);
    expect(await dueRows()).toEqual(marks);
    expect(await eventTypes()).toEqual(events);
    expect(world.host.wake.asked).toHaveLength(asked);
  });

  it("asks wake for a call at the opening, so the marks held run then", async () => {
    await close(CLOSED_AT);
    const asked = world.host.wake.asked.length;

    await open(OPENED_AT);

    expect(world.host.wake.asked.slice(asked)).toEqual([OPENED_AT]);
  });

  it("asks wake again at an opening refused as already open, so an ask the first opening lost is made", async () => {
    await close(CLOSED_AT);
    const lost = new Error("the ask was lost");
    await expect(
      world.core(
        (core, host, context) =>
          core.openTheWorkspace(
            { storage: host.storage, identity: host.identity, wake: { callAt: () => Promise.reject(lost) } },
            { command: { commandId: made(commandId("open-lost")), openedBy: { kind: "person", id: "olu" } }, context },
          ),
        OPENED_AT,
      ),
    ).rejects.toBe(lost);
    const asked = world.host.wake.asked.length;

    const again = await world.post("open_workspace", { commandId: "open-again" }, { ...OWNER, now: OPENED_AT + 1 });

    expect(again.status).toBe(409);
    expect(world.host.wake.asked.slice(asked)).toEqual([OPENED_AT + 1]);
  });
});

describe("mail nobody asked for, in a workspace closed before its lapse", () => {
  let lead: Session;
  let worker: Session;
  beforeEach(async () => {
    world = newWorld();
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
    lead = await reportIn(idOf("payments/lead"));
    worker = await reportIn(idOf("payments/worker"));
    await sendToWorker("mail");
    await close(CLOSED_AT);
  });

  async function reportIn(position: string): Promise<Session> {
    const issued = issuedEnrolmentCodeAnswer.parse(
      resultOf(
        await world.post(
          "issue_enrolment_code",
          { commandId: `issue-${position}`, topology: "build", position },
          { ...ADA, now: NOW },
        ),
      ),
    );
    const reported = reportedInAnswer.parse(
      resultOf(await world.post("report_in", { commandId: `report-${position}`, code: issued.code }, { now: NOW })),
    );
    return { position, token: reported.token, mailboxToken: reported.mailboxToken.text };
  }

  async function sendToWorker(id: string): Promise<void> {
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
          { authorization: `Bearer ${lead.token}`, now: NOW },
        ),
      ),
    );
  }

  async function lapses(): Promise<readonly unknown[]> {
    return (await world.log())
      .filter((event) => event.type === "PositionAskLapsed")
      .map((event) => ({ position: event.stream.id, payload: event.payload }));
  }

  async function unaskedAt(): Promise<readonly unknown[]> {
    return world.core((_core, host) =>
      host.storage.transaction((tx) => tx.query("SELECT due_at FROM due WHERE kind = 'unasked'", [])),
    );
  }

  it("records no lapse at its first time while closed, and keeps the mark there", async () => {
    await alarm(MAIL_DUE);

    expect(await lapses()).toEqual([]);
    expect(await unaskedAt()).toEqual([{ due_at: MAIL_DUE }]);
  });

  it("is waited for afresh from the opening, so the alarm the opening asks for records no lapse", async () => {
    await open(OPENED_AT);
    await alarm(OPENED_AT);

    expect(await lapses()).toEqual([]);
    expect(await unaskedAt()).toEqual([{ due_at: OPENED_AT + TELL_AFTER }]);
  });

  it("records the lapse a millisecond short of its wait from the opening not at all, and at the wait's end once", async () => {
    await open(OPENED_AT);
    await alarm(OPENED_AT);
    await runAt(OPENED_AT + TELL_AFTER - 1);
    expect(await lapses()).toEqual([]);

    await alarm(OPENED_AT + TELL_AFTER);
    await runAt(OPENED_AT + TELL_AFTER + 1);

    expect(await lapses()).toEqual([
      { position: worker.position, payload: expect.objectContaining({ unattendedSince: OPENED_AT }) },
    ]);
  });
});

describe("a drain whose limit passed while the workspace was closed", () => {
  const DRAIN_ENDS_BY = 100_000;
  let worker: ReportedSession;
  let lead: ReportedSession;
  beforeEach(async () => {
    world = newWorld();
    ({ lead, worker } = await drainingWorker(world, { workerSessions: 1, drainEndsBy: DRAIN_ENDS_BY }));
  });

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
          { authorization: `Bearer ${lead.token}` },
        ),
      ),
    );
    const [delivery] = sent.deliveries;
    if (delivery === undefined) throw new Error("The send made no delivery");
    return delivery;
  }

  async function statusOf(delivery: string): Promise<string> {
    return world.core((core, host) =>
      host.storage.transaction(async (tx) => {
        const { state } = (await core.load(tx, core.Delivery, made(deliveryId(delivery)))).model;
        return state.status === "returned" ? `returned: ${state.returned.reason}` : state.status;
      }),
    );
  }

  async function expiries(): Promise<number> {
    return (await eventTypes()).filter((type) => type === "PositionDrainExpired").length;
  }

  it("does not expire while closed, and expires once at the opening, returning its mail then", async () => {
    const mail = await send("mail");
    await close(CLOSED_AT);

    await alarm(DRAIN_ENDS_BY + 1);
    expect(await expiries()).toBe(0);
    expect(await statusOf(mail)).not.toMatch(/^returned/);

    await open(OPENED_AT);
    await alarm(OPENED_AT);
    expect(await expiries()).toBe(1);
    expect(await statusOf(mail)).toBe("returned: drain_expired");

    world.host.wake.fireAgain(made(instant(OPENED_AT)));
    await runAt(OPENED_AT);
    expect(await expiries()).toBe(1);
  });
});
