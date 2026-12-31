import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import { command, made } from "../../test-support/topology/topology-world.ts";
import { CHARTER_HEADER, CHARTER_READS, LIMITS_HEADER, LIMITS_READS } from "../http-route/http-route.ts";
import { redeemRoleInvite } from "../role-invite/role-invite-handlers.ts";
import { roleInviteId } from "../role-invite-id/role-invite-id.ts";
import {
  issuedEnrolmentCodeAnswer,
  issuedRoleInviteAnswer,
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

it("plans removal but refuses a different role over a recorded group position", async () => {
  const document = (role: string) => ({ topology: "build", teams: { payments: { pool: { role, up_to: 2 } } } });
  const request = { topology: "build", commandId: "first", baseVersion: 0, document: document("worker") };
  resultOf(await world.post("apply_topology", request, ADA));
  const reader = { ...ADA, headers: { [CHARTER_HEADER]: CHARTER_READS } };
  const plan = (file: object) => world.post("plan_topology", { topology: "build", document: file }, reader);
  expect(resultOf(await plan(document("lead")))).toMatchObject({ groups: [{ change: "changed", role: "lead" }] });
  const issued = issuedRoleInviteAnswer.parse(
    resultOf(
      await world.post("issue_role_invite", { commandId: "group", topology: "build", group: "payments/pool" }, ADA),
    ),
  );
  const invite = made(roleInviteId(issued.id));
  made(
    await world.core((_core, host, context) =>
      redeemRoleInvite(host, { command: { commandId: command("join"), invite }, context }),
    ),
  );
  expect(await plan(document("lead"))).toMatchObject({
    status: 409,
    body: { error: { code: "group_role_changed", key: "payments/pool" } },
  });
  expect(resultOf(await plan({ topology: "build", teams: { payments: {} } }))).toMatchObject({
    groups: [{ change: "removed", open: 1 }],
    consequences: { positions: [{ fate: "removed", bound: true, ending: "drain", outstanding: 0, uncollected: 0 }] },
  });
});

describe("removing a populated group", () => {
  const topology = "build";
  const group = "payments/pool";
  const reader = { ...ADA, headers: { [CHARTER_HEADER]: CHARTER_READS } };
  const full = { topology, teams: { payments: { pool: { role: "worker", up_to: 3 } } } };
  const empty = { topology, teams: { payments: {} } };
  const apply = (commandId: string, baseVersion: number, document: object, options = {}) =>
    world.post("apply_topology", { topology, commandId, baseVersion, document, ...options }, reader);
  const plan = (document: object, options = {}) =>
    world.post("plan_topology", { topology, document, ...options }, reader);
  const removing = async (options = {}) => topologyPlanAnswer.parse(resultOf(await plan(empty, options)));
  async function join(id: string) {
    const { code } = issuedRoleInviteAnswer.parse(
      resultOf(await world.post("issue_role_invite", { commandId: id, topology, group }, ADA)),
    );
    return reportedInAnswer.parse(resultOf(await world.post("report_in", { commandId: `join-${id}`, code })));
  }
  beforeEach(async () => {
    resultOf(await apply("initial", 0, full));
  });

  it("invalidates a removal plan on either a join or a departure without an apply", async () => {
    const before = await removing();
    const { position } = await join("first");
    const stale = { status: 409, body: { error: { code: "topology_plan_stale" } } };
    expect(await apply("late-join", 1, empty, { planHash: before.hash })).toMatchObject(stale);
    const during = await removing();
    resultOf(await world.post("end_session", { commandId: "leave", topology, position }, ADA));
    expect(await apply("late-end", 1, empty, { planHash: during.hash })).toMatchObject(stale);
    expect((await removing()).hash).toBe(before.hash);
  });

  it("terminates every member without starting a timed drain when asked to terminate all", async () => {
    const first = await join("first");
    const second = await join("second");
    const options = { terminate: "removed" };
    expect(await plan(empty, { ...options, drainLimit: 900_000 })).toMatchObject({
      status: 422,
      body: { error: { code: "topology_drain_limit_unused" } },
    });
    const all = await removing(options);
    expect(all.hash).not.toBe((await removing()).hash);
    expect(resultOf(await apply("all", 1, empty, { ...options, planHash: all.hash }))).toMatchObject({
      terminated: [first.key, second.key].sort(),
    });
    resultOf(await apply("immediate", 2, full));
    expect((await removing()).consequences.positions).toEqual([]);
  });

  it("terminates one, drains the others and refuses re-adding until the last drain ends", async () => {
    const one = await join("one");
    const two = await join("two");
    const three = await join("three");
    const options = { terminate: [two.key], drainLimit: 900_000 };
    const planned = await removing(options);
    expect(planned.consequences.positions).toContainEqual(
      expect.objectContaining({ key: two.key, ending: "terminate" }),
    );
    const remove = () => apply("remove", 1, empty, { ...options, planHash: planned.hash });
    const answer = resultOf(await remove());
    expect(answer).toMatchObject({ terminated: [two.key] });
    expect(resultOf(await remove())).toEqual(answer);
    const events = await world.log();
    const drained = [one.position, three.position].sort();
    expect(events.filter((e) => e.type === "TopologyApplied").at(-1)?.payload).toMatchObject({
      kept: [],
      retired: [],
      terminated: [],
      groupsRetired: [{ key: group, drained, terminated: [two.position] }],
    });
    const starts = events.filter((e) => e.type === "PositionDrainApplied");
    expect(starts).toHaveLength(3);
    for (const e of starts) {
      expect(e.payload.drainEndsBy !== undefined).toBe(e.stream.id !== two.position);
    }
    const blocked = { status: 409, body: { error: { code: "group_draining", key: group } } };
    expect(await plan(full)).toMatchObject(blocked);
    resultOf(await apply("between", 2, { topology, teams: { payments: { lead: { role: "lead" } } } }));
    expect(resultOf(await remove())).toEqual(answer);
    expect(await plan(full)).toMatchObject(blocked);
    for (const position of drained) {
      expect(await apply(`retry-${position}`, 3, full)).toMatchObject(blocked);
      resultOf(await world.post("end_drain", { commandId: position, topology, position }, ADA));
    }
    expect(await apply(`retry-${one.position}`, 3, full)).toMatchObject(blocked);
    const back = topologyPlanAnswer.parse(resultOf(await plan(full)));
    expect(back.groups).toMatchObject([{ key: group, open: 0 }]);
    resultOf(await apply("restore", 3, full, { planHash: back.hash }));
    expect((await join("new")).position).not.toBe(two.position);
  });
});
