import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import { command } from "../../test-support/topology/topology-world.ts";
import { CHARTER_HEADER, CHARTER_READS, LIMITS_HEADER, LIMITS_READS } from "../http-route/http-route.ts";
import { Topology } from "../topology/topology.ts";
import {
  issuedEnrolmentCodeAnswer,
  listedPositionsAnswer,
  reportedInAnswer,
  topologyPlanAnswer,
} from "./http-operations.ts";

// Given a topology ada applied with send limits, when she plans a file that
// changes them, then the plan names the change of limits only to a client
// whose request says it reads it, as a released CLI reads each change with a
// closed list and would refuse the whole plan (#381, step 3).

let world: HttpWorld;
beforeEach(() => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
});
afterEach(() => world.dispose());

const ADA = { person: "ada-credential" } as const;
const TEAM = { lead: { role: "lead" }, worker: { role: "worker" } };
const LIMITED = { topology: "build", limits: { pair_per_hour: 60 }, teams: { payments: TEAM } };

async function planned(document: object, headers: Readonly<Record<string, string>>) {
  const applied = await world.post(
    "apply_topology",
    { commandId: "apply-1", topology: "build", baseVersion: 0, document: LIMITED },
    ADA,
  );
  expect(applied.status).toBe(200);
  return topologyPlanAnswer.parse(
    resultOf(await world.post("plan_topology", { topology: "build", document }, { ...ADA, headers })),
  );
}

describe("a plan that changes a topology's send limits", () => {
  const READS_BOTH = { [CHARTER_HEADER]: CHARTER_READS, [LIMITS_HEADER]: LIMITS_READS };

  it("names the change to a client that reads it, with or without the charter header", async () => {
    const changed = { ...LIMITED, limits: { pair_per_hour: 30 } };

    const reads = await planned(changed, READS_BOTH);
    const limitsOnly = await world.post(
      "plan_topology",
      { topology: "build", document: changed },
      { ...ADA, headers: { [LIMITS_HEADER]: LIMITS_READS } },
    );

    // Each setting that changes, where and from what to what, so a person sees it before applying (#381, step 4).
    expect(reads).not.toHaveProperty("groups");
    expect(reads.changes).toEqual([
      {
        change: "limits",
        mark: "taken",
        settings: [
          {
            place: { kind: "topology" },
            limit: "pair_per_hour",
            before: { kind: "set", value: 60 },
            after: { kind: "set", value: 30 },
          },
        ],
      },
    ]);
    expect(topologyPlanAnswer.parse(resultOf(limitsOnly)).changes.map(({ change }) => change)).toEqual(["limits"]);
  });

  it("names no change of limits to a released client, and every other change still", async () => {
    // A worker more, and the limits gone: the released client is told of the position and not of the limits.
    const changed = { topology: "build", teams: { payments: { ...TEAM, scribe: { role: "worker" } } } };
    const both = await planned(changed, READS_BOTH);
    const charterOnly = await world.post(
      "plan_topology",
      { topology: "build", document: changed },
      { ...ADA, headers: { [CHARTER_HEADER]: CHARTER_READS } },
    );
    const none = await world.post("plan_topology", { topology: "build", document: changed }, ADA);
    const otherValue = await world.post(
      "plan_topology",
      { topology: "build", document: changed },
      { ...ADA, headers: { [LIMITS_HEADER]: "yes" } },
    );

    const changes = (answer: Awaited<typeof none>) =>
      topologyPlanAnswer.parse(resultOf(answer)).changes.map(({ change, key }) => [change, key]);
    expect(both.changes.map(({ change, key }) => [change, key])).toEqual([
      ["position_added", "payments/scribe"],
      ["limits", undefined],
    ]);
    expect([changes(charterOnly), changes(none), changes(otherValue)]).toEqual([
      [["position_added", "payments/scribe"]],
      [["position_added", "payments/scribe"]],
      [["position_added", "payments/scribe"]],
    ]);
    // The hash is the plan's, whoever reads it, so an apply with it is judged the same.
    expect(topologyPlanAnswer.parse(resultOf(none)).hash).toBe(both.hash);
  });

  it("gives a released client, which shows a change of limits alone as no change, the hash its apply needs", async () => {
    const changed = { ...LIMITED, limits: { pair_per_hour: 30 } };
    const released = await planned(changed, {});
    const unchanged = topologyPlanAnswer.parse(
      resultOf(await world.post("plan_topology", { topology: "build", document: LIMITED }, ADA)),
    );
    expect(released.changes).toEqual([]);
    expect(released.hash).not.toBe(unchanged.hash);

    const stale = await world.post(
      "apply_topology",
      { commandId: "apply-stale", topology: "build", baseVersion: 1, document: LIMITED, planHash: released.hash },
      ADA,
    );
    expect(stale).toMatchObject({ status: 409, body: { error: { code: "topology_plan_stale" } } });
    const applied = await world.post(
      "apply_topology",
      { commandId: "apply-2", topology: "build", baseVersion: 1, document: changed, planHash: released.hash },
      ADA,
    );
    expect(resultOf(applied)).toMatchObject({ version: 2 });
    const after = await world.post(
      "plan_topology",
      { topology: "build", document: changed },
      { ...ADA, headers: { [LIMITS_HEADER]: LIMITS_READS } },
    );
    expect(topologyPlanAnswer.parse(resultOf(after)).changes).toEqual([]);
  });
});

it("only gives group ceilings to clients passing over unknown fields and only once when listing pages", async () => {
  const document = { ...LIMITED, teams: { payments: { ...TEAM, pool: { role: "worker", up_to: 6 } } } };
  const reader = { ...ADA, headers: { [CHARTER_HEADER]: CHARTER_READS } };
  const group = { key: "payments/pool", role: "worker", ceiling: 6 };
  expect(await planned(document, reader.headers)).toMatchObject({ groups: [{ ...group, change: "added" }] });
  const request = { topology: "build", document };
  expect(resultOf(await world.post("plan_topology", request, ADA))).not.toHaveProperty("groups");
  resultOf(await world.post("apply_topology", { ...request, commandId: "again", baseVersion: 1 }, reader));
  const list = async (after: number, caller: typeof ADA) =>
    resultOf(await world.post("list_positions", { topology: "build", after }, caller));
  expect(await list(0, reader)).toMatchObject({ groups: [group] });
  expect(await list(1, reader)).not.toHaveProperty("groups");
  expect(await list(0, ADA)).not.toHaveProperty("groups");
  const lead = listedPositionsAnswer
    .parse(await list(0, reader))
    .positions.find((entry) => entry.key === "payments/lead");
  if (!lead) throw new Error("No lead");
  const issued = issuedEnrolmentCodeAnswer.parse(
    resultOf(
      await world.post("issue_enrolment_code", { commandId: "issue", topology: "build", position: lead.id }, ADA),
    ),
  );
  const session = reportedInAnswer.parse(
    resultOf(await world.post("report_in", { commandId: "report", code: issued.code })),
  );
  const own = resultOf(
    await world.post(
      "list_positions",
      { topology: "build", after: 0 },
      { authorization: `Bearer ${session.token}`, headers: reader.headers },
    ),
  );
  expect(own).not.toHaveProperty("groups");
});

it("plans a role held only by a group as a membership change", async () => {
  const document = { ...LIMITED, teams: { payments: TEAM, tools: { pool: { role: "worker", up_to: 6 } } } };
  const plan = await planned(document, { [CHARTER_HEADER]: CHARTER_READS });
  expect(plan.changes).toContainEqual({ change: "memberships", mark: "taken" });
});

it("refuses removal and a different role over a recorded group position", async () => {
  const document = (role: string) => ({ topology: "build", teams: { payments: { pool: { role, up_to: 2 } } } });
  const request = { topology: "build", commandId: "first", baseVersion: 0, document: document("worker") };
  resultOf(await world.post("apply_topology", request, ADA));
  const reader = { ...ADA, headers: { [CHARTER_HEADER]: CHARTER_READS } };
  const plan = (file: object) => world.post("plan_topology", { topology: "build", document: file }, reader);
  expect(resultOf(await plan(document("lead")))).toMatchObject({ groups: [{ change: "changed", role: "lead" }] });
  // No join yet. Give the next apply a recorded carry and no numbered positions.
  const first = (await world.log()).find((event) => event.type === "TopologyApplied");
  if (!first) throw new Error("Missing first apply");
  const { payload } = Topology.events.parse({ type: first.type, v: first.v, payload: first.payload });
  await world.core((core, host) =>
    host.storage.transaction(async (tx) => {
      const appended = await core.appendEvents(tx, {
        stream: first.stream,
        expectedVersion: 1,
        recordedAt: first.recordedAt,
        events: [
          {
            type: "TopologyApplied",
            v: 7,
            stream: first.stream,
            assertedBy: first.assertedBy,
            occurredAt: first.occurredAt,
            commandId: command("second"),
            payload: { ...payload, version: 2, kept: [{ key: "payments/pool.maple-otter", id: "joined" }] },
          },
        ],
      });
      expect(appended.ok).toBe(true);
    }),
  );
  expect(await plan(document("lead"))).toMatchObject({
    status: 409,
    body: { error: { code: "group_role_changed", key: "payments/pool" } },
  });
  expect(await plan({ topology: "build", teams: { payments: {} } })).toMatchObject({
    status: 409,
    body: { error: { code: "group_not_empty", key: "payments/pool" } },
  });
});
