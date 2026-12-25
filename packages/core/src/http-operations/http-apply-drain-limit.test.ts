import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Answer, type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import {
  appliedTopologyAnswer,
  DRAIN_LIMIT_MAX,
  DRAIN_LIMIT_MIN,
  issuedEnrolmentCodeAnswer,
  reportedInAnswer,
  topologyPlanAnswer,
} from "./http-operations.ts";

// Given three builders applied and a session bound to the second, when the
// owner applies the file with one builder through the HTTP boundary and a
// drain limit, then the drain the apply gives is marked due the millisecond
// after its limit and wake is asked for that time; a termination, or a drain
// with no limit, marks no drain and asks wake only for the returns of the
// third builder, which the apply retires (#330). The route takes a limit in
// whole minutes from `DRAIN_LIMIT_MIN` to `DRAIN_LIMIT_MAX` and refuses one
// past either end, or not of whole minutes, before anything is stored (#297).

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
const LIMIT = 3_600_000;
const MINUTE = 60_000;
/** When the returns of the third builder, which every reapply here retires, fall due: a retry after the apply. */
const RETURNS_DUE = REAPPLIED_AT + MINUTE;

function apply(commandId: string, baseVersion: number, document: object, extra: object = {}): Promise<Answer> {
  return world.post(
    "apply_topology",
    { commandId, topology: "build", baseVersion, document, ...extra },
    { ...ADA, now: commandId === "apply" ? 5_000 : REAPPLIED_AT },
  );
}

/** Three builders applied and a session bound to the second, which the next apply removes; the third is unheld. */
async function running(): Promise<void> {
  const applied = appliedTopologyAnswer.parse(resultOf(await apply("apply", 0, builders(3))));
  const position = applied.positions.find((each) => each.key === "politburo/builders-2")?.id;
  if (position === undefined) throw new Error("No position politburo/builders-2");
  const issued = await world.post(
    "issue_enrolment_code",
    { commandId: "issue", topology: "build", position },
    { ...ADA, now: REPORTED_AT },
  );
  const { code } = issuedEnrolmentCodeAnswer.parse(resultOf(issued));
  reportedInAnswer.parse(resultOf(await world.post("report_in", { commandId: "report", code }, { now: REPORTED_AT })));
}

async function dueRows(): Promise<readonly unknown[]> {
  return world.core((_core, host) =>
    host.storage.transaction((tx) => tx.query("SELECT kind, due_at FROM due ORDER BY due_at", [])),
  );
}

async function logLength(): Promise<number> {
  return world.core((core, host) =>
    host.storage.transaction(async (tx) => (await core.readLog(tx, { after: 0, limit: 10_000 })).length),
  );
}

describe("an apply that drains a key with a limit", () => {
  it("marks the drain due the millisecond after its limit and asks wake for that time", async () => {
    await running();
    const asked = world.host.wake.asked.length;
    expect(resultOf(await apply("reapply", 1, builders(1), { drainLimit: LIMIT }))).toMatchObject({ version: 2 });
    expect(await dueRows()).toEqual([{ kind: "drain", due_at: REAPPLIED_AT + LIMIT + 1 }]);
    // Once before the command, so a cut-off apply has asked, and once after its commit,
    // each beside the ask for the returns of the third builder, retired.
    expect(world.host.wake.asked.slice(asked)).toEqual([
      REAPPLIED_AT + LIMIT + 1,
      RETURNS_DUE,
      REAPPLIED_AT + LIMIT + 1,
      RETURNS_DUE,
    ]);
  });

  it("retried asks wake again and marks nothing more", async () => {
    await running();
    await apply("reapply", 1, builders(1), { drainLimit: LIMIT });
    const asked = world.host.wake.asked.length;
    expect(resultOf(await apply("reapply", 1, builders(1), { drainLimit: LIMIT }))).toMatchObject({ version: 2 });
    expect(await dueRows()).toEqual([{ kind: "drain", due_at: REAPPLIED_AT + LIMIT + 1 }]);
    // A replay looks at nothing, so it asks for the returns only after its command.
    expect(world.host.wake.asked.slice(asked)).toEqual([
      REAPPLIED_AT + LIMIT + 1,
      REAPPLIED_AT + LIMIT + 1,
      RETURNS_DUE,
    ]);
  });

  it("asks wake before the command, so one refused costs an alarm and marks nothing", async () => {
    await running();
    const asked = world.host.wake.asked.length;
    const applied = await apply("unused", 1, builders(2), { drainLimit: LIMIT });
    expect(applied).toMatchObject({ status: 422, body: { error: { code: "topology_drain_limit_unused" } } });
    expect(await dueRows()).toEqual([]);
    expect(world.host.wake.asked.slice(asked)).toEqual([REAPPLIED_AT + LIMIT + 1, RETURNS_DUE]);
  });
});

describe("an apply that ends a held key without a limit", () => {
  it("by a drain with no limit marks no drain and asks only for the returns of the key it retires", async () => {
    await running();
    const asked = world.host.wake.asked.length;
    expect(resultOf(await apply("reapply", 1, builders(1)))).toMatchObject({ version: 2 });
    expect(await dueRows()).toEqual([]);
    expect(world.host.wake.asked.slice(asked)).toEqual([RETURNS_DUE, RETURNS_DUE]);
  });

  it("by terminating it marks no drain and asks only for the returns of the keys it retires", async () => {
    await running();
    const asked = world.host.wake.asked.length;
    const terminate = { terminate: "removed" };
    expect(resultOf(await apply("reapply", 1, builders(1), terminate))).toMatchObject({ version: 2 });
    expect(await dueRows()).toEqual([]);
    expect(world.host.wake.asked.slice(asked)).toEqual([RETURNS_DUE, RETURNS_DUE]);
  });
});

describe("the route's drain limit", () => {
  it("takes the least and the most it allows", async () => {
    for (const [index, limit] of [DRAIN_LIMIT_MIN, DRAIN_LIMIT_MAX].entries()) {
      world.dispose();
      world = httpWorld();
      world.host.identity.signIn("ada-credential", "ada");
      await running();
      expect(resultOf(await apply(`reapply-${index}`, 1, builders(1), { drainLimit: limit }))).toMatchObject({
        version: 2,
      });
      expect(await dueRows()).toEqual([{ kind: "drain", due_at: REAPPLIED_AT + limit + 1 }]);
    }
  });

  it("refuses a minute short of the least, a minute past the most, part of a minute, a fraction and a text before anything is stored", async () => {
    await running();
    const before = await logLength();
    for (const [index, limit] of [
      DRAIN_LIMIT_MIN - MINUTE,
      DRAIN_LIMIT_MAX + MINUTE,
      DRAIN_LIMIT_MIN + 1,
      DRAIN_LIMIT_MAX + 1,
      0,
      LIMIT + 0.5,
      String(LIMIT),
      -LIMIT,
    ].entries()) {
      const answer = await apply(`refused-${index}`, 1, builders(1), { drainLimit: limit });
      expect(answer.status).toBe(400);
      expect(answer.body).toMatchObject({ error: { code: "request_invalid", path: ["drainLimit"] } });
    }
    expect(await logLength()).toBe(before);
    expect(await dueRows()).toEqual([]);
  });
});

describe("a plan given a drain limit", () => {
  async function hashOf(extra: object = {}): Promise<string> {
    const answer = await world.post(
      "plan_topology",
      { topology: "build", document: builders(1), ...extra },
      { ...ADA, now: REAPPLIED_AT },
    );
    return topologyPlanAnswer.parse(resultOf(answer)).hash;
  }

  it("has a hash of its own, which an apply with the same limit names and one with another limit does not", async () => {
    await running();
    const limited = await hashOf({ drainLimit: LIMIT });
    const unlimited = await hashOf();
    expect(limited).not.toBe(unlimited);
    expect(await hashOf({ drainLimit: LIMIT + MINUTE })).not.toBe(limited);

    const stale = await apply("other", 1, builders(1), { drainLimit: LIMIT + MINUTE, planHash: limited });
    expect(stale).toMatchObject({
      status: 409,
      body: { error: { code: "topology_plan_stale", current: await hashOf({ drainLimit: LIMIT + MINUTE }) } },
    });
    const none = await apply("none", 1, builders(1), { planHash: limited });
    expect(none).toMatchObject({ status: 409, body: { error: { code: "topology_plan_stale", current: unlimited } } });
    expect(resultOf(await apply("named", 1, builders(1), { drainLimit: LIMIT, planHash: limited }))).toMatchObject({
      version: 2,
    });
  });

  it("is refused as topology_drain_limit_unused where it drains no key, as the apply is", async () => {
    await running();
    const plan = await world.post(
      "plan_topology",
      { topology: "build", document: builders(2), drainLimit: LIMIT },
      { ...ADA, now: REAPPLIED_AT },
    );
    const terminated = await world.post(
      "plan_topology",
      { topology: "build", document: builders(1), terminate: "removed", drainLimit: LIMIT },
      { ...ADA, now: REAPPLIED_AT },
    );
    const applied = await apply("unused", 1, builders(2), { drainLimit: LIMIT });
    for (const answer of [plan, terminated, applied]) {
      expect(answer).toMatchObject({ status: 422, body: { error: { code: "topology_drain_limit_unused" } } });
    }
  });

  it("refuses a limit past the most before planning", async () => {
    await running();
    const answer = await world.post(
      "plan_topology",
      { topology: "build", document: builders(1), drainLimit: DRAIN_LIMIT_MAX + MINUTE },
      ADA,
    );
    expect(answer).toMatchObject({ status: 400, body: { error: { code: "request_invalid", path: ["drainLimit"] } } });
  });
});
