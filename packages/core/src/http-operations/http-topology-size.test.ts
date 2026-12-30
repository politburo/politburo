import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import { made } from "../../test-support/topology/topology-world.ts";
import { commandId } from "../event/event.ts";
import { grantSet } from "../grant-set/grant-set.ts";
import { positionId } from "../position-id/position-id.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import { instant } from "../time/time.ts";
import { checkedContents } from "../topology/applied-size.ts";
import { Topology } from "../topology/topology.ts";
import { normaliseTopology } from "../topology-document/topology-document.ts";
import { parsePositionKey, topologyName } from "../topology-document/topology-names.ts";
import { appliedTopologyAnswer, issuedEnrolmentCodeAnswer } from "./http-operations.ts";

let world: HttpWorld;
beforeEach(() => {
  world = httpWorld();
});
afterEach(() => world.dispose());

// One topology-wide grant in each of 200 teams. Version 7 adds 31 bytes
// for two empty lists. Shorten one team path (-206) and the owner (-1),
// and lengthen one position name (+44 * 4) to stay exactly at the budget.
function documentAtBudget(): {
  topology: string;
  teams: Record<string, Record<string, { role: string }>>;
  roles: { r: { grants: { may: string; over: string }[] } };
} {
  return {
    topology: "build",
    teams: Object.fromEntries(
      Array.from({ length: 200 }, (_, i) => [
        `t${i}`.padEnd(i < 22 ? 43 : 42, "x"),
        { ["p".repeat(i === 198 ? 45 : 1)]: { role: "r" } },
      ]),
    ),
    roles: { r: { grants: [{ may: "read_threads", over: "topology" }] } },
  };
}

describe("the size of a TopologyApplied payload", () => {
  it("reserves a full id even when the carried position has a short one", () => {
    const document = made(normaliseTopology(documentAtBudget()));
    const key = made(parsePositionKey("payments/builders.maple-otter"));
    const size = checkedContents({
      version: 2,
      document,
      grants: grantSet(document),
      previous: [],
      previousGroups: [],
      joined: [{ key, id: made(positionId("x")) }],
      terminated: [],
      person: "owner",
      limited: false,
    });
    // The fixture alone fills the budget. Its empty kept list now holds one entry.
    const bytes = 1_900_000 + JSON.stringify({ key, id: "x".repeat(64) }).length;
    expect(size).toEqual({ ok: false, error: { code: "topology_too_large", bytes, budget: 1_900_000 } });
  });

  it("fits exactly with the longest new ids", () => {
    const name = topologyName("build");
    const now = instant(1);
    const id = commandId("apply");
    if (!id.ok || !name.ok || !now.ok) throw new Error("Invalid fixture");
    let issued = 0;
    const answer = Topology.fromEvents([]).apply(
      {
        commandId: id.value,
        topology: name.value,
        appliedBy: { kind: "person", id: "owner" },
        baseVersion: 0,
        document: documentAtBudget(),
        removing: [],
        addingBack: [],
      },
      {
        context: { now: now.value, newId: () => String(++issued).padStart(64, "x") },
        bindings: RoleBindings.fromEvents([]),
        removing: new Map(),
        addingBack: new Map(),
      },
    );
    if (!answer.ok) throw new Error(answer.error.code);
    expect(new TextEncoder().encode(JSON.stringify(answer.value[0]?.payload)).length).toBe(1_900_000);
  });

  it("refuses a first apply at the document limits before expanding the entire grant set to JSON", async () => {
    world.host.identity.signIn("credential", "person");
    const roles = Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [
        `r${i}`,
        {
          grants: Array.from({ length: 20 }, (_, j) => ({
            may: "read_threads",
            over: "topology",
            to: Array.from({ length: 20 }, (_, k) => `r${j + k}`),
          })),
        },
      ]),
    );
    const teams = Object.fromEntries(
      Array.from({ length: 200 }, (_, i) => [
        `t${i}`,
        Object.fromEntries(Array.from({ length: 5 }, (_, j) => [`p${j}`, { role: `r${j}` }])),
      ]),
    );
    const applied = await world.post(
      "apply_topology",
      { commandId: "large", topology: "build", baseVersion: 0, document: { topology: "build", teams, roles } },
      { person: "credential" },
    );
    expect(applied.status).toBe(422);
    expect(applied.body).toMatchObject({ error: { code: "topology_too_large", budget: 1_900_000 } });
  });

  it("shows a refused role change before judging the size of an apply that cannot go ahead", async () => {
    world.host.identity.signIn("credential", "personx");
    const caller = { person: "credential" } as const;
    const team = "t0".padEnd(43, "x");
    const document = { topology: "build", teams: { [team]: { p: { role: "worker" } } } };
    resultOf(
      await world.post("apply_topology", { commandId: "base", topology: "build", baseVersion: 0, document }, caller),
    );
    const request = { topology: "build", document: documentAtBudget() };
    // More than offset the shorter id of the one position the file keeps.
    request.document.teams["t199".padEnd(42, "x")] = { extra: { role: "r" }, p: { role: "r" } };
    const plan = await world.post("plan_topology", request, caller);
    const apply = await world.post("apply_topology", { ...request, commandId: "next", baseVersion: 1 }, caller);
    expect(apply.body).toMatchObject({
      error: { code: "topology_reapply_not_supported", detail: { change: "position_role_changed", key: `${team}/p` } },
    });
    expect(plan.body).toMatchObject({
      result: { changes: expect.arrayContaining([expect.objectContaining({ mark: "refused", key: `${team}/p` })]) },
    });
  });

  for (const extra of [0, 1]) {
    it(`counts kept, retired and terminated keys and a drain deadline ${extra === 0 ? "at the budget" : "one byte over"}`, async () => {
      world.host.identity.signIn("credential", extra === 0 ? "operator" : "operatorx");
      const caller = { person: "credential" } as const;
      const document = documentAtBudget();
      const kept = "t0".padEnd(43, "x");
      const before = {
        topology: "build",
        roles: document.roles,
        teams: { a: { a: { role: "worker" }, b: { role: "worker" } }, [kept]: { p: { role: "r" } } },
      };
      const base = appliedTopologyAnswer.parse(
        resultOf(
          await world.post(
            "apply_topology",
            { commandId: "base", topology: "build", baseVersion: 0, document: before },
            caller,
          ),
        ),
      );
      for (const { key, id } of base.positions) {
        if (!key.startsWith("a/")) continue;
        const issued = await world.post(
          "issue_enrolment_code",
          { commandId: `issue-${id}`, topology: "build", position: id },
          caller,
        );
        const { code } = issuedEnrolmentCodeAnswer.parse(resultOf(issued));
        resultOf(await world.post("report_in", { commandId: `report-${id}`, code }));
      }
      // The kept id costs four bytes. With the other lists and the
      // deadline the count is 30 over. One team byte costs 206 and
      // each extra position-name byte costs four (206 - 44 * 4 = 30).
      delete document.teams["t21".padEnd(43, "x")];
      document.teams["t21".padEnd(42, "x")] = { ["p".repeat(45)]: { role: "r" } };
      const request = { topology: "build", document, terminate: ["a/a"], drainLimit: 3_600_000 };
      const plan = await world.post("plan_topology", request, caller);
      const applied = await world.post("apply_topology", { ...request, commandId: "next", baseVersion: 1 }, caller);
      if (extra === 0) {
        expect(resultOf(plan)).toMatchObject({ baseVersion: 1 });
        expect(resultOf(applied)).toMatchObject({ version: 2 });
      } else {
        for (const answer of [plan, applied]) {
          expect(answer.body).toMatchObject({
            error: { code: "topology_too_large", bytes: 1_900_001, budget: 1_900_000 },
          });
        }
      }
    });
  }

  for (const extra of [0, 1]) {
    it(`plans and applies ${extra === 0 ? "at the budget" : "one byte over budget"} with ids still to be minted`, async () => {
      world.host.identity.signIn("credential", extra === 0 ? "owner" : "ownerx");
      const caller = { person: "credential" } as const;
      const before = { topology: "build", teams: { a: { old: { role: "worker", up_to: 1 } } } };
      resultOf(
        await world.post(
          "apply_topology",
          { commandId: "base", topology: "build", baseVersion: 0, document: before },
          caller,
        ),
      );
      // A group on an existing role and the empty retirement of a/old
      // cost 276 bytes across document.groups, groups and groupsRetired.
      // Remove two team bytes (-412), add 34 position-name bytes (+136).
      const base = documentAtBudget();
      delete base.teams["t21".padEnd(43, "x")];
      const teams = {
        ...base.teams,
        ["t21".padEnd(41, "x")]: { ["p".repeat(35)]: { role: "r" } },
        ["t1".padEnd(43, "x")]: { p: { role: "r" }, pool: { role: "r", up_to: 100 } },
      };
      const request = { topology: "build", document: { ...base, teams } };
      const plan = await world.post("plan_topology", request, caller);
      const command = { ...request, commandId: "next", baseVersion: 1 };
      const applied = await world.post("apply_topology", command, caller);
      if (extra === 0) {
        expect(resultOf(plan)).toMatchObject({ baseVersion: 1 });
        expect(resultOf(applied)).toMatchObject({ version: 2 });
      } else {
        const error = { code: "topology_too_large", bytes: 1_900_001, budget: 1_900_000 };
        for (const answer of [plan, applied]) {
          expect(answer.status).toBe(422);
          expect(answer.body).toEqual({ error });
        }
        const replay = await world.post("apply_topology", { ...command, document: before }, caller);
        expect(replay.body).toEqual({ error });
        const rows = await world.core((_core, host) =>
          host.storage.transaction((tx) =>
            tx.query("SELECT count(*) AS n FROM events WHERE type = 'TopologyApplied'", []),
          ),
        );
        expect(rows).toEqual([{ n: 1 }]);
      }
    });
  }
});
