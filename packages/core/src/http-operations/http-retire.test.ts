import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type Answer,
  type HttpWorld,
  httpWorld,
  type PostOptions,
  resultOf,
} from "../../test-support/http/http-world.ts";
import { command, made } from "../../test-support/topology/topology-world.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { PersonStanding } from "../identity/identity.ts";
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
// first builder open, when the owner applies the file with two
// builders through the HTTP boundary, then the third builder is retired in
// the apply's command, and the kept positions, their bindings and their mail
// are as they were; a key a session holds drains, or ends at once when the
// owner names it to terminate, and the mail of a key that retires goes back
// to its senders (#247, #259).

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

/** Three builders applied, sessions bound to the lead and the first two, and the lead's directive to the first open. */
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

/**
 * Each event the log holds past `before`, as its type, stream id, asserter
 * and return reason, but for the kept positions' PositionVersionApplied,
 * which every re-apply writes whatever it removes.
 */
async function since(before: readonly unknown[]): Promise<readonly (readonly unknown[])[]> {
  const after = (await world.log()).slice(before.length);
  return after
    .filter(({ type }) => type !== "PositionVersionApplied")
    .map((event) => [
      event.type,
      event.stream.id,
      event.assertedBy.kind,
      ...(event.type === "DeliveryReturned" ? [returnReasonOf(event.payload)] : []),
    ]);
}

/** The reason a stored return gives, which version 3 keeps under its recipient. */
function returnReasonOf(payload: unknown): unknown {
  const recipient = typeof payload === "object" && payload !== null ? Reflect.get(payload, "recipient") : undefined;
  return typeof recipient === "object" && recipient !== null ? Reflect.get(recipient, "reason") : undefined;
}

const READS_CHARTER = { "politburo-charter": "reads" } as const;

function terminating(commandId: string, terminate: unknown): Promise<Answer> {
  return world.post(
    "apply_topology",
    { commandId, topology: "build", baseVersion: 1, document: builders(2), terminate },
    { ...ADA, now: REAPPLIED_AT, headers: READS_CHARTER },
  );
}

describe("changing a kept key's role (#329)", () => {
  it.each(["bound", "unbound"])("refuses a new role for a kept key with its session %s", async (binding) => {
    const original = builders(3);
    const applied = appliedTopologyAnswer.parse(resultOf(await apply("apply", 0, original, 5_000)));
    if (binding === "bound") {
      const ids = new Map(applied.positions.map(({ key, id }) => [key, id]));
      await reportIn(idOf(ids, "politburo/lead"), "lead");
    }
    const before = await world.log();
    const changed = {
      ...original,
      teams: { politburo: { ...original.teams.politburo, lead: { role: "worker" } } },
    };

    const answer = await apply("change-role", 1, changed);

    expect(answer.body).toEqual({
      error: {
        code: "topology_reapply_not_supported",
        detail: { change: "position_role_changed", key: "politburo/lead" },
      },
    });
    expect(await world.log()).toEqual(before);
  });
});

describe("dropping a count over a running workspace, by what holds the key removed (#259)", () => {
  it("drains a key a session holds, leaving its mail open and its session bound until it hands over", async () => {
    const { ids, lead } = await running();
    const third = idOf(ids, "politburo/builders-3");
    const session = await reportIn(third, "builders-3");
    await direct({ authorization: `Bearer ${lead.token}` }, third, "to-builders-3");
    const before = await world.log();

    const answer = appliedTopologyAnswer.parse(resultOf(await apply("drop", 1, builders(2))));

    expect(answer.version).toBe(2);
    expect(await since(before)).toEqual([
      ["TopologyApplied", "build", "control_plane"],
      ["PositionDrainApplied", third, "control_plane"],
    ]);
    // The draining session still speaks for the position.
    expect((await world.post("heartbeat", {}, as(session))).status).toBe(200);
  });

  it("terminates a key a session holds when it is named, retiring it as the owner and returning its mail as owner_ended", async () => {
    const { ids, lead } = await running();
    const third = idOf(ids, "politburo/builders-3");
    const session = await reportIn(third, "builders-3");
    const sent = only(await direct({ authorization: `Bearer ${lead.token}` }, third, "to-builders-3"));
    const before = await world.log();

    const answer = await terminating("drop", ["politburo/builders-3"]);

    expect(appliedTopologyAnswer.parse(resultOf(answer))).toMatchObject({
      version: 2,
      terminated: ["politburo/builders-3"],
      unreturned: 0,
    });
    expect(await since(before)).toEqual([
      ["TopologyApplied", "build", "control_plane"],
      ["PositionDrainApplied", third, "control_plane"],
      ["PositionRetired", third, "person"],
      ["DeliveryReturned", sent, "control_plane", "owner_ended"],
    ]);
    expect((await world.post("heartbeat", {}, as(session))).status).not.toBe(200);
  });

  for (const [named, terminate] of [
    ["not named", undefined],
    ["named", ["politburo/builders-3"]],
    ["named as removed", "removed"],
  ] as const) {
    it(`retires a key no session holds and returns its mail as no_session, ${named} to terminate`, async () => {
      const { ids } = await running();
      const third = idOf(ids, "politburo/builders-3");
      const sent = only(await direct(ADA, third, "to-builders-3"));
      const before = await world.log();

      const answer = await terminating("drop", terminate);

      // A key no session holds is no session cut off, so it is never recorded as terminated.
      expect(appliedTopologyAnswer.parse(resultOf(answer))).toMatchObject({
        version: 2,
        terminated: [],
        unreturned: 0,
      });
      expect(await since(before)).toEqual([
        ["TopologyApplied", "build", "control_plane"],
        ["PositionRetired", third, "control_plane"],
        ["DeliveryReturned", sent, "control_plane", "no_session"],
      ]);
    });
  }

  it("refuses as topology_terminate_not_removed a key named that the document keeps, appending nothing and storing the refusal", async () => {
    await running();
    const before = await world.log();
    const outcomesBefore = await world.outcomeIds();

    const answer = await terminating("drop", ["politburo/builders-3", "politburo/builders-2"]);

    expect({ status: answer.status, body: answer.body }).toEqual({
      status: 422,
      body: { error: { code: "topology_terminate_not_removed", key: "politburo/builders-2" } },
    });
    expect(await world.log()).toEqual(before);
    expect(await world.outcomeIds()).toHaveLength(outcomesBefore.length + 1);
    // Stored, so the same command id replays it, and names the key only to a retry that names it too (#413).
    expect((await terminating("drop", ["politburo/builders-3", "politburo/builders-2"])).body).toEqual(answer.body);
    expect((await terminating("drop", "removed")).body).toEqual({ error: { code: "topology_terminate_not_removed" } });
  });

  it("answers terminated and unreturned only to a client that says it reads the charter", async () => {
    const { ids } = await running();
    await reportIn(idOf(ids, "politburo/builders-3"), "builders-3");
    const body = { commandId: "drop", topology: "build", baseVersion: 1, document: builders(2), terminate: "removed" };

    const plain = await world.post("apply_topology", body, { ...ADA, now: REAPPLIED_AT });
    const reading = await world.post("apply_topology", body, { ...ADA, now: REAPPLIED_AT, headers: READS_CHARTER });

    // The CLI up to 0.5.0 reads the answer with a strict schema.
    expect(Object.keys(Object(resultOf(plain))).sort()).toEqual(["positions", "topology", "version"]);
    expect(resultOf(reading)).toMatchObject({ terminated: ["politburo/builders-3"], unreturned: 0 });
  });

  it("replays a refusal stored before the key removed came to hold mail, under the same command id", async () => {
    // The lead's role changed, which the decision refuses whatever the third builder holds.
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
      readonly standing?: PersonStanding;
    },
  ) => ({
    commandId: command(apply.commandId),
    topology: made(core.topologyName("build")),
    baseVersion: apply.baseVersion,
    document: apply.document,
    appliedBy:
      apply.standing === undefined
        ? ({ kind: "person", id: apply.by ?? "ada" } as const)
        : ({ kind: "person", id: apply.by ?? "ada", standing: apply.standing } as const),
  });

  /** Applies `document` at `baseVersion` between the look and the command, refusing nothing. */
  const applied =
    (baseVersion: number, document: object): Between =>
    async (core, host, context) => {
      const between = await core.applyTopology(host, {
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

  /** Runs `role` on the role bindings, as `by`, for `person`, refusing nothing: a bind or an unbind. */
  const roleChanged =
    (role: {
      readonly change: "bind" | "unbind";
      readonly person: string;
      readonly by: string;
      readonly id: string;
    }): Between =>
    async (core, host, context) => {
      const topology = made(core.topologyName("build"));
      const by = { kind: "person", id: role.by } as const;
      const changed =
        role.change === "bind"
          ? await core.handle(host.storage, {
              handler: core.bindRole,
              command: { commandId: command(role.id), topology, person: role.person, role: "owner", boundBy: by },
              context,
            })
          : await core.handle(host.storage, {
              handler: core.unbindRole,
              command: {
                commandId: command(role.id),
                topology,
                person: role.person,
                role: "owner",
                unboundBy: by,
                counting: [role.by],
              },
              context,
            });
      if (!changed.ok) throw new Error(`The ${role.change} refused: ${changed.error.code}`);
    };

  /**
   * Applies `raced` through a storage that runs `between` (by default an
   * apply at base 1 of four builders) before the operation's second
   * transaction, the command's: the first is the look.
   */
  async function race(
    raced: {
      readonly baseVersion: number;
      readonly document: object;
      readonly by?: string;
      readonly standing?: PersonStanding;
    },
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
      const answer = await core.applyTopology(
        { storage, notify: host.notify, wake: host.wake },
        {
          command: applying(core, { ...raced, commandId: "raced" }),
          context,
        },
      );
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
        core.applyTopology(host, {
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

  it("refuses as topology_version_moved, stored, an owner the host cannot judge who was unbound between the look and the command", async () => {
    // The look admits Ada as an owner whatever the host says of her start;
    // Bob unbinds her before the command, which then meets a caller the
    // topology no longer admits, and whose start the host cannot judge.
    await running();
    await world.core(
      (core, host) =>
        roleChanged({ change: "bind", person: "bob", by: "ada", id: "bind-bob" })(core, host, {
          now: made(instant(REAPPLIED_AT)),
          newId: () => "unused",
        }),
      REAPPLIED_AT,
    );
    const UNKNOWN = { startsTopology: "unknown", makesWorkspaces: "no", raisesLimits: "yes" } as const;

    const { answer, transactions } = await race(
      { baseVersion: 1, document: builders(2), standing: UNKNOWN },
      roleChanged({ change: "unbind", person: "ada", by: "bob", id: "unbind-ada" }),
    );

    expect(transactions).toBe(2);
    expect(answer).toEqual({ ok: false, error: { code: "topology_version_moved" } });
    const again = await world.core(
      (core, host) =>
        core.applyTopology(host, {
          command: applying(core, { commandId: "raced", baseVersion: 1, document: builders(2), standing: UNKNOWN }),
          context: { now: made(instant(REAPPLIED_AT)), newId: () => "unused" },
        }),
      REAPPLIED_AT,
    );
    // A retry is judged on who may apply before its stored answer is given:
    // Ada is no owner now, so she waits as anyone else would.
    expect(again).toEqual({ ok: false, error: { code: "topology_start_unknown" } });
    const outcome = await world.core(
      (_core, host) =>
        host.storage.transaction(async (tx) =>
          tx.query("SELECT outcome FROM command_outcomes WHERE command_id = ?", [command("raced")]),
        ),
      REAPPLIED_AT,
    );
    expect(JSON.stringify(outcome)).toContain("topology_version_moved");
  });

  it("refuses as a conflict, naming the version between, a base current at the look and not by the command", async () => {
    await running();

    const { answer } = await race({ baseVersion: 1, document: builders(2) });

    expect(answer).toEqual({ ok: false, error: { code: "topology_version_conflict", current: 2 } });
  });

  // The look names the ids removed and judges nothing a key holds, so an
  // apply or a binding between that leaves those ids as they were leaves the
  // command to the decision, which retires the key and returns its mail.
  it("retires a key removed that holds mail, returning it, when the look stopped at a conflict the apply between ended", async () => {
    // The look reads version 1, where base 2 is not current; the apply
    // between makes version 2 with the same keys, so the ids named still match.
    const { ids } = await running();
    const third = idOf(ids, "politburo/builders-3");
    const sent = only(await direct(ADA, third, "to-builders-3"));

    const { answer, transactions } = await race({ baseVersion: 2, document: builders(2) }, applied(1, builders(3)));

    expect(transactions).toBeGreaterThanOrEqual(2);
    expect(answer).toMatchObject({ ok: true, value: { unreturned: 0 } });
    expect((await world.log()).slice(-2)).toMatchObject([
      { type: "PositionRetired", stream: { id: third } },
      { type: "DeliveryReturned", stream: { id: sent }, payload: { recipient: { reason: "no_session" } } },
    ]);
  });

  it("retires a key removed that holds mail, returning it, when the look found the caller no owner and one was bound between", async () => {
    const { ids } = await running();
    const third = idOf(ids, "politburo/builders-3");
    const sent = only(await direct(ADA, third, "to-builders-3"));

    const { answer } = await race({ baseVersion: 1, document: builders(2), by: "bob" }, bound("bob"));

    expect(answer).toMatchObject({ ok: true, value: { unreturned: 0 } });
    expect((await world.log()).slice(-2)).toMatchObject([
      { type: "PositionRetired", stream: { id: third } },
      { type: "DeliveryReturned", stream: { id: sent }, payload: { recipient: { reason: "no_session" } } },
    ]);
  });

  // The look judges the bound on raising the limits only for a caller it
  // admits at a current base, so a file it passed over for either reason
  // that an apply or a binding between makes judgeable reaches the decision
  // raising a limit, and is refused there as overtaken, stored (#470).
  const MAY_NOT_RAISE = { startsTopology: "yes", makesWorkspaces: "no", raisesLimits: "no" } as const;
  const unbounded = { ...builders(3), limits: { sender_per_day: "none" } };

  // A maker the host cannot judge is refused as one it found may not raise
  // the limits: either way the decision has not judged the file as it now stands.
  it.each([
    ["may not raise them", MAY_NOT_RAISE],
    ["the host cannot judge", { ...MAY_NOT_RAISE, raisesLimits: "unknown" }],
  ] as const)(
    "refuses as topology_version_moved, stored, a raised limit at a base the apply between made current, where %s",
    async (_, standing) => {
      await running();
      const before = (await world.log()).length;

      const { answer, transactions } = await race(
        { baseVersion: 2, document: unbounded, standing },
        applied(1, builders(3)),
      );

      expect(transactions).toBe(2);
      expect(answer).toEqual({ ok: false, error: { code: "topology_version_moved" } });
      // Only the apply between was applied: version 3 never was.
      expect(
        (await world.log()).filter(({ type }, index) => index >= before && type === "TopologyApplied"),
      ).toHaveLength(1);
      const outcome = await world.core(
        (_core, host) =>
          host.storage.transaction(async (tx) =>
            tx.query("SELECT outcome FROM command_outcomes WHERE command_id = ?", [command("raced")]),
          ),
        REAPPLIED_AT,
      );
      expect(JSON.stringify(outcome)).toContain("topology_version_moved");
    },
  );

  it("refuses as topology_version_moved a raised limit by a caller the look found no owner and who was bound between", async () => {
    await running();
    const before = (await world.log()).length;

    const { answer } = await race(
      { baseVersion: 1, document: unbounded, by: "bob", standing: MAY_NOT_RAISE },
      bound("bob"),
    );

    expect(answer).toEqual({ ok: false, error: { code: "topology_version_moved" } });
    expect((await world.log()).slice(before).some(({ type }) => type === "TopologyApplied")).toBe(false);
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
    expect(command.at(-1)).toMatchObject({ v: 2, payload: { topologyVersion: 2, ended: { by: "apply" } } });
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

  it("leaves the kept sessions' tokens accepted and the first builder's mail open", async () => {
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

describe("the notices an apply that retires sends, after its commit (#259)", () => {
  /** The positions notified since `before` notices had been sent. */
  const noticesSince = (before: number): readonly string[] => world.host.notify.sent.slice(before);

  it("tells a position terminated, so its held receive ends, then the sender after each delivery that goes back", async () => {
    const { ids, lead } = await running();
    const third = idOf(ids, "politburo/builders-3");
    await reportIn(third, "builders-3");
    await direct({ authorization: `Bearer ${lead.token}` }, third, "to-builders-3");
    await direct({ authorization: `Bearer ${lead.token}` }, third, "to-builders-3-again");
    const before = world.host.notify.sent.length;

    expect((await terminating("drop", ["politburo/builders-3"])).status).toBe(200);

    // Once per return: a hold the sender takes again after the first notice
    // would otherwise hear nothing of the second return until its limit.
    expect(noticesSince(before)).toEqual([third, lead.position, lead.position]);
  });

  it("tells a drained position nothing, its session learning the drain from its next answer", async () => {
    const { ids, lead } = await running();
    const third = idOf(ids, "politburo/builders-3");
    await reportIn(third, "builders-3");
    await direct({ authorization: `Bearer ${lead.token}` }, third, "to-builders-3");
    const before = world.host.notify.sent.length;

    expect((await apply("drop", 1, builders(2))).status).toBe(200);

    expect(noticesSince(before)).toEqual([]);
  });

  it("tells the sender of mail at a key retired with no session bound, but not the key, nor a person who sent", async () => {
    const { ids, lead } = await running();
    const third = idOf(ids, "politburo/builders-3");
    await direct({ authorization: `Bearer ${lead.token}` }, third, "to-builders-3");
    await direct(ADA, third, "ada-to-builders-3");
    const before = world.host.notify.sent.length;

    expect((await apply("drop", 1, builders(2))).status).toBe(200);

    expect(noticesSince(before)).toEqual([lead.position]);
  });

  it("tells the sender again when the same apply is sent again, a notice being a hint the first may have lost", async () => {
    const { ids, lead } = await running();
    const third = idOf(ids, "politburo/builders-3");
    await reportIn(third, "builders-3");
    await direct({ authorization: `Bearer ${lead.token}` }, third, "to-builders-3");
    await terminating("drop", ["politburo/builders-3"]);
    const before = world.host.notify.sent.length;

    expect((await terminating("drop", ["politburo/builders-3"])).status).toBe(200);

    // The replay returns nothing more, so only the position terminated is told again.
    expect(noticesSince(before)).toEqual([third]);
  });

  it("tells the sender when a drained session hands over and its mail goes back", async () => {
    const { ids, lead } = await running();
    const third = idOf(ids, "politburo/builders-3");
    const session = await reportIn(third, "builders-3");
    await direct({ authorization: `Bearer ${lead.token}` }, third, "to-builders-3");
    await apply("drop", 1, builders(2));
    const before = world.host.notify.sent.length;

    expect((await world.post("hand_over", { commandId: "hand-over" }, as(session))).status).toBe(200);

    expect(noticesSince(before)).toEqual([lead.position]);
  });
});
