import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type Answer,
  type HttpWorld,
  httpWorld,
  type PostOptions,
  resultOf,
} from "../../test-support/http/http-world.ts";
import { command, made } from "../../test-support/topology/topology-world.ts";
import type { NewEvent } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { Storage } from "../storage/storage.ts";
import { instant } from "../time/time.ts";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  type ReportedInAnswer,
  receivedAnswer,
  reportedInAnswer,
  type SentAnswer,
  sentAnswer,
} from "./http-operations.ts";

// Given a running workspace at a lead and three builders, with sessions bound
// to the lead and the first two builders and the lead's directive to the
// first builder outstanding, when the owner applies the file with two
// builders through the HTTP boundary, then the third builder is retired in
// the apply's command, and the kept positions, their bindings and their mail
// are as they were; and a key a session was bound to, or that holds mail, is
// still refused, saying which holds it (#247).

let world: HttpWorld;
beforeEach(() => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
});
afterEach(() => world.dispose());

const ADA = { person: "ada-credential" } as const;
const builders = (count: number) => ({
  topology: "build",
  teams: { politburo: { lead: { role: "lead" }, builders: { role: "worker", count } } },
});
const REPORTED_AT = 10_000;
const REAPPLIED_AT = 20_000;

function apply(commandId: string, baseVersion: number, document: object, now = REAPPLIED_AT): Promise<Answer> {
  return world.post("apply_topology", { commandId, topology: "build", baseVersion, document }, { ...ADA, now });
}

async function reportIn(position: string, name: string): Promise<ReportedInAnswer> {
  const issued = await world.post(
    "issue_enrolment_code",
    { commandId: `issue-${name}`, topology: "build", position },
    { ...ADA, now: REPORTED_AT },
  );
  const { code } = issuedEnrolmentCodeAnswer.parse(resultOf(issued));
  return reportedInAnswer.parse(
    resultOf(await world.post("report_in", { commandId: `report-${name}`, code }, { now: REPORTED_AT })),
  );
}

async function direct(from: PostOptions, position: string, commandId: string): Promise<SentAnswer> {
  return sentAnswer.parse(
    resultOf(
      await world.post(
        "send",
        { commandId, topology: "build", to: { kind: "position", position }, kind: "direct", body: "Ship it." },
        { now: REPORTED_AT, ...from },
      ),
    ),
  );
}

const as = (session: ReportedInAnswer): PostOptions => ({
  authorization: `Bearer ${session.token}`,
  now: REAPPLIED_AT + 1_000,
});

type Running = {
  readonly ids: ReadonlyMap<string, string>;
  readonly lead: ReportedInAnswer;
  readonly first: ReportedInAnswer;
  readonly second: ReportedInAnswer;
};

/** Three builders applied, sessions bound to the lead and the first two, and the lead's directive to the first outstanding. */
async function running(): Promise<Running> {
  const applied = appliedTopologyAnswer.parse(resultOf(await apply("apply", 0, builders(3), 5_000)));
  const ids = new Map(applied.positions.map((position) => [position.key, position.id]));
  const id = (key: string) => ids.get(key) ?? "";
  const lead = await reportIn(id("politburo/lead"), "lead");
  const first = await reportIn(id("politburo/builders-1"), "builders-1");
  const second = await reportIn(id("politburo/builders-2"), "builders-2");
  await direct({ authorization: `Bearer ${lead.token}` }, id("politburo/builders-1"), "before");
  return { ids, lead, first, second };
}

/**
 * Records that `position`'s session at generation 1 was handed `delivery` and
 * acked it, up to its receipt or through its processing, as if it had, and
 * has the inbox rebuilt by the next call: a removed key's mail acked without
 * a session bound to it, which would hold the key itself.
 */
async function acked(position: string, delivery: string, upTo: "receipt" | "processing"): Promise<void> {
  const at = made(instant(REAPPLIED_AT));
  const stream = { kind: "delivery", id: delivery } as const;
  const by = { kind: "position", id: position } as const;
  const events: NewEvent[] = [
    {
      type: "DeliveryHandedOver",
      v: 1,
      stream,
      assertedBy: { kind: "control_plane" },
      occurredAt: at,
      commandId: command("handed"),
      payload: { route: "receive", generation: 1 },
    },
    {
      type: "ReceiptAcked",
      v: 1,
      stream,
      assertedBy: by,
      occurredAt: at,
      commandId: command("receipt"),
      payload: { generation: 1 },
    },
    ...(upTo === "processing"
      ? [
          {
            type: "ProcessingAcked",
            v: 1,
            stream,
            assertedBy: by,
            occurredAt: at,
            commandId: command("processing"),
            payload: { outcome: "finished", generation: 1 },
          },
        ]
      : []),
  ];
  await world.core(async (core, host) => {
    await host.storage.transaction(async (tx) => {
      const appended = await core.appendEvents(tx, { stream, expectedVersion: 1, recordedAt: at, events });
      if (!appended.ok) throw new Error(`Acks not appended: ${appended.error.code}`);
      // Appended events reach no projector; the next call's opening rebuilds the inbox.
      await tx.exec("DELETE FROM projector_versions WHERE projector = 'inbox'", []);
    });
  }, REAPPLIED_AT);
}

/** The one delivery a send made. */
function only({ deliveries }: SentAnswer): string {
  const [delivery] = deliveries;
  if (delivery === undefined || deliveries.length !== 1) throw new Error("A send that made other than one delivery");
  return delivery;
}

function idOf(ids: ReadonlyMap<string, string>, key: string): string {
  const found = ids.get(key);
  if (found === undefined) throw new Error(`No position ${key}`);
  return found;
}

describe("dropping a count over a running workspace, while the key removed is held", () => {
  it("refuses it as a session's while a session was bound to it, appending nothing and storing the refusal", async () => {
    const { ids } = await running();
    await reportIn(idOf(ids, "politburo/builders-3"), "builders-3");
    const before = await world.log();
    const outcomesBefore = await world.outcomeIds();

    const answer = await apply("drop", 1, builders(2));

    expect({ status: answer.status, body: answer.body }).toEqual({
      status: 409,
      body: {
        error: {
          code: "topology_reapply_not_supported",
          detail: { change: "position_removed", key: "politburo/builders-3", heldBy: "session" },
        },
      },
    });
    expect(await world.log()).toEqual(before);
    // The decision's refusal is stored as the command's outcome, unlike mail's,
    // which the look gives before the command and which stores nothing.
    expect(await world.outcomeIds()).toHaveLength(outcomesBefore.length + 1);
  });

  it("refuses it as mail's while it holds mail, though no session was ever bound to it", async () => {
    const { ids } = await running();
    await direct(ADA, idOf(ids, "politburo/builders-3"), "to-builders-3");
    const before = await world.log();

    const answer = await apply("drop", 1, builders(2));

    expect(answer.body).toEqual({
      error: {
        code: "topology_reapply_not_supported",
        detail: { change: "position_removed", key: "politburo/builders-3", heldBy: "mail" },
      },
    });
    expect(await world.log()).toEqual(before);
  });

  it("stores nothing for mail's refusal, not even an outcome, so the same command id is a new command", async () => {
    const { ids } = await running();
    await direct(ADA, idOf(ids, "politburo/builders-3"), "to-builders-3");
    const before = await world.everyValue();

    expect((await apply("drop", 1, builders(2))).status).toBe(409);

    expect(await world.everyValue()).toEqual(before);
    // A refusal stored under "drop" would be replayed here; an apply that
    // removes nothing goes through under it instead.
    const grown = appliedTopologyAnswer.parse(resultOf(await apply("drop", 1, builders(4))));
    expect(grown.version).toBe(2);
  });

  it("replays a refusal stored before the key came to hold mail, under the same command id", async () => {
    // The lead's role changed, after the third builder in the order of keys:
    // the decision refuses the role change, since the third holds nothing yet.
    const { ids } = await running();
    const changed = {
      topology: "build",
      teams: { politburo: { lead: { role: "worker" }, builders: { role: "worker", count: 2 } } },
    };
    const refusal = {
      error: {
        code: "topology_reapply_not_supported",
        detail: { change: "position_role_changed", key: "politburo/lead" },
      },
    };
    expect((await apply("mixed", 1, changed)).body).toEqual(refusal);
    await direct(ADA, idOf(ids, "politburo/builders-3"), "to-builders-3");

    expect((await apply("mixed", 1, changed)).body).toEqual(refusal);
    expect((await apply("fresh", 1, changed)).body).toEqual({
      error: {
        code: "topology_reapply_not_supported",
        detail: { change: "position_removed", key: "politburo/builders-3", heldBy: "mail" },
      },
    });
  });

  it("is still refused as mail's while the mail's receipt alone is acked", async () => {
    const { ids } = await running();
    const third = idOf(ids, "politburo/builders-3");
    await acked(third, only(await direct(ADA, third, "to-builders-3")), "receipt");

    const answer = await apply("drop", 1, builders(2));

    expect(answer.body).toEqual({
      error: {
        code: "topology_reapply_not_supported",
        detail: { change: "position_removed", key: "politburo/builders-3", heldBy: "mail" },
      },
    });
  });
});

describe("the topology moving between the apply's look and its command", () => {
  type Core = Parameters<Parameters<HttpWorld["core"]>[0]>[0];
  type Host = Parameters<Parameters<HttpWorld["core"]>[0]>[1];
  type Between = (core: Core, host: Host, context: CallContext) => Promise<void>;

  const applying = (
    core: Core,
    apply: {
      readonly commandId: string;
      readonly baseVersion: number;
      readonly document: object;
      readonly by?: string;
    },
  ) => ({
    commandId: command(apply.commandId),
    topology: made(core.topologyName("build")),
    baseVersion: apply.baseVersion,
    document: apply.document,
    appliedBy: { kind: "person", id: apply.by ?? "ada" } as const,
  });

  /** Applies `document` at `baseVersion` between the look and the command, refusing nothing. */
  const applied =
    (baseVersion: number, document: object): Between =>
    async (core, host, context) => {
      const between = await core.applyTopology(host.storage, {
        command: applying(core, { commandId: "between", baseVersion, document }),
        context,
      });
      if (!between.ok) throw new Error(`The apply between refused: ${between.error.code}`);
    };

  /** Binds `person` as an owner of the topology between the look and the command, refusing nothing. */
  const bound =
    (person: string): Between =>
    async (core, host, context) => {
      const binding = await core.handle(host.storage, {
        handler: core.bindRole,
        command: {
          commandId: command("bind-between"),
          topology: made(core.topologyName("build")),
          person,
          role: "owner",
          boundBy: { kind: "person", id: "ada" },
        },
        context,
      });
      if (!binding.ok) throw new Error(`The binding between refused: ${binding.error.code}`);
    };

  /**
   * Applies `raced` through a storage that runs `between` (by default an
   * apply at base 1 of four builders) before the operation's second
   * transaction, the command's: the first is the look.
   */
  async function race(
    raced: { readonly baseVersion: number; readonly document: object; readonly by?: string },
    between: Between = applied(1, builders(4)),
  ) {
    return world.core(async (core, host) => {
      let transactions = 0;
      let ids = 0;
      const context: CallContext = {
        now: made(instant(REAPPLIED_AT)),
        newId: () => {
          ids += 1;
          return `race-${ids}`;
        },
      };
      const storage: Storage = {
        transaction: async (work) => {
          transactions += 1;
          if (transactions === 2) await between(core, host, context);
          return host.storage.transaction(work);
        },
      };
      const answer = await core.applyTopology(storage, {
        command: applying(core, { ...raced, commandId: "raced" }),
        context,
      });
      return { answer, transactions };
    }, REAPPLIED_AT);
  }

  it("refuses as topology_version_moved a base the apply between made current, never as a conflict naming that base", async () => {
    // The look reads version 1, where base 2 is not current and removes
    // nothing; the apply between then makes version 2, with a fourth builder,
    // which the command's document drops. Its base is current by then, so a
    // conflict would carry as current the base the command sent.
    await running();

    const { answer, transactions } = await race({ baseVersion: 2, document: builders(3) });

    expect(transactions).toBe(2);
    expect(answer).toEqual({ ok: false, error: { code: "topology_version_moved" } });
    // The decision's refusal is stored, so the same command id replays it.
    const again = await world.core(
      (core, host) =>
        core.applyTopology(host.storage, {
          command: {
            commandId: command("raced"),
            topology: made(core.topologyName("build")),
            baseVersion: 2,
            document: builders(3),
            appliedBy: { kind: "person", id: "ada" },
          },
          context: { now: made(instant(REAPPLIED_AT)), newId: () => "unused" },
        }),
      REAPPLIED_AT,
    );
    expect(again).toEqual(answer);
  });

  it("refuses as a conflict, naming the version between, a base current at the look and not by the command", async () => {
    await running();

    const { answer } = await race({ baseVersion: 1, document: builders(2) });

    expect(answer).toEqual({ ok: false, error: { code: "topology_version_conflict", current: 2 } });
  });

  // The look stops at a refusal it leaves to the decision before it judges
  // the mail of a key removed. Mail there before the look is not the race
  // accepted, so a refusal gone by the command must not retire it.
  it("refuses as topology_version_moved a key removed that held mail when the look stopped at a conflict the apply between ended", async () => {
    // The look reads version 1, where base 2 is not current; the apply
    // between makes version 2 with the same keys, so the ids named still match.
    const { ids } = await running();
    const third = idOf(ids, "politburo/builders-3");
    await direct(ADA, third, "to-builders-3");

    const { answer, transactions } = await race({ baseVersion: 2, document: builders(2) }, applied(1, builders(3)));

    expect(transactions).toBe(2);
    expect(answer).toEqual({ ok: false, error: { code: "topology_version_moved" } });
    expect((await world.log()).filter((event) => event.type === "PositionRetired")).toEqual([]);
  });

  it("refuses as topology_version_moved a key removed that held mail when the look found the caller no owner and one was bound between", async () => {
    const { ids } = await running();
    const third = idOf(ids, "politburo/builders-3");
    await direct(ADA, third, "to-builders-3");

    const { answer } = await race({ baseVersion: 1, document: builders(2), by: "bob" }, bound("bob"));

    expect(answer).toEqual({ ok: false, error: { code: "topology_version_moved" } });
    expect((await world.log()).filter((event) => event.type === "PositionRetired")).toEqual([]);
  });

  it("retires a key removed that held no mail when the look found the caller no owner and one was bound between", async () => {
    // Mail that lands after the look is the race accepted, so a look that
    // found none leaves the command to the decision.
    const { ids } = await running();

    const { answer } = await race({ baseVersion: 1, document: builders(2), by: "bob" }, bound("bob"));

    expect(answer.ok).toBe(true);
    expect((await world.log()).at(-1)).toMatchObject({
      type: "PositionRetired",
      stream: { id: idOf(ids, "politburo/builders-3") },
    });
  });
});

describe("dropping a count over a running workspace, while nothing holds the key removed", () => {
  it("retires the third builder in the apply's command, at version 2, keeping the other positions' ids", async () => {
    const { ids } = await running();
    const before = await world.log();
    const bindingsBefore = before.filter((event) => event.stream.kind === "role-bindings");

    const applied = appliedTopologyAnswer.parse(resultOf(await apply("drop", 1, builders(2))));

    expect(applied.version).toBe(2);
    expect(applied.positions).toEqual(
      ["politburo/builders-1", "politburo/builders-2", "politburo/lead"].map((key) => ({ key, id: idOf(ids, key) })),
    );
    const third = idOf(ids, "politburo/builders-3");
    // The apply's command appended every event after those before it.
    const command = (await world.log()).slice(before.length);
    expect(command.map((event) => [event.type, event.stream.id])).toEqual([
      ["TopologyApplied", "build"],
      ...[...ids].filter(([key]) => key !== "politburo/builders-3").map(([, id]) => ["PositionVersionApplied", id]),
      ["PositionRetired", third],
    ]);
    expect(command.at(-1)?.payload).toEqual({ topologyVersion: 2 });
    expect((await world.log()).filter((event) => event.stream.kind === "role-bindings")).toEqual(bindingsBefore);
  });

  it("refuses a send to the retired third builder as retired, from a session and from an owner", async () => {
    const { ids, lead } = await running();
    await apply("drop", 1, builders(2));
    const third = idOf(ids, "politburo/builders-3");
    const to = { kind: "position", position: third };

    for (const [commandId, from] of [
      ["lead-to-retired", { authorization: `Bearer ${lead.token}` }],
      ["owner-to-retired", ADA],
    ] as const) {
      const answer = await world.post(
        "send",
        { commandId, topology: "build", to, kind: "direct", body: "Ship it." },
        { now: REAPPLIED_AT + 1_000, ...from },
      );

      expect(answer.status).toBe(409);
      expect(answer.body).toEqual({ error: { code: "message_recipient_retired" } });
    }
  });

  it("goes through under the command id mail refused, once that mail's processing is acked", async () => {
    const { ids } = await running();
    const third = idOf(ids, "politburo/builders-3");
    const delivery = only(await direct(ADA, third, "to-builders-3"));
    expect((await apply("drop", 1, builders(2))).status).toBe(409);
    await acked(third, delivery, "processing");

    const applied = appliedTopologyAnswer.parse(resultOf(await apply("drop", 1, builders(2))));

    expect(applied.version).toBe(2);
    expect((await world.log()).at(-1)).toMatchObject({ type: "PositionRetired", stream: { id: third } });
  });

  it("leaves the kept sessions' tokens accepted and the first builder's mail outstanding", async () => {
    const staffed = await running();
    await apply("drop", 1, builders(2));

    const received = receivedAnswer.parse(
      resultOf(await world.post("receive", { topology: "build", after: 0 }, as(staffed.first))),
    );

    expect(received.notices).toHaveLength(1);
    for (const session of [staffed.lead, staffed.second]) {
      const answer = await world.post("receive", { topology: "build", after: 0 }, as(session));
      expect(answer.status).toBe(200);
    }
  });

  it("gives the key brought back a new id, so the retired position's log and mail are not reached under it", async () => {
    const { ids, lead } = await running();
    await apply("drop", 1, builders(2));
    const third = idOf(ids, "politburo/builders-3");
    const retiredLog = (await world.log()).filter((event) => event.stream.id === third);

    const back = appliedTopologyAnswer.parse(resultOf(await apply("back", 2, builders(3), REAPPLIED_AT + 2_000)));
    const brought = back.positions.find((position) => position.key === "politburo/builders-3");
    if (brought === undefined) throw new Error("The key did not come back");
    await direct({ authorization: `Bearer ${lead.token}` }, brought.id, "to-the-new-third");
    const session = await reportIn(brought.id, "builders-3-again");

    expect(brought.id).not.toBe(third);
    expect([...ids.values()]).not.toContain(brought.id);
    expect((await world.log()).filter((event) => event.stream.id === third)).toEqual(retiredLog);
    expect(retiredLog.map((event) => event.type)).toEqual(["PositionCreated", "PositionRetired"]);
    expect(session.position).toBe(brought.id);
    const received = receivedAnswer.parse(
      resultOf(await world.post("receive", { topology: "build", after: 0 }, as(session))),
    );
    expect(received.notices).toHaveLength(1);
  });
});
