import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { asFile, roles, type TeamTrees, trees } from "../../test-support/topology/arbitrary-topology.ts";
import {
  at,
  command,
  firstOwnerBound,
  idsFrom,
  made,
  noNewIds,
  type TopologyWorld,
  topologyWorld,
} from "../../test-support/topology/topology-world.ts";
import { enrolmentCodeId } from "../enrolment-code-id/enrolment-code-id.ts";
import type { CommandId, StoredEvent } from "../event/event.ts";
import { type GrantSet, grantSet } from "../grant-set/grant-set.ts";
import type { CallContext } from "../handler/call-context.ts";
import { ID_MAX_LENGTH } from "../id/id.ts";
import type { PersonStanding, RecordedPerson } from "../identity/identity.ts";
import { Position, type PositionEvent } from "../position/position.ts";
import { positionId } from "../position-id/position-id.ts";
import { err } from "../result/result.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import { duration, instant } from "../time/time.ts";
import { type NormalisedTopology, normaliseTopology } from "../topology-document/topology-document.ts";
import { parsePositionKey, parseTeamPath, roleName, topologyName } from "../topology-document/topology-names.ts";
import { type PlanHash, planHash, storedPlanHash } from "./plan-hash.ts";
import {
  type Applier,
  type ApplyTopology,
  reapplyRefusal,
  Topology,
  type TopologyApplied,
  type TopologyAppliedPayload,
  type TopologyEvent,
  topologyDiff,
} from "./topology.ts";

// Given events, when ApplyTopology, then events or an error.

let world: TopologyWorld;
beforeEach(() => {
  world = topologyWorld();
});
afterEach(() => world.dispose());

const BUILD = made(topologyName("build"));
const ADA = { kind: "person", id: "ada" } as const satisfies RecordedPerson;

const DOCUMENT = {
  topology: "build",
  teams: {
    payments: {
      workers: { role: "worker", count: 2 },
      lead: { role: "lead" },
      teams: { api: { reviewer: { role: "worker" } } },
    },
  },
};

// The document's keys, sorted, and the ids `at` gives them in that order.
const KEYS = ["payments/api/reviewer", "payments/lead", "payments/workers-1", "payments/workers-2"];
const IDS = KEYS.map((key, index) => ({ key, id: `position-${index + 1}` }));

function apply(
  overrides: Partial<Omit<ApplyTopology, "removing" | "addingBack">> = {},
): Omit<ApplyTopology, "removing" | "addingBack"> {
  return {
    commandId: command("apply"),
    topology: BUILD,
    baseVersion: 0,
    document: DOCUMENT,
    appliedBy: ADA,
    ...overrides,
  };
}

/** A document as the topology records it. */
function normalised(value: unknown): NormalisedTopology {
  return made(normaliseTopology(value));
}

/** A TopologyApplied as an earlier apply would have recorded it, with its parts open to change. */
function applied(
  payload: Partial<TopologyAppliedPayload> = {},
  commandId: CommandId = command("earlier"),
): TopologyApplied {
  const document = normalised(DOCUMENT);
  const positions =
    payload.positions ??
    document.positions.map(({ key }, index) => ({ key, id: made(positionId(`earlier-${index + 1}`)) }));
  const later = payload.version !== undefined && payload.version > 1;
  return {
    type: "TopologyApplied",
    v: 6,
    stream: { kind: "topology", id: "build" },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(500)),
    commandId,
    payload: {
      version: 1,
      document,
      grants: grantSet(document),
      positions,
      // Every key added, as a first apply records, or every key kept, as a
      // later one of the same document does, from the positions given, so a
      // test that changes the positions reaches the fold's own checks.
      added: later ? [] : positions.map(({ key }) => key),
      kept: later ? positions.map(({ key }) => key) : [],
      retired: [],
      terminated: [],
      appliedBy: ADA,
      ...payload,
    },
  };
}

describe("applying a topology for the first time", () => {
  it("records version 1, the normalised document, its grant set, one new id per position key in key order, and every key added", async () => {
    const result = await world.when(apply(), at(5_000));

    const document = normalised(DOCUMENT);
    const payload = {
      version: 1,
      document,
      grants: grantSet(document),
      positions: IDS,
      added: KEYS,
      kept: [],
      retired: [],
      terminated: [],
      appliedBy: ADA,
    };
    expect(result.ok && result.value[0]).toEqual({
      type: "TopologyApplied",
      v: 7,
      stream: { kind: "topology", id: "build" },
      streamVersion: 1,
      sequence: 1,
      assertedBy: { kind: "control_plane" },
      occurredAt: 5_000,
      recordedAt: 5_000,
      commandId: "apply",
      payload: { ...payload, groups: [], groupsRetired: [] },
    });
    expect(document.positions.map((position) => position.key)).toEqual(KEYS);
    expect((await world.load(BUILD)).model.state).toEqual({
      status: "applied",
      groups: [],
      groupsRetired: [],
      ...payload,
      earlier: [],
    });
  });

  it("is followed in the same command by the creation of each position, one stream each, then its first owner", async () => {
    const result = await world.when(apply(), at(5_000));

    expect(result.ok && result.value.map((event) => [event.type, event.stream.kind, event.stream.id])).toEqual([
      ["TopologyApplied", "topology", "build"],
      ...IDS.map(({ id }) => ["PositionCreated", "position", id]),
      ["RoleBound", "role-bindings", "build"],
    ]);
  });

  it("loads at stream version 1", async () => {
    await world.when(apply(), at(5_000));

    expect((await world.load(BUILD)).version).toBe(1);
  });

  it("records only the applier's kind and id, whatever else the caller's object carries", async () => {
    const applier = { kind: "person", id: "ada", signedInWith: "owner token" } as const;

    await world.when(apply({ appliedBy: applier }), at(5_000));

    const { state } = (await world.load(BUILD)).model;
    expect(state.status === "applied" && state.appliedBy).toEqual({ kind: "person", id: "ada" });
  });

  it("refuses an invalid document with every fault, appending nothing and making no ids", async () => {
    const document = { topology: "build", teams: { payments: { lead: { role: "boss" } } }, extra: true };

    const result = await world.when(apply({ document }), noNewIds(5_000));

    const refused = normaliseTopology(document);
    expect(refused.ok).toBe(false);
    expect(result).toEqual(refused);
    expect(result).toEqual(
      err({
        code: "topology_invalid",
        issues: [
          { code: "key_unknown", path: ["extra"] },
          { code: "role_unknown", path: ["teams", "payments", "lead", "role"] },
        ],
      }),
    );
    expect(await world.log()).toEqual([]);
  });

  it("refuses a document that names another topology, appending nothing", async () => {
    const result = await world.when(apply({ topology: made(topologyName("prod")) }), noNewIds(5_000));

    expect(result).toEqual(err({ code: "topology_name_mismatch" }));
    expect(await world.log()).toEqual([]);
  });

  it("applies and loads a position name of the longest length with a count, whose keys run past it", async () => {
    const name = "w".repeat(ID_MAX_LENGTH);
    const document = { topology: "build", teams: { payments: { [name]: { role: "worker", count: 10 } } } };

    const result = await world.when(apply({ document }), at(5_000));

    expect(result.ok).toBe(true);
    const { state } = (await world.load(BUILD)).model;
    expect(state.status === "applied" && state.positions.map((entry) => entry.key).at(-1)).toBe(`payments/${name}-9`);
  });

  it("throws, appending nothing, when it would record an event its own schema refuses, such as an empty applier id", async () => {
    await expect(world.when(apply({ appliedBy: { kind: "person", id: "" } }), at(5_000))).rejects.toThrow(
      /ApplyTopology decided an event its own schema refuses/,
    );
    expect(await world.log()).toEqual([]);
  });

  it("throws, appending nothing, when the call context gives an id that does not parse", async () => {
    const context = { now: made(instant(5_000)), newId: () => "not an id" };

    await expect(world.when(apply(), context)).rejects.toThrow(/new id that does not parse: id_malformed/);
    expect(await world.log()).toEqual([]);
  });
});

describe("the base version", () => {
  it("is a conflict when it is not 0 for a topology never applied", async () => {
    const result = await world.when(apply({ baseVersion: 1 }), noNewIds(5_000));

    expect(result).toEqual(err({ code: "topology_version_conflict", current: 0 }));
    expect(await world.log()).toEqual([]);
  });

  it("is checked before the document, so a stale base is a conflict whatever the document", async () => {
    const result = await world.when(apply({ baseVersion: 1, document: {} }), noNewIds(5_000));

    expect(result).toEqual(err({ code: "topology_version_conflict", current: 0 }));
  });

  it("is a conflict when it is behind or ahead of the applied version", async () => {
    await world.given(applied(), firstOwnerBound("ada"));

    const behind = await world.when(apply({ commandId: command("behind"), baseVersion: 0 }), noNewIds(5_000));
    const ahead = await world.when(apply({ commandId: command("ahead"), baseVersion: 2 }), noNewIds(5_000));

    expect(behind).toEqual(err({ code: "topology_version_conflict", current: 1 }));
    expect(ahead).toEqual(err({ code: "topology_version_conflict", current: 1 }));
    expect(await world.log()).toHaveLength(2);
  });

  it("goes through when it names the applied version", async () => {
    await world.when(apply(), at(5_000));

    const result = await world.when(apply({ commandId: command("again"), baseVersion: 1 }), idsFrom("later", 6_000));

    expect(result.ok && result.value[0]?.type).toBe("TopologyApplied");
    expect((await world.load(BUILD)).model.version).toBe(2);
  });

  it("is a conflict, one behind or one ahead, once a re-apply has moved the version", async () => {
    await world.when(apply(), at(5_000));
    await world.when(apply({ commandId: command("again"), baseVersion: 1 }), idsFrom("later", 6_000));
    const before = await world.log();

    // The second apply on the base the first re-apply took is stale.
    const behind = await world.when(apply({ commandId: command("behind"), baseVersion: 1 }), noNewIds(7_000));
    const ahead = await world.when(apply({ commandId: command("ahead"), baseVersion: 3 }), noNewIds(7_000));

    expect(behind).toEqual(err({ code: "topology_version_conflict", current: 2 }));
    expect(ahead).toEqual(err({ code: "topology_version_conflict", current: 2 }));
    expect(await world.log()).toEqual(before);
  });
});

describe("who may apply a topology", () => {
  it("is anyone the host identified for a first apply, which makes them the first owner", async () => {
    const result = await world.when(apply({ appliedBy: { kind: "person", id: "bo" } }), at(5_000));

    expect(result.ok).toBe(true);
    expect((await world.loadRoleBindings(BUILD)).model.holds("bo", "owner")).toBe(true);
  });

  it("is an owner once the topology exists: anyone else is topology_not_owner, appending nothing", async () => {
    await world.given(applied(), firstOwnerBound("ada"));

    const result = await world.when(
      apply({ appliedBy: { kind: "person", id: "bo" }, baseVersion: 1 }),
      noNewIds(5_000),
    );

    expect(result).toEqual(err({ code: "topology_not_owner" }));
    expect(await world.log()).toHaveLength(2);
  });

  it("is judged before the base version, so a person who is not an owner learns nothing of the topology's version", async () => {
    await world.given(applied(), firstOwnerBound("ada"));

    for (const baseVersion of [0, 1, 2]) {
      const result = await world.when(
        apply({ commandId: command(`apply-${baseVersion}`), appliedBy: { kind: "person", id: "bo" }, baseVersion }),
        noNewIds(5_000),
      );

      expect(result).toEqual(err({ code: "topology_not_owner" }));
    }
  });

  it("is judged before the document is read, so a document with faults is refused as not_owner too", async () => {
    await world.given(applied(), firstOwnerBound("ada"));

    const result = await world.when(
      apply({ appliedBy: { kind: "person", id: "bo" }, baseVersion: 1, document: {} }),
      noNewIds(5_000),
    );

    expect(result).toEqual(err({ code: "topology_not_owner" }));
  });

  it("is any owner, not only the first: a person an owner bound may apply", async () => {
    await world.when(apply(), at(3_000));
    await world.bind(
      { commandId: command("bind"), topology: BUILD, person: "bo", role: "owner", boundBy: ADA },
      noNewIds(4_000),
    );

    const result = await world.when(
      apply({ appliedBy: { kind: "person", id: "bo" }, baseVersion: 1 }),
      noNewIds(5_000),
    );

    // Past the owner check, to the re-apply an owner may make.
    expect(result.ok).toBe(true);
  });

  it("is no one for a topology with no bindings, such as one applied before role bindings existed", async () => {
    await world.given(applied());

    const result = await world.when(apply({ baseVersion: 1 }), noNewIds(5_000));

    expect(result).toEqual(err({ code: "topology_not_owner" }));
  });

  it("is judged on the topology's own bindings, not another topology's", async () => {
    await world.given(applied(), firstOwnerBound("ada", "prod"));

    const result = await world.when(apply({ baseVersion: 1 }), noNewIds(5_000));

    expect(result).toEqual(err({ code: "topology_not_owner" }));
  });
});

// The host's word on who may start a topology (#420, 26 Dec 2026).
describe("who may start a topology", () => {
  const BO = (standing: PersonStanding): Applier => ({ kind: "person", id: "bo", standing });
  const MAY_NOT = { startsTopology: "no", makesWorkspaces: "no", raisesLimits: "yes" } as const;
  const MAKER_WHO_MAY_NOT = { startsTopology: "no", makesWorkspaces: "yes", raisesLimits: "yes" } as const;
  const UNKNOWN = { startsTopology: "unknown", makesWorkspaces: "no", raisesLimits: "yes" } as const;

  it("is a person the host says may start it, who becomes its first owner", async () => {
    const result = await world.when(
      apply({ appliedBy: BO({ startsTopology: "yes", makesWorkspaces: "no", raisesLimits: "yes" }) }),
      at(5_000),
    );

    expect(result.ok).toBe(true);
    expect((await world.loadRoleBindings(BUILD)).model.holds("bo", "owner")).toBe(true);
  });

  it("is never a person the host says may not: topology_not_owner, appending nothing", async () => {
    const result = await world.when(apply({ appliedBy: BO(MAY_NOT) }), noNewIds(5_000));

    expect(result).toEqual(err({ code: "topology_not_owner" }));
    expect(await world.log()).toEqual([]);
  });

  it("answers a person who may not start it as one who is not an owner of a topology that exists", async () => {
    const first = await world.when(apply({ commandId: command("first"), appliedBy: BO(MAY_NOT) }), noNewIds(5_000));
    await world.given(applied(), firstOwnerBound("ada"));

    const after = await world.when(
      apply({ commandId: command("after"), appliedBy: BO(MAY_NOT), baseVersion: 1 }),
      noNewIds(6_000),
    );

    expect(after).toEqual(first);
  });

  it("is judged before the base and the document, so a refused start says nothing of either", async () => {
    for (const [index, overrides] of [{ baseVersion: 3 }, { document: {} }].entries()) {
      const result = await world.when(
        apply({ commandId: command(`refused-${index}`), appliedBy: BO(MAY_NOT), ...overrides }),
        noNewIds(5_000),
      );

      expect(result).toEqual(err({ code: "topology_not_owner" }));
    }
  });

  it("tells a person who may make workspaces that the name is taken, whether the topology exists or not", async () => {
    const before = await world.when(
      apply({ commandId: command("before"), appliedBy: BO(MAKER_WHO_MAY_NOT) }),
      noNewIds(5_000),
    );
    await world.given(applied(), firstOwnerBound("ada"));
    const after = await world.when(
      apply({
        commandId: command("after"),
        appliedBy: BO({ startsTopology: "yes", makesWorkspaces: "yes", raisesLimits: "yes" }),
        baseVersion: 1,
      }),
      noNewIds(6_000),
    );

    expect([before, after]).toEqual([err({ code: "topology_name_taken" }), err({ code: "topology_name_taken" })]);
  });

  it("lets an owner who may make workspaces apply again, the name being theirs", async () => {
    await world.when(apply(), at(3_000));

    const result = await world.when(
      apply({
        commandId: command("again"),
        appliedBy: { ...ADA, standing: { startsTopology: "no", makesWorkspaces: "yes", raisesLimits: "yes" } },
        baseVersion: 1,
      }),
      noNewIds(5_000),
    );

    expect(result.ok).toBe(true);
  });

  it("waits while the host cannot tell, storing nothing, so the same command goes through once it can", async () => {
    const waiting = await world.when(apply({ appliedBy: BO(UNKNOWN) }), noNewIds(5_000));
    expect(waiting).toEqual(err({ code: "topology_start_unknown" }));
    expect(await world.log()).toEqual([]);

    const result = await world.when(
      apply({ appliedBy: BO({ startsTopology: "yes", makesWorkspaces: "no", raisesLimits: "yes" }) }),
      at(6_000),
    );

    expect(result.ok).toBe(true);
  });

  it("lets an owner apply while the host cannot tell, and keeps anyone else waiting whether the topology exists or not", async () => {
    await world.when(apply(), at(3_000));
    const logBefore = await world.log();

    const other = await world.when(
      apply({ commandId: command("other"), appliedBy: BO(UNKNOWN), baseVersion: 1 }),
      noNewIds(5_000),
    );
    const otherNeverApplied = await world.when(
      apply({
        commandId: command("other-new"),
        topology: made(topologyName("elsewhere")),
        document: { ...DOCUMENT, topology: "elsewhere" },
        appliedBy: BO(UNKNOWN),
      }),
      noNewIds(5_500),
    );
    expect(await world.log()).toEqual(logBefore);
    const owner = await world.when(
      apply({ commandId: command("owner"), appliedBy: { ...ADA, standing: UNKNOWN }, baseVersion: 1 }),
      noNewIds(6_000),
    );

    expect(other).toEqual(err({ code: "topology_start_unknown" }));
    expect(otherNeverApplied).toEqual(other);
    expect(owner.ok).toBe(true);
  });

  it("gives one answer for each standing that refuses, sent and sent again, whether the topology exists or not", async () => {
    // Each standing is asked about a topology never applied and one applied,
    // under a command id sent twice: four answers that must be one, or the
    // answers would tell the caller whether the topology exists.
    const elsewhere = { topology: made(topologyName("elsewhere")), document: { ...DOCUMENT, topology: "elsewhere" } };
    await world.given(applied(), firstOwnerBound("ada"));
    const standings = [MAY_NOT, MAKER_WHO_MAY_NOT, UNKNOWN] as const;

    for (const [index, standing] of standings.entries()) {
      const answers = [];
      for (const [world_, overrides] of [
        ["new", elsewhere],
        ["applied", { baseVersion: 1 }],
      ] as const) {
        const sent = apply({ commandId: command(`${world_}-${index}`), appliedBy: BO(standing), ...overrides });
        answers.push(await world.when(sent, noNewIds(5_000)), await world.when(sent, noNewIds(6_000)));
      }

      expect(answers.every((answer) => !answer.ok)).toBe(true);
      expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
    }
  });

  it("records only the applier's kind and id, never the standing the host gave", async () => {
    const result = await world.when(
      apply({
        appliedBy: { ...ADA, standing: { startsTopology: "yes", makesWorkspaces: "yes", raisesLimits: "yes" } },
      }),
      at(5_000),
    );

    const [event] = result.ok ? result.value : [];
    expect(event?.payload).toMatchObject({ appliedBy: { kind: "person", id: "ada" } });
    expect(JSON.stringify(await world.log())).not.toContain("makesWorkspaces");
  });
});

describe("a retried apply, judged as a new command would be on who may apply", () => {
  it("returns a refused start again while the topology is not applied, even once the person may start it", async () => {
    const first = await world.when(
      apply({ appliedBy: { ...ADA, standing: { startsTopology: "no", makesWorkspaces: "no", raisesLimits: "yes" } } }),
      noNewIds(5_000),
    );

    const again = await world.when(apply(), noNewIds(6_000));

    expect(first).toEqual(err({ code: "topology_not_owner" }));
    expect(again).toEqual(first);
  });

  it("waits, and does not return the stored answer, while the host cannot tell whether a first apply may start", async () => {
    const first = await world.when(apply({ baseVersion: 1 }), noNewIds(5_000));

    const again = await world.when(
      apply({
        baseVersion: 1,
        appliedBy: { ...ADA, standing: { startsTopology: "unknown", makesWorkspaces: "no", raisesLimits: "yes" } },
      }),
      noNewIds(6_000),
    );

    expect(first).toEqual(err({ code: "topology_version_conflict", current: 0 }));
    expect(again).toEqual(err({ code: "topology_start_unknown" }));
  });

  it("tells a person who may make workspaces and may not start it that the name is taken, not what was stored", async () => {
    await world.when(apply({ baseVersion: 1 }), noNewIds(5_000));

    const again = await world.when(
      apply({
        baseVersion: 1,
        appliedBy: { ...ADA, standing: { startsTopology: "no", makesWorkspaces: "yes", raisesLimits: "yes" } },
      }),
      noNewIds(6_000),
    );

    expect(again).toEqual(err({ code: "topology_name_taken" }));
  });

  it("returns the first apply to its applier, who owns it now, whatever the host says of their start", async () => {
    const first = await world.when(apply(), at(5_000));

    const again = await world.when(
      apply({
        appliedBy: { ...ADA, standing: { startsTopology: "unknown", makesWorkspaces: "no", raisesLimits: "yes" } },
      }),
      noNewIds(6_000),
    );

    expect(again).toEqual(first);
  });
});

describe("a retried apply", () => {
  it("returns the first outcome and makes no new ids", async () => {
    const first = await world.when(apply(), at(5_000));

    const again = await world.when(apply(), noNewIds(6_000));

    expect(again).toEqual(first);
    // The apply, its positions and its first owner, once each.
    expect(await world.log()).toHaveLength(1 + KEYS.length + 1);
  });

  it("returns the first error, even when the command would now succeed", async () => {
    const first = await world.when(apply({ baseVersion: 1 }), noNewIds(5_000));

    const again = await world.when(apply({ baseVersion: 0 }), noNewIds(6_000));

    expect(first).toEqual(err({ code: "topology_version_conflict", current: 0 }));
    expect(again).toEqual(first);
    expect(await world.log()).toEqual([]);
  });

  it("returns a stored topology_invalid with every issue", async () => {
    const document = { topology: "build", teams: { payments: { lead: { role: "boss", count: 0 } } } };
    const first = await world.when(apply({ document }), noNewIds(5_000));

    const again = await world.when(apply({ document }), noNewIds(6_000));

    expect(first.ok).toBe(false);
    expect(again).toEqual(first);
  });
});

// The document above with a third worker and an assistant added, in teams
// and roles it already holds: an apply that only adds positions.
const GROWN = {
  topology: "build",
  teams: {
    payments: {
      workers: { role: "worker", count: 3 },
      assistant: { role: "worker" },
      lead: { role: "lead" },
      teams: { api: { reviewer: { role: "worker" } } },
    },
  },
};

/** DOCUMENT applied by Ada, then a re-apply of `document` on base 1 under the command `again`, its new ids from `added`. */
async function reapply(document: unknown, context: CallContext = idsFrom("added", 6_000)) {
  await world.when(apply(), at(5_000));
  return world.when(apply({ commandId: command("again"), baseVersion: 1, document }), context);
}

describe("re-applying a topology that only adds positions", () => {
  it("records the next version, keeping each kept key's id and giving each added key a new one, in key order", async () => {
    const result = await reapply(GROWN);

    const payload = {
      version: 2,
      document: normalised(GROWN),
      grants: grantSet(normalised(GROWN)),
      positions: [
        { key: "payments/api/reviewer", id: "position-1" },
        { key: "payments/assistant", id: "added-1" },
        { key: "payments/lead", id: "position-2" },
        { key: "payments/workers-1", id: "position-3" },
        { key: "payments/workers-2", id: "position-4" },
        { key: "payments/workers-3", id: "added-2" },
      ],
      added: ["payments/assistant", "payments/workers-3"],
      kept: ["payments/api/reviewer", "payments/lead", "payments/workers-1", "payments/workers-2"],
      retired: [],
      terminated: [],
      appliedBy: ADA,
    };
    expect(result.ok && result.value[0]?.payload).toEqual({ ...payload, groups: [], groupsRetired: [] });
    const { state } = (await world.load(BUILD)).model;
    if (state.status !== "applied") throw new Error("Expected the topology to be applied");
    expect(state.version).toBe(2);
    expect(state.earlier.map((version) => version.version)).toEqual([1]);
  });

  it("creates only the added positions, then carries each kept one to the new version, in key order, in the same command", async () => {
    const result = await reapply(GROWN);

    expect(result.ok && result.value.map((event) => [event.type, event.stream.id, event.commandId])).toEqual([
      ["TopologyApplied", "build", "again"],
      ["PositionCreated", "added-1", "again"],
      ["PositionCreated", "added-2", "again"],
      ["PositionVersionApplied", "position-1", "again"],
      ["PositionVersionApplied", "position-2", "again"],
      ["PositionVersionApplied", "position-3", "again"],
      ["PositionVersionApplied", "position-4", "again"],
    ]);
    for (const id of ["position-1", "position-2", "position-3", "position-4", "added-1", "added-2"]) {
      const { state } = (await world.loadPosition(made(positionId(id)))).model;
      expect(state.status !== "absent" && state.topologyVersion).toBe(2);
    }
  });

  it("takes the same document again, adding none and keeping every key", async () => {
    const result = await reapply(DOCUMENT, noNewIds(6_000));

    expect(result.ok && result.value[0]?.payload).toMatchObject({ version: 2, positions: IDS, added: [], kept: KEYS });
    expect(result.ok && result.value.slice(1).map((event) => event.type)).toEqual(
      KEYS.map(() => "PositionVersionApplied"),
    );
  });

  it("returns its first answer to a retry, and makes no new ids", async () => {
    const first = await reapply(GROWN);
    const log = await world.log();

    const again = await world.when(
      apply({ commandId: command("again"), baseVersion: 1, document: GROWN }),
      noNewIds(7_000),
    );

    expect(again).toEqual(first);
    expect(await world.log()).toEqual(log);
  });

  it("leaves the role bindings as they were, binding no one", async () => {
    await world.when(apply(), at(5_000));
    const before = (await world.loadRoleBindings(BUILD)).model.state;

    await world.when(apply({ commandId: command("again"), baseVersion: 1, document: GROWN }), idsFrom("added", 6_000));

    expect((await world.loadRoleBindings(BUILD)).model.state).toEqual(before);
  });

  it("refuses a document with faults on the current base as topology_invalid, before judging what it changes", async () => {
    await world.when(apply(), at(5_000));

    const result = await world.when(
      apply({ commandId: command("again"), baseVersion: 1, document: {} }),
      noNewIds(6_000),
    );

    expect(result.ok === false && result.error.code).toBe("topology_invalid");
  });

  it("leaves every position of the topology at the topology's version, after any apply that only adds positions", async () => {
    await fc.assert(
      fc.asyncProperty(
        trees,
        roles,
        fc.array(fc.integer({ min: 0, max: 2 }), { maxLength: 40 }),
        async (teams, declared, growth) => {
          const own = topologyWorld();
          try {
            // The roles the generator names that are not built in are declared.
            const first = { topology: "build", teams: asFile(teams), roles: declared };
            const grown = { topology: "build", teams: asFile(grow(teams, [...growth])), roles: declared };
            const applied = await own.when(apply({ document: first }), idsFrom("first", 5_000));
            if (!applied.ok) throw new Error(`The first apply was refused: ${applied.error.code}`);
            const result = await own.when(
              apply({ commandId: command("again"), baseVersion: 1, document: grown }),
              idsFrom("added", 6_000),
            );
            if (!result.ok) throw new Error(`The re-apply was refused: ${JSON.stringify(result.error)}`);
            const { state } = (await own.load(BUILD)).model;
            if (state.status !== "applied") throw new Error("Expected the topology to be applied");
            // The last event of each position's stream says the version it is at.
            const last = new Map<string, unknown>();
            for (const event of await own.log()) {
              if (event.stream.kind === "position") last.set(event.stream.id, event.payload);
            }
            expect([...last.keys()].sort()).toEqual(state.positions.map((entry) => entry.id).sort());
            for (const payload of last.values()) expect(payload).toMatchObject({ topologyVersion: 2 });
          } finally {
            own.dispose();
          }
        },
      ),
      { numRuns: 40 },
    );
  }, 120_000);
});

/**
 * The tree with positions added in the teams and roles it holds: each entry
 * given a count gets `growth`'s next number more, and each entry, when that
 * number is 2, a copy under a name no generated entry has. Neither removes a
 * key or holds a role in a team where it was not held.
 */
function grow(teams: TeamTrees, growth: number[]): TeamTrees {
  return Object.fromEntries(
    Object.entries(teams).map(([name, tree]) => {
      const positions: Record<string, { role: string; count?: number }> = {};
      for (const [entry, position] of Object.entries(tree.positions)) {
        const more = growth.shift() ?? 0;
        positions[entry] = position.count === undefined ? position : { ...position, count: position.count + more };
        if (more === 2) positions[`q${entry}`] = { role: position.role };
      }
      return [name, tree.teams === undefined ? { positions } : { positions, teams: grow(tree.teams, growth) }];
    }),
  );
}

describe("what a re-apply refuses for a kept key", () => {
  const cases: readonly { readonly name: string; readonly document: unknown; readonly detail: unknown }[] = [
    {
      name: "a kept key whose role changed",
      document: {
        topology: "build",
        teams: {
          payments: {
            workers: { role: "worker", count: 2 },
            lead: { role: "worker" },
            teams: { api: { reviewer: { role: "worker" } } },
          },
        },
      },
      detail: { change: "position_role_changed", key: "payments/lead" },
    },
  ];

  for (const { name, document, detail } of cases) {
    it(`is topology_reapply_not_supported for ${name}, appending nothing and making no ids`, async () => {
      await world.when(apply(), at(5_000));
      const before = await world.log();

      const result = await world.when(
        apply({ commandId: command("again"), baseVersion: 1, document }),
        noNewIds(6_000),
      );

      expect(result).toEqual(err({ code: "topology_reapply_not_supported", detail }));
      expect(await world.log()).toEqual(before);
    });
  }
});

describe("what a re-apply takes besides keys added (#207)", () => {
  const cases: readonly {
    readonly name: string;
    readonly before?: unknown;
    readonly document: unknown;
    readonly changes: readonly string[];
  }[] = [
    {
      name: "a team added",
      document: {
        topology: "build",
        teams: {
          payments: {
            workers: { role: "worker", count: 2 },
            lead: { role: "lead" },
            teams: { api: { reviewer: { role: "worker" } }, web: { builder: { role: "worker" } } },
          },
        },
      },
      // The builder holds the worker role in a team where no one did.
      changes: ["teams", "memberships"],
    },
    {
      name: "a role's grants changed",
      document: { ...DOCUMENT, roles: { worker: { grants: [] } } },
      changes: ["roles"],
    },
    {
      name: "a role held in a team where it was not",
      document: {
        topology: "build",
        teams: {
          payments: {
            workers: { role: "worker", count: 2 },
            lead: { role: "lead" },
            teams: { api: { reviewer: { role: "worker" }, lead: { role: "lead" } } },
          },
        },
      },
      changes: ["memberships"],
    },
    {
      // The roles list changes too, since it holds every role declared: the
      // membership is listed before it.
      name: "a role declared and held by a position added",
      document: {
        ...DOCUMENT,
        roles: { auditor: { grants: [] } },
        teams: { payments: { ...DOCUMENT.teams.payments, auditor: { role: "auditor" } } },
      },
      changes: ["memberships", "roles"],
    },
    {
      // The lead's grants name no worker, so the roles list of a topology of
      // leads alone has no worker in it: both lists differ.
      name: "a built-in role newly held",
      before: { topology: "build", teams: { payments: { lead: { role: "lead" } } } },
      document: {
        topology: "build",
        teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } },
      },
      changes: ["memberships", "roles"],
    },
  ];

  for (const { name, before: first = DOCUMENT, document, changes } of cases) {
    it(`takes ${name}, recording the new document and its grant set and keeping every key under its id`, async () => {
      await world.when(apply({ document: first }), at(5_000));
      const before = normalised(first);
      const after = normalised(document);
      expect(
        topologyDiff(before, after)
          .filter(({ change }) => change !== "position_added")
          .map(({ change }) => change),
      ).toEqual(changes);

      const result = await world.when(
        apply({ commandId: command("again"), baseVersion: 1, document }),
        idsFrom("again", 6_000),
      );

      // The first apply gave position-1 on in key order; the second gives
      // again-1 on, in key order, to the keys it adds alone.
      const held = new Map(before.positions.map(({ key }, index) => [key, `position-${index + 1}`]));
      const added = after.positions.filter(({ key }) => !held.has(key)).map(({ key }) => key);
      expect(result.ok && result.value[0]?.payload).toEqual({
        groups: [],
        groupsRetired: [],
        version: 2,
        document: after,
        grants: grantSet(after),
        positions: after.positions.map(({ key }) => ({
          key,
          id: held.get(key) ?? `again-${added.indexOf(key) + 1}`,
        })),
        added,
        kept: before.positions.map(({ key }) => key),
        retired: [],
        terminated: [],
        appliedBy: ADA,
      });
    });
  }
});

describe("what a re-apply refuses, among other changes", () => {
  it.each([
    ["the teams", { change: "teams" }],
    ["the memberships", { change: "memberships" }],
    ["the roles", { change: "roles" }],
  ])(
    "replays a refusal stored before #207 that named %s, though the apply would now go through",
    async (_name, detail) => {
      await world.when(apply(), at(5_000));
      const document = { ...DOCUMENT, roles: { worker: { grants: [] } } };
      const error = { code: "topology_reapply_not_supported", detail };
      await world.recordRefusal({ commandId: "refused-before", commandName: "ApplyTopology", error });
      const before = await world.log();

      const result = await world.when(
        apply({ commandId: command("refused-before"), baseVersion: 1, document }),
        noNewIds(6_000),
      );

      expect(result).toEqual(err(error));
      expect(await world.log()).toEqual(before);
    },
  );

  it("names a kept key's role changed before a change to the teams", async () => {
    await world.when(apply(), at(5_000));
    // A worker's role changes and a team is added.
    const document = {
      topology: "build",
      teams: {
        payments: {
          workers: { role: "worker", count: 2 },
          lead: { role: "worker" },
          teams: { api: { reviewer: { role: "worker" } }, web: { builder: { role: "worker" } } },
        },
      },
    };

    const result = await world.when(
      apply({ commandId: command("again"), baseVersion: 1, document }),
      idsFrom("again", 6_000),
    );

    expect(result).toEqual(
      err({
        code: "topology_reapply_not_supported",
        detail: { change: "position_role_changed", key: "payments/lead" },
      }),
    );
  });

  it.each([
    { change: "position_removed", key: "payments/api/reviewer", heldBy: "session" },
    { change: "position_removed", key: "payments/api/reviewer", heldBy: "mail" },
    { change: "position_role_changed", key: "payments/lead" },
  ])("replays a refusal of each shape stored before keys added back were judged (#257): %o", async (detail) => {
    await world.when(apply(), at(5_000));
    const document = {
      topology: "build",
      teams: { payments: { workers: { role: "worker", count: 2 }, lead: { role: "lead" } } },
    };
    const error = { code: "topology_reapply_not_supported", detail };
    await world.recordRefusal({ commandId: "refused-before", commandName: "ApplyTopology", error });
    const before = await world.log();

    const result = await world.when(
      apply({ commandId: command("refused-before"), baseVersion: 1, document }),
      noNewIds(6_000),
    );

    expect(result).toEqual(err(error));
    expect(await world.log()).toEqual(before);
  });

  it("replays a refusal stored before #247 that named a key removed with nothing of what held it, though the apply would now retire it", async () => {
    await world.when(apply(), at(5_000));
    const document = {
      topology: "build",
      teams: { payments: { workers: { role: "worker", count: 2 }, lead: { role: "lead" } } },
    };
    const error = {
      code: "topology_reapply_not_supported",
      detail: { change: "position_removed", key: "payments/api/reviewer" },
    };
    await world.recordRefusal({ commandId: "refused-before", commandName: "ApplyTopology", error });
    const before = await world.log();

    const result = await world.when(
      apply({ commandId: command("refused-before"), baseVersion: 1, document }),
      noNewIds(6_000),
    );

    expect(result).toEqual(err(error));
    expect(await world.log()).toEqual(before);
  });
});

/** DOCUMENT with one worker and no reviewer: two keys removed, payments/api/reviewer and payments/workers-2. */
const SHRUNK = {
  topology: "build",
  teams: { payments: { workers: { role: "worker", count: 1 }, lead: { role: "lead" } } },
};

describe("a re-apply that removes keys no session was bound to and that hold no mail (#247)", () => {
  it("retires each, in the version before's order, under its id, adding none and keeping the rest", async () => {
    await world.when(apply(), at(5_000));

    const result = await world.when(
      apply({ commandId: command("again"), baseVersion: 1, document: SHRUNK }),
      noNewIds(6_000),
    );

    const document = normalised(SHRUNK);
    expect(result.ok && result.value[0]?.payload).toEqual({
      groups: [],
      groupsRetired: [],
      version: 2,
      document,
      grants: grantSet(document),
      positions: [
        { key: "payments/lead", id: "position-2" },
        { key: "payments/workers-1", id: "position-3" },
      ],
      added: [],
      kept: ["payments/lead", "payments/workers-1"],
      retired: [
        { key: "payments/api/reviewer", id: "position-1" },
        { key: "payments/workers-2", id: "position-4" },
      ],
      terminated: [],
      appliedBy: ADA,
    });
  });

  it("writes a PositionRetired for each in the same command, after the versions applied, and moves no retired position's version", async () => {
    await world.when(apply(), at(5_000));

    const result = await world.when(
      apply({ commandId: command("again"), baseVersion: 1, document: SHRUNK }),
      noNewIds(6_000),
    );

    expect(
      result.ok && result.value.map((event) => [event.type, event.stream.id, event.commandId, event.payload]),
    ).toEqual([
      ["TopologyApplied", "build", "again", expect.anything()],
      ["PositionVersionApplied", "position-2", "again", { topologyVersion: 2 }],
      ["PositionVersionApplied", "position-3", "again", { topologyVersion: 2 }],
      ["PositionRetired", "position-1", "again", { topologyVersion: 2, ended: { by: "apply" } }],
      ["PositionRetired", "position-4", "again", { topologyVersion: 2, ended: { by: "apply" } }],
    ]);
    for (const id of ["position-1", "position-4"]) {
      const { state } = (await world.loadPosition(made(positionId(id)))).model;
      expect(state.status === "retired" && [state.topologyVersion, state.retiredIn]).toEqual([1, 2]);
    }
  });

  it("gives a key that comes back a new position, so the retired one's stream is not reached under it", async () => {
    await world.when(apply(), at(5_000));
    await world.when(apply({ commandId: command("shrink"), baseVersion: 1, document: SHRUNK }), noNewIds(6_000));
    const retired = (await world.loadPosition(made(positionId("position-4")))).model.state;

    const result = await world.when(
      apply({ commandId: command("back"), baseVersion: 2, document: DOCUMENT }),
      idsFrom("back", 7_000),
    );

    expect(result.ok && result.value[0]?.payload).toMatchObject({
      version: 3,
      positions: [
        { key: "payments/api/reviewer", id: "back-1" },
        { key: "payments/lead", id: "position-2" },
        { key: "payments/workers-1", id: "position-3" },
        { key: "payments/workers-2", id: "back-2" },
      ],
      added: ["payments/api/reviewer", "payments/workers-2"],
      retired: [],
    });
    expect(result.ok && result.value.map((event) => [event.type, event.stream.id])).toEqual([
      ["TopologyApplied", "build"],
      ["PositionCreated", "back-1"],
      ["PositionCreated", "back-2"],
      ["PositionVersionApplied", "position-2"],
      ["PositionVersionApplied", "position-3"],
    ]);
    expect((await world.loadPosition(made(positionId("position-4")))).model.state).toEqual(retired);
    const { state } = (await world.loadPosition(made(positionId("back-2")))).model;
    expect(state.status === "created" && [state.key, state.topologyVersion]).toEqual(["payments/workers-2", 3]);
  });
});

describe("a re-apply with a drain's limit (#297)", () => {
  it("gives each position it drains the apply's drain's end, and one it terminates none", async () => {
    await world.when(apply(), at(5_000));
    for (const id of ["position-1", "position-4"]) {
      await world.given({
        type: "SessionBound",
        v: 3,
        stream: { kind: "position", id },
        assertedBy: { kind: "control_plane" },
        occurredAt: made(instant(5_500)),
        commandId: command(`report-${id}`),
        payload: {
          generation: 1,
          boundBy: { kind: "enrolment_code", id: made(enrolmentCodeId(`code-${id}`)) },
          charterVersion: 1,
        },
      });
    }

    const result = await world.when(
      {
        ...apply({ commandId: command("again"), baseVersion: 1, document: SHRUNK }),
        terminate: [made(parsePositionKey("payments/api/reviewer"))],
        drainLimit: made(duration(60_000)),
      },
      noNewIds(6_000),
    );

    expect(result.ok && result.value[0]?.payload).toMatchObject({ drainEndsBy: 66_000 });
    const drained = (await world.loadPosition(made(positionId("position-4")))).model.state;
    expect(drained.status === "draining" && drained.drainEndsBy).toBe(66_000);
    const terminated = (await world.loadPosition(made(positionId("position-1")))).model.state;
    expect(terminated.status).toBe("retired");
    expect(Object.hasOwn(terminated, "drainEndsBy")).toBe(false);
  });
});

describe("a key removed whose position is retired or drains already", () => {
  const bindingAndDrain = [
    {
      type: "SessionBound",
      v: 3,
      stream: { kind: "position", id: "earlier-1" },
      assertedBy: { kind: "control_plane" },
      occurredAt: made(instant(550)),
      commandId: command("report"),
      payload: {
        generation: 1,
        boundBy: { kind: "enrolment_code", id: made(enrolmentCodeId("code-1")) },
        charterVersion: 1,
      },
    },
    {
      type: "PositionDrainApplied",
      v: 2,
      stream: { kind: "position", id: "earlier-1" },
      assertedBy: { kind: "control_plane" },
      occurredAt: made(instant(600)),
      commandId: command("elsewhere"),
      payload: { topologyVersion: 2, generation: 1 },
    },
  ] as const;
  const retirement = [
    {
      type: "PositionRetired",
      v: 1,
      stream: { kind: "position", id: "earlier-1" },
      assertedBy: { kind: "control_plane" },
      occurredAt: made(instant(600)),
      commandId: command("elsewhere"),
      payload: { topologyVersion: 2 },
    },
  ] as const;

  it.each([
    ["retired", retirement],
    ["draining", bindingAndDrain],
  ] as const)("for one %s, the apply throws and appends nothing", async (status, ended) => {
    // A position retired or draining already while the version applied
    // still holds its key, which only given events leave: a position drains
    // only for an apply that no longer holds its key, and a key added back
    // while it drains is refused. The look before the command reads each
    // removed key's position and throws, as the decision and the policy's
    // retirement would. The other positions of the version are created.
    const kept = [
      ["earlier-2", "payments/lead", "lead"],
      ["earlier-3", "payments/workers-1", "worker"],
      // Removed too, and never bound: the look reads it after the reviewer's.
      ["earlier-4", "payments/workers-2", "worker"],
    ].map(([id = "", key = "", role = ""]) => ({
      type: "PositionCreated" as const,
      v: 1 as const,
      stream: { kind: "position", id },
      assertedBy: { kind: "control_plane" as const },
      occurredAt: made(instant(500)),
      commandId: command("earlier"),
      payload: {
        topology: BUILD,
        topologyVersion: 1,
        key: made(parsePositionKey(key)),
        team: made(parseTeamPath("payments")),
        role: made(roleName(role)),
      },
    }));
    // The kept positions at version 1, as earlier applies wrote them, and the removed one at version 2: a log may hold both.
    await world.given(
      applied(),
      ...kept,
      {
        type: "PositionCreated",
        v: 2,
        stream: { kind: "position", id: "earlier-1" },
        assertedBy: { kind: "control_plane" },
        occurredAt: made(instant(500)),
        commandId: command("earlier"),
        payload: {
          topology: BUILD,
          topologyVersion: 1,
          key: made(parsePositionKey("payments/api/reviewer")),
          team: made(parseTeamPath("payments/api")),
          role: made(roleName("worker")),
          origin: { kind: "apply" },
        },
      },
      ...ended,
      firstOwnerBound("ada"),
    );
    const before = await world.log();

    const applying = world.when(
      apply({ commandId: command("again"), baseVersion: 1, document: SHRUNK }),
      noNewIds(6_000),
    );
    // The look no longer reads what a key removed holds, so the decision, which loads each one, is what throws.
    await expect(applying).rejects.toThrow(
      new RegExp(`ApplyTopology removes payments/api/reviewer, whose position \\S+ is ${status}`),
    );
    expect(await world.log()).toEqual(before);
  });
});

describe("the ids a re-apply gives the keys it adds", () => {
  it("throws when the call context gives an id an earlier version gave, appending nothing", async () => {
    await world.when(apply(), at(5_000));
    const before = await world.log();

    // `at` starts at position-1 again, the reviewer's id since the first apply.
    await expect(
      world.when(apply({ commandId: command("again"), baseVersion: 1, document: GROWN }), at(6_000)),
    ).rejects.toThrow(/gave position-1, an id an earlier version or key holds/);
    expect(await world.log()).toEqual(before);
  });

  it("reserves the ids of group positions opened since the previous apply", () => {
    const bindings = RoleBindings.fromEvents([
      { ...firstOwnerBound("ada"), v: 2, streamVersion: 1, sequence: 1, recordedAt: made(instant(500)) },
    ]);
    const builders = { role: "worker", up_to: 2 };
    const document = { topology: "build", teams: { payments: { builders } } };
    const judgement = { bindings, context: at(5000), removing: new Map(), addingBack: new Map() };
    const [event] = made(
      Topology.fromEvents([]).apply({ ...apply({ document }), removing: [], addingBack: [] }, judgement),
    );
    if (!event) throw new Error("Missing apply");
    const topology = Topology.fromEvents([
      { ...event, streamVersion: 1, sequence: 1, recordedAt: made(instant(5000)) },
    ]);
    const next = { topology: "build", teams: { payments: { builders, lead: { role: "lead" } } } };
    const joined = [{ key: made(parsePositionKey("payments/builders.maple-otter")), id: made(positionId("joined")) }];
    expect(() =>
      topology.apply(
        { ...apply({ commandId: command("again"), baseVersion: 1, document: next }), removing: [], addingBack: [] },
        { ...judgement, joined, context: { now: made(instant(6000)), newId: () => "joined" } },
      ),
    ).toThrow(/gave joined, an id an earlier version or key holds/);
  });

  it("throws when the call context gives one id to two keys", async () => {
    const same: CallContext = { now: made(instant(5_000)), newId: () => "same" };

    await expect(world.when(apply(), same)).rejects.toThrow(/gave same, an id an earlier version or key holds/);
    expect(await world.log()).toEqual([]);
  });
});

describe("replaying a topology's stream", () => {
  it("gives the recorded grants and ids, never ones worked out again from the document", async () => {
    // Recorded by a grant function that computed something else, and a
    // source of ids that gave other ids: the fold must read both as they are.
    const grants: GrantSet = [
      {
        kind: "direct",
        holder: { role: made(roleName("worker")), team: made(parseTeamPath("payments")) },
        scope: { teams: [made(parseTeamPath("payments"))] },
      },
    ];
    const event = applied({ grants });
    await world.given(event);

    const { state } = (await world.load(BUILD)).model;

    expect(grants).not.toEqual(grantSet(event.payload.document));
    expect(state).toEqual({ status: "applied", groups: [], groupsRetired: [], ...event.payload, earlier: [] });
    expect(state.status === "applied" && state.positions.map((entry) => entry.id)).toEqual([
      "earlier-1",
      "earlier-2",
      "earlier-3",
      "earlier-4",
    ]);
  });

  it("keeps every version it applied, oldest first, and gives each by its number", async () => {
    const first = applied();
    const second = applied({ version: 2, grants: [] }, command("later"));
    await world.given(first, second);

    const { model } = await world.load(BUILD);

    expect(model.state).toEqual({
      status: "applied",
      groups: [],
      groupsRetired: [],
      ...second.payload,
      earlier: [{ ...first.payload, groups: [], groupsRetired: [] }],
    });
    expect(model.at(1)).toEqual({ ...first.payload, groups: [], groupsRetired: [] });
    expect(model.at(2)).toEqual({ ...second.payload, groups: [], groupsRetired: [] });
  });

  it("keeps a version from the middle of the earlier ones, past the first, and gives it by its number", async () => {
    const first = applied();
    const second = applied({ version: 2, grants: [] }, command("second"));
    const third = applied({ version: 3, appliedBy: { kind: "person", id: "bo" } }, command("third"));
    await world.given(first, second, third);

    const { model } = await world.load(BUILD);

    expect(model.state).toEqual({
      status: "applied",
      groups: [],
      groupsRetired: [],
      ...third.payload,
      earlier: [first.payload, second.payload].map((payload) => ({ ...payload, groups: [], groupsRetired: [] })),
    });
    expect([1, 2, 3].map((version) => model.at(version))).toEqual(
      [first.payload, second.payload, third.payload].map((payload) => ({ ...payload, groups: [], groupsRetired: [] })),
    );
  });

  it("gives no version it never applied: none before the first, none past the latest, none that is not a whole number", async () => {
    await world.given(applied(), applied({ version: 2 }, command("later")));

    const { model } = await world.load(BUILD);

    for (const version of [0, -1, 3, 1.5, Number.NaN]) expect(model.at(version)).toBeUndefined();
  });

  it("gives no version at all while it was never applied", async () => {
    const { model } = await world.load(BUILD);

    expect(model.at(1)).toBeUndefined();
  });

  it("folds a later version that follows the one before", async () => {
    await world.given(applied(), applied({ version: 2 }, command("later")));

    const loaded = await world.load(BUILD);

    expect(loaded.model.state.status === "applied" && loaded.model.state.version).toBe(2);
    expect(loaded.version).toBe(2);
  });

  it("throws on a version that does not follow the one before", async () => {
    await world.given(applied({ version: 2 }));

    await expect(world.load(BUILD)).rejects.toThrow(/TopologyApplied version 2 cannot follow version 0/);
  });

  it("throws on a version repeated", async () => {
    await world.given(applied(), applied({}, command("again")));

    await expect(world.load(BUILD)).rejects.toThrow(/TopologyApplied version 1 cannot follow version 1/);
  });

  it("throws on a key kept that the version before does not hold under the same id", async () => {
    const { positions } = applied().payload;
    const [first, second, ...rest] = positions;
    if (first === undefined || second === undefined) throw new Error("The document has fewer than two positions");
    const keys = positions.map(({ key }) => key);
    const allButSecond = keys.filter((key) => key !== second.key);
    const keptSecond = { added: allButSecond, kept: [second.key] };
    const keptAll = { added: [], kept: keys };

    const fromNothing = topologyWorld();
    const otherId = topologyWorld();
    const olderId = topologyWorld();
    const sameId = topologyWorld();
    try {
      // A first apply has no version before it, so it can keep nothing.
      await fromNothing.given(applied(keptSecond));
      await expect(fromNothing.load(BUILD)).rejects.toThrow(
        new RegExp(
          `TopologyApplied in topology/build at stream version 1 keeps ${second.key}, which the version before`,
        ),
      );

      // Kept under an id the version before did not give it.
      const renamed = [first, { key: second.key, id: made(positionId("another-id")) }, ...rest];
      await otherId.given(applied(), applied({ version: 2, positions: renamed, ...keptAll }, command("later")));
      await expect(otherId.load(BUILD)).rejects.toThrow(
        new RegExp(
          `TopologyApplied in topology/build at stream version 2 keeps ${second.key}, which the version before`,
        ),
      );

      // Kept under an id an older version gave it, which the version before retired.
      const [reviewer, lead, firstWorker, secondWorker] = positions;
      if (reviewer === undefined || lead === undefined || firstWorker === undefined || secondWorker === undefined) {
        throw new Error("The document has fewer than four positions");
      }
      await olderId.given(
        applied(),
        shrunkAgain([reviewer, secondWorker]),
        applied(
          {
            version: 3,
            positions: [{ key: reviewer.key, id: made(positionId("new-reviewer")) }, lead, firstWorker, secondWorker],
            added: [reviewer.key],
            kept: [lead.key, firstWorker.key, secondWorker.key],
          },
          command("later"),
        ),
      );
      await expect(olderId.load(BUILD)).rejects.toThrow(
        new RegExp(
          `TopologyApplied in topology/build at stream version 3 keeps ${secondWorker.key}, which the version before`,
        ),
      );

      // Kept under the id it had: it loads.
      await sameId.given(applied(), applied({ version: 2, ...keptAll }, command("later")));
      const { state } = (await sameId.load(BUILD)).model;
      expect(state.status === "applied" && [state.version, state.kept]).toEqual([2, keys]);
    } finally {
      for (const each of [fromNothing, otherId, olderId, sameId]) each.dispose();
    }
  });

  it("throws when the ids do not cover every position key, in key order", async () => {
    const { positions } = applied().payload;
    const [first, second, ...rest] = positions;
    if (first === undefined || second === undefined) throw new Error("The document has fewer than two positions");

    const missing = topologyWorld();
    const swapped = topologyWorld();
    const extra = topologyWorld();
    try {
      await missing.given(applied({ positions: positions.slice(0, -1) }));
      await swapped.given(applied({ positions: [second, first, ...rest] }));
      await extra.given(applied({ positions: [...positions, first] }));

      for (const each of [missing, swapped]) {
        await expect(each.load(BUILD)).rejects.toThrow(/does not give one id per position key, in key order/);
      }
      // A key the map holds twice cannot be split into added and kept once
      // each, so the schema refuses it before the fold sees it.
      await expect(extra.load(BUILD)).rejects.toThrow(/Event TopologyApplied v6 in topology\/build .* does not parse/);
    } finally {
      for (const each of [missing, swapped, extra]) each.dispose();
    }
  });

  it("throws on an event its schema refuses: an unknown key, a malformed id or applier, an unknown version", async () => {
    const event = applied();
    const refused = [
      { ...event, payload: { ...event.payload, hash: "abc" } },
      { ...event, payload: { ...event.payload, appliedBy: { ...ADA, via: "token" } } },
      { ...event, payload: { ...event.payload, appliedBy: { kind: "none" } } },
      // The whole map with one id malformed, so only the id's own check refuses it.
      {
        ...event,
        payload: {
          ...event.payload,
          positions: event.payload.positions.map((entry, index) =>
            index === 0 ? { ...entry, id: "not an id" } : entry,
          ),
        },
      },
      { ...event, payload: { ...event.payload, document: { ...event.payload.document, teams: [{ path: "a//b" }] } } },
      { ...event, v: 7 },
    ];
    for (const raw of refused) {
      const each = topologyWorld();
      try {
        await each.given(raw);
        await expect(each.load(BUILD)).rejects.toThrow(
          /Event TopologyApplied v[1-7] in topology\/build at stream version 1 does not parse/,
        );
      } finally {
        each.dispose();
      }
    }
  });

  it("throws unless added and kept split the map's keys, each key in one of them once, in the map's order", async () => {
    const event = applied();
    const keys = event.payload.positions.map(({ key }) => key);
    const [first, second, ...rest] = keys;
    if (first === undefined || second === undefined) throw new Error("The document has fewer than two positions");
    const refused = [
      // A key in neither.
      { added: keys.slice(1), kept: [] },
      // A key in both.
      { added: keys, kept: [first] },
      // A key in both and another in neither, so the sizes still add up to the map's.
      { added: [first, ...rest], kept: [first] },
      // A key twice in one.
      { added: [...keys, first], kept: [] },
      // A key the map does not hold.
      { added: [...keys, "payments/nobody"], kept: [] },
      // Out of the map's order, in added and in kept.
      { added: [second, first, ...rest], kept: [] },
      { added: rest, kept: [second, first] },
    ];
    // Version 5 holds its own payload to the split before it upcasts, so each
    // case is refused there too, by that version's guard and not version 6's.
    for (const v of [5, 6] as const) {
      for (const split of refused) {
        const each = topologyWorld();
        try {
          await each.given({ ...event, v, payload: { ...event.payload, ...split } });
          await expect(each.load(BUILD)).rejects.toThrow(
            new RegExp(`Event TopologyApplied v${v} in topology/build at stream version 1 does not parse`),
          );
        } finally {
          each.dispose();
        }
      }
    }

    // A version 1 event, read as version 3, is held to the same split: a
    // map that repeats a key upcasts to an added list that repeats it too.
    const { added: _added, kept: _kept, ...older } = event.payload;
    const repeated = topologyWorld();
    try {
      const [entry] = older.positions;
      if (entry === undefined) throw new Error("The document has no positions");
      await repeated.given({ ...event, v: 1, payload: { ...older, positions: [...older.positions, entry] } });
      await expect(repeated.load(BUILD)).rejects.toThrow(
        /Event TopologyApplied v1 in topology\/build at stream version 1 does not parse/,
      );
    } finally {
      repeated.dispose();
    }

    // A split with some keys kept, in the map's order, loads after a version
    // that holds only those: the check refuses what is wrong with a split,
    // not a split that keeps keys.
    const kept = topologyWorld();
    try {
      const only = normalised({ topology: "build", teams: { payments: { lead: { role: "lead" } } } });
      const held = event.payload.positions.filter(({ key }) => key === second);
      await kept.given(
        applied({ document: only, grants: grantSet(only), positions: held }),
        applied({ version: 2, added: [first, ...rest], kept: [second] }, command("later")),
      );
      const { state } = (await kept.load(BUILD)).model;
      expect(state.status === "applied" && [state.added, state.kept]).toEqual([[first, ...rest], [second]]);
    } finally {
      kept.dispose();
    }
  });

  // The document with the reviewer's team and the second worker taken away,
  // so a version applied after the full one retires two keys of it.
  const SHRUNK = normalised({
    topology: "build",
    teams: { payments: { workers: { role: "worker", count: 1 }, lead: { role: "lead" } } },
  });

  /** A version 2 of SHRUNK after `applied()`, with `retired` as given. */
  function shrunkAgain(retired: readonly { readonly key: string; readonly id: string }[]): TopologyApplied {
    const [reviewer, lead, first, second] = applied().payload.positions;
    if (reviewer === undefined || lead === undefined || first === undefined || second === undefined) {
      throw new Error("The document has fewer than four positions");
    }
    return {
      ...applied({}, command("later")),
      payload: {
        ...applied().payload,
        version: 2,
        document: SHRUNK,
        grants: grantSet(SHRUNK),
        positions: [lead, first],
        added: [],
        kept: [lead.key, first.key],
        retired: retired.map(({ key, id }) => ({ key: made(parsePositionKey(key)), id: made(positionId(id)) })),
      },
    };
  }

  it("loads a version that retires keys the version before held, under their ids, in its order", async () => {
    await world.given(
      applied(),
      shrunkAgain([
        { key: "payments/api/reviewer", id: "earlier-1" },
        { key: "payments/workers-2", id: "earlier-4" },
      ]),
    );

    const { state } = (await world.load(BUILD)).model;

    expect(state.status === "applied" && [state.version, state.retired]).toEqual([
      2,
      [
        { key: "payments/api/reviewer", id: "earlier-1" },
        { key: "payments/workers-2", id: "earlier-4" },
      ],
    ]);
  });

  it("throws on a key retired that the version before does not hold under that id, in its order", async () => {
    const refused = [
      // Under an id the version before did not give it.
      [{ key: "payments/api/reviewer", id: "earlier-4" }],
      // A key the version before never held.
      [{ key: "payments/nobody", id: "earlier-9" }],
      // Out of the version before's order of keys.
      [
        { key: "payments/workers-2", id: "earlier-4" },
        { key: "payments/api/reviewer", id: "earlier-1" },
      ],
      // Out of that order with each key under the other's id, so the ids
      // alone are in order.
      [
        { key: "payments/workers-2", id: "earlier-1" },
        { key: "payments/api/reviewer", id: "earlier-4" },
      ],
    ];
    for (const retired of refused) {
      const each = topologyWorld();
      try {
        await each.given(applied(), shrunkAgain(retired));
        await expect(each.load(BUILD)).rejects.toThrow(
          /TopologyApplied in topology\/build at stream version 2 retires keys that are not the version before's/,
        );
      } finally {
        each.dispose();
      }
    }

    // A first apply has no version before it, so it can retire nothing.
    const first = topologyWorld();
    try {
      await first.given(
        applied({ retired: [{ key: made(parsePositionKey("payments/gone")), id: made(positionId("gone-1")) }] }),
      );
      await expect(first.load(BUILD)).rejects.toThrow(
        /TopologyApplied in topology\/build at stream version 1 retires keys that are not the version before's/,
      );
    } finally {
      first.dispose();
    }

    // A key an older version retired is not the version before's to retire again.
    const twice = topologyWorld();
    try {
      const once = shrunkAgain([
        { key: "payments/api/reviewer", id: "earlier-1" },
        { key: "payments/workers-2", id: "earlier-4" },
      ]);
      await twice.given(applied(), once, {
        ...once,
        commandId: command("again"),
        payload: { ...once.payload, version: 3, retired: once.payload.retired.slice(1) },
      });
      await expect(twice.load(BUILD)).rejects.toThrow(
        /TopologyApplied in topology\/build at stream version 3 retires keys that are not the version before's/,
      );
    } finally {
      twice.dispose();
    }
  });

  it("throws on a key of the version before that is neither in the map nor retired", async () => {
    const dropped = topologyWorld();
    const read = topologyWorld();
    try {
      // The second worker is retired and the reviewer is lost.
      await dropped.given(applied(), shrunkAgain([{ key: "payments/workers-2", id: "earlier-4" }]));
      await expect(dropped.load(BUILD)).rejects.toThrow(
        /TopologyApplied in topology\/build at stream version 2 drops payments\/api\/reviewer, which it neither keeps/,
      );

      // A version 2 event read as retiring nothing is held to it too.
      const { retired: _retired, terminated: _terminated, ...older } = shrunkAgain([]).payload;
      await read.given(applied(), { ...shrunkAgain([]), v: 2, payload: older });
      await expect(read.load(BUILD)).rejects.toThrow(
        /TopologyApplied in topology\/build at stream version 2 drops payments\/api\/reviewer, which it neither keeps/,
      );
    } finally {
      dropped.dispose();
      read.dispose();
    }
  });

  it("throws on a key added under an id an earlier version gave, retired or held, and loads one under a new id", async () => {
    const shrunk = shrunkAgain([
      { key: "payments/api/reviewer", id: "earlier-1" },
      { key: "payments/workers-2", id: "earlier-4" },
    ]);
    const full = normalised(DOCUMENT);
    /** A version 3 of the full document after `shrunk`, adding back its two keys under the ids given. */
    function back(reviewer: string, second: string): TopologyApplied {
      return {
        ...applied({}, command("back")),
        payload: {
          ...applied().payload,
          version: 3,
          document: full,
          grants: grantSet(full),
          positions: [
            { key: made(parsePositionKey("payments/api/reviewer")), id: made(positionId(reviewer)) },
            ...shrunk.payload.positions,
            { key: made(parsePositionKey("payments/workers-2")), id: made(positionId(second)) },
          ],
          added: [made(parsePositionKey("payments/api/reviewer")), made(parsePositionKey("payments/workers-2"))],
          kept: shrunk.payload.kept,
          retired: [],
        },
      };
    }
    const refused = [
      // The id the key had before it was retired.
      ["earlier-1", "new-2", "payments/api/reviewer"],
      // The id another key retired with it had.
      ["new-1", "earlier-1", "payments/workers-2"],
      // The id a key the version before still holds has.
      ["new-1", "earlier-2", "payments/workers-2"],
    ] as const;
    for (const [reviewer, second, named] of refused) {
      const each = topologyWorld();
      try {
        await each.given(applied(), shrunk, back(reviewer, second));
        await expect(each.load(BUILD)).rejects.toThrow(
          `TopologyApplied in topology/build at stream version 3 adds ${named} under an id an earlier version gave`,
        );
      } finally {
        each.dispose();
      }
    }

    await world.given(applied(), shrunk, back("new-1", "new-2"));
    const { state } = (await world.load(BUILD)).model;
    expect(state.status === "applied" && state.positions.map(({ id }) => id)).toEqual([
      "new-1",
      "earlier-2",
      "earlier-3",
      "new-2",
    ]);
  });

  it("throws on a key added that the version before holds, under its id or a new one", async () => {
    const shrunk = shrunkAgain([
      { key: "payments/api/reviewer", id: "earlier-1" },
      { key: "payments/workers-2", id: "earlier-4" },
    ]);
    const [lead, first] = shrunk.payload.positions;
    if (lead === undefined || first === undefined) throw new Error("The shrunk version has fewer than two positions");
    // The first worker, held by the version before as earlier-3, is called added.
    const addedAgain = (id: string): TopologyApplied => ({
      ...shrunk,
      payload: {
        ...shrunk.payload,
        positions: [lead, { key: first.key, id: made(positionId(id)) }],
        added: [first.key],
        kept: [lead.key],
      },
    });
    for (const id of [first.id, "new-worker"]) {
      const each = topologyWorld();
      try {
        await each.given(applied(), addedAgain(id));
        await expect(each.load(BUILD)).rejects.toThrow(
          /TopologyApplied in topology\/build at stream version 2 adds payments\/workers-1, which the version before holds/,
        );
      } finally {
        each.dispose();
      }
    }
  });

  it("throws unless retired holds each key once and none of the map's", async () => {
    const event = applied();
    const [entry] = event.payload.positions;
    if (entry === undefined) throw new Error("The document has no positions");
    const gone = { key: made(parsePositionKey("payments/gone")), id: made(positionId("gone-1")) };
    const refused = [
      // A key twice.
      [gone, gone],
      // The same key twice under two ids.
      [gone, { ...gone, id: made(positionId("gone-2")) }],
      // A key the map holds.
      [entry],
    ];
    for (const retired of refused) {
      const each = topologyWorld();
      try {
        await each.given({ ...event, payload: { ...event.payload, retired } });
        await expect(each.load(BUILD)).rejects.toThrow(
          /Event TopologyApplied v6 in topology\/build at stream version 1 does not parse/,
        );
      } finally {
        each.dispose();
      }
    }
  });

  it("loads a version that terminates keys it retired, in retired's order", async () => {
    const later = shrunkAgain([
      { key: "payments/api/reviewer", id: "earlier-1" },
      { key: "payments/workers-2", id: "earlier-4" },
    ]);
    const terminated = [made(parsePositionKey("payments/api/reviewer")), made(parsePositionKey("payments/workers-2"))];
    await world.given(applied(), { ...later, payload: { ...later.payload, terminated } });

    const { state } = (await world.load(BUILD)).model;

    expect(state.status === "applied" && state.terminated).toEqual(["payments/api/reviewer", "payments/workers-2"]);
  });

  it("throws unless terminated holds keys of retired, each once, in retired's order", async () => {
    const later = shrunkAgain([
      { key: "payments/api/reviewer", id: "earlier-1" },
      { key: "payments/workers-2", id: "earlier-4" },
    ]);
    const key = (text: string) => made(parsePositionKey(text));
    const refused = [
      // A key the apply did not retire.
      [key("payments/lead")],
      // A key it never held.
      [key("payments/gone")],
      // A key retired, twice.
      [key("payments/workers-2"), key("payments/workers-2")],
      // Keys retired, out of retired's order.
      [key("payments/workers-2"), key("payments/api/reviewer")],
    ];
    for (const terminated of refused) {
      const each = topologyWorld();
      try {
        await each.given(applied(), { ...later, payload: { ...later.payload, terminated } });
        await expect(each.load(BUILD)).rejects.toThrow(
          /Event TopologyApplied v6 in topology\/build at stream version 2 does not parse/,
        );
      } finally {
        each.dispose();
      }
    }
  });

  it("loads a drain's end only for a version that retires a key it does not terminate, and never in version 4 (#297)", async () => {
    const later = shrunkAgain([
      { key: "payments/api/reviewer", id: "earlier-1" },
      { key: "payments/workers-2", id: "earlier-4" },
    ]);
    const key = (text: string) => made(parsePositionKey(text));
    const drainEndsBy = made(instant(9_000));
    await world.given(applied(), {
      ...later,
      payload: { ...later.payload, terminated: [key("payments/api/reviewer")], drainEndsBy },
    });
    const { state } = (await world.load(BUILD)).model;
    expect(state.status === "applied" && state.drainEndsBy).toBe(9_000);

    const refused = [
      { ...later, payload: { ...later.payload, retired: [], drainEndsBy } },
      {
        ...later,
        payload: {
          ...later.payload,
          terminated: [key("payments/api/reviewer"), key("payments/workers-2")],
          drainEndsBy,
        },
      },
      { ...later, v: 4, payload: { ...later.payload, drainEndsBy } },
      // Version 5 refuses the same two by its own guard, before it upcasts.
      { ...later, v: 5, payload: { ...later.payload, retired: [], drainEndsBy } },
      {
        ...later,
        v: 5,
        payload: {
          ...later.payload,
          terminated: [key("payments/api/reviewer"), key("payments/workers-2")],
          drainEndsBy,
        },
      },
    ];
    for (const event of refused) {
      const each = topologyWorld();
      try {
        await each.given(applied(), event);
        await expect(each.load(BUILD)).rejects.toThrow(
          /Event TopologyApplied v[456] in topology\/build at stream version 2 does not parse/,
        );
      } finally {
        each.dispose();
      }
    }
  });

  it("keeps each of versions 1 to 4 to a document with no limits, built from that version's own keys alone (#381, step 3)", async () => {
    const event = applied();
    const { version, document, grants, positions, added, kept, retired, terminated, appliedBy } = event.payload;
    const payloads = {
      1: { version, document, grants, positions, appliedBy },
      2: { version, document, grants, positions, added, kept, appliedBy },
      3: { version, document, grants, positions, added, kept, retired, appliedBy },
      4: { version, document, grants, positions, added, kept, retired, terminated, appliedBy },
    } as const;
    for (const v of [1, 2, 3, 4] as const) {
      const payload = payloads[v];
      const loads = topologyWorld();
      try {
        await loads.given({ ...event, v, payload });
        const { state } = (await loads.load(BUILD)).model;
        expect(state.status === "applied" && Object.hasOwn(state.document, "limits")).toBe(false);
      } finally {
        loads.dispose();
      }
      for (const set of [
        { limits: { pair_per_hour: 60 } },
        { teamLimits: [{ team: "payments", limits: { pair_per_hour: 60 } }] },
      ]) {
        const each = topologyWorld();
        try {
          await each.given({ ...event, v, payload: { ...payload, document: { ...document, ...set } } });
          await expect(each.load(BUILD)).rejects.toThrow(
            new RegExp(`Event TopologyApplied v${v} in topology/build at stream version 1 does not parse`),
          );
        } finally {
          each.dispose();
        }
      }
    }
  });

  it("loads limits in a document only from version 6, and never an empty set of them (#381, step 3)", async () => {
    const event = applied();
    const withDocument = (document: object, v: number = 6) => ({
      ...event,
      v,
      payload: { ...event.payload, document: { ...event.payload.document, ...document } },
    });
    const limits = { limits: { pair_per_hour: 60 } };
    const teamLimits = { teamLimits: [{ team: "payments", limits: { sender_per_day: "none" } }] };
    await world.given(withDocument({ ...limits, ...teamLimits }));
    const { state } = (await world.load(BUILD)).model;
    expect(state.status === "applied" && [state.document.limits, state.document.teamLimits]).toEqual([
      limits.limits,
      teamLimits.teamLimits,
    ]);

    // Two teams in path order are taken, as `build` gives them.
    const ordered = topologyWorld();
    try {
      const both = [
        { team: "payments", limits: { pair_per_hour: 60 } },
        { team: "payments/api", limits: { pair_per_hour: 60 } },
      ];
      await ordered.given(withDocument({ teamLimits: both }));
      const loaded = (await ordered.load(BUILD)).model.state;
      expect(loaded.status === "applied" && loaded.document.teamLimits).toEqual(both);
    } finally {
      ordered.dispose();
    }

    const refused = [
      withDocument(limits, 5),
      withDocument(teamLimits, 5),
      withDocument({ limits: {} }),
      withDocument({ teamLimits: [] }),
      withDocument({ teamLimits: [{ team: "payments", limits: {} }] }),
      withDocument({ limits: { pair_per_hour: 0 } }),
      withDocument({ limits: { pair_per_hour: 1.5 } }),
      withDocument({ limits: { sender_per_minute: 30 } }),
      withDocument({ limits: { pairPerHour: 60 } }),
      // A team the document does not hold, one named twice, or two out of path order.
      withDocument({ teamLimits: [{ team: "ghost", limits: { pair_per_hour: 60 } }] }),
      withDocument({ teamLimits: [...teamLimits.teamLimits, ...teamLimits.teamLimits] }),
      withDocument({
        teamLimits: [
          { team: "payments/api", limits: { pair_per_hour: 60 } },
          { team: "payments", limits: { pair_per_hour: 60 } },
        ],
      }),
    ];
    for (const raw of refused) {
      const each = topologyWorld();
      try {
        await each.given(raw);
        await expect(each.load(BUILD)).rejects.toThrow(
          /Event TopologyApplied v[56] in topology\/build at stream version 1 does not parse/,
        );
      } finally {
        each.dispose();
      }
    }
  });

  it("reads a version 3 event as version 5, terminating nothing, and holds it to version 5's split", async () => {
    const { terminated: _terminated, ...older } = applied().payload;
    const [entry] = older.positions;
    if (entry === undefined) throw new Error("The document has no positions");

    const read = topologyWorld();
    const repeated = topologyWorld();
    try {
      await read.given({ ...applied(), v: 3, payload: older });
      const { state } = (await read.load(BUILD)).model;
      expect(state.status === "applied" && state.terminated).toEqual([]);

      // A key retired that the map holds is refused, as a version 5 event's is.
      await repeated.given({ ...applied(), v: 3, payload: { ...older, retired: [entry] } });
      await expect(repeated.load(BUILD)).rejects.toThrow(
        /Event TopologyApplied v3 in topology\/build at stream version 1 does not parse/,
      );
    } finally {
      read.dispose();
      repeated.dispose();
    }
  });

  it("reads a version 2 event as version 5, retiring and terminating nothing, and holds it to version 5's split", async () => {
    const { retired: _retired, terminated: _terminated, ...older } = applied().payload;
    const [entry] = older.positions;
    if (entry === undefined) throw new Error("The document has no positions");

    const read = topologyWorld();
    const repeated = topologyWorld();
    try {
      await read.given({ ...applied(), v: 2, payload: older });
      const { state } = (await read.load(BUILD)).model;
      expect(state.status === "applied" && [state.retired, state.terminated]).toEqual([[], []]);

      // A map that repeats a key cannot be split, as a version 5 event's cannot.
      await repeated.given({
        ...applied(),
        v: 2,
        payload: { ...older, positions: [...older.positions, entry], added: [...older.added, entry.key] },
      });
      await expect(repeated.load(BUILD)).rejects.toThrow(
        /Event TopologyApplied v2 in topology\/build at stream version 1 does not parse/,
      );
    } finally {
      read.dispose();
      repeated.dispose();
    }
  });
});

describe("the diff a plan and an apply share", () => {
  const normalised = (document: unknown): NormalisedTopology => made(normaliseTopology(document));

  it("gives every change of a document with several, keys added first, then removed and role-changed keys in key order, then teams, memberships and roles", () => {
    const document = {
      topology: "build",
      roles: { auditor: { grants: [] } },
      teams: {
        payments: {
          workers: { role: "worker", count: 1 },
          lead: { role: "worker" },
          auditor: { role: "auditor" },
          teams: { web: { builder: { role: "worker" } } },
        },
      },
    };

    expect(topologyDiff(normalised(DOCUMENT), normalised(document))).toEqual([
      { change: "position_added", key: "payments/auditor" },
      { change: "position_added", key: "payments/web/builder" },
      { change: "position_removed", key: "payments/api/reviewer" },
      { change: "position_role_changed", key: "payments/lead" },
      { change: "position_removed", key: "payments/workers-2" },
      { change: "teams" },
      { change: "memberships" },
      { change: "roles" },
    ]);
  });

  it("gives no change for the same document", () => {
    expect(topologyDiff(normalised(DOCUMENT), normalised(DOCUMENT))).toEqual([]);
  });

  // A team's limits are kept apart from the teams, which feed a charter, so a
  // change to limits alone is never a change to the teams, the memberships or
  // the roles (#381, step 3), and a change of limits is named on its own.
  it("names a change of limits alone, and no change of teams, memberships or roles, for a document that changes only its limits", () => {
    const limited = {
      ...DOCUMENT,
      limits: { pair_per_hour: 60 },
      teams: {
        payments: {
          ...DOCUMENT.teams.payments,
          limits: { mail_not_taken: 20 },
          teams: { api: { ...DOCUMENT.teams.payments.teams.api, limits: { pair_per_day: "none" } } },
        },
      },
    };

    const DEFAULT = { kind: "default" } as const;
    const settings = [
      {
        place: { kind: "topology" },
        limit: "pair_per_hour",
        before: { ...DEFAULT, value: 120 },
        after: { kind: "set", value: 60 },
      },
      {
        place: { kind: "team", team: "payments" },
        limit: "mail_not_taken",
        before: { ...DEFAULT, value: 50 },
        after: { kind: "set", value: 20 },
      },
      {
        place: { kind: "team", team: "payments/api" },
        limit: "pair_per_day",
        before: { ...DEFAULT, value: 2_500 },
        after: { kind: "set", value: "none" },
      },
    ] as const;
    const back = settings.map(({ before, after, ...rest }) => ({ ...rest, before: after, after: before }));

    expect(topologyDiff(normalised(DOCUMENT), normalised(limited))).toEqual([{ change: "limits", settings }]);
    expect(topologyDiff(normalised(limited), normalised(DOCUMENT))).toEqual([{ change: "limits", settings: back }]);
    expect(topologyDiff(normalised(limited), normalised(limited))).toEqual([]);
  });

  it("names a change of limits for a set moved between the top level and a team, and for one team's alone", () => {
    const atTop = { ...DOCUMENT, limits: { pair_per_hour: 60 } };
    const inTeam = {
      ...DOCUMENT,
      teams: { payments: { ...DOCUMENT.teams.payments, limits: { pair_per_hour: 60 } } },
    };
    const inOtherTeam = {
      ...DOCUMENT,
      teams: {
        payments: {
          ...DOCUMENT.teams.payments,
          teams: { api: { ...DOCUMENT.teams.payments.teams.api, limits: { pair_per_hour: 60 } } },
        },
      },
    };

    const SIXTY = { kind: "set", value: 60 } as const;

    // Moved down: unset at the top, and set in the team, which held the top's 60 before and holds its own after.
    expect(topologyDiff(normalised(atTop), normalised(inTeam))).toEqual([
      {
        change: "limits",
        settings: [
          {
            place: { kind: "topology" },
            limit: "pair_per_hour",
            before: SIXTY,
            after: { kind: "default", value: 120 },
          },
          {
            place: { kind: "team", team: "payments" },
            limit: "pair_per_hour",
            before: { kind: "topology", value: 60 },
            after: SIXTY,
          },
        ],
      },
    ]);
    // From a team to the one below it, which held its team's 60 before.
    expect(topologyDiff(normalised(inTeam), normalised(inOtherTeam))).toEqual([
      {
        change: "limits",
        settings: [
          {
            place: { kind: "team", team: "payments" },
            limit: "pair_per_hour",
            before: SIXTY,
            after: { kind: "default", value: 120 },
          },
          {
            place: { kind: "team", team: "payments/api" },
            limit: "pair_per_hour",
            before: { kind: "team", team: "payments", value: 60 },
            after: SIXTY,
          },
        ],
      },
    ]);
  });

  it("lists a change at the top level alone, not at a team below it whose own setting is the same", () => {
    const below = {
      ...DOCUMENT,
      teams: { payments: { ...DOCUMENT.teams.payments, limits: { sender_per_day: 10 } } },
    };
    const raised = { ...below, limits: { sender_per_day: 5_000 } };

    expect(topologyDiff(normalised(below), normalised(raised))).toEqual([
      {
        change: "limits",
        settings: [
          {
            place: { kind: "topology" },
            limit: "sender_per_day",
            before: { kind: "default", value: 4_000 },
            after: { kind: "set", value: 5_000 },
          },
        ],
      },
    ]);
  });

  // A later key removed as well: the detail is the first such key in key
  // order, as it has been since #179, not the first removal.
  it("is what an apply is refused for: the first change that is not a key added", async () => {
    await world.when(apply(), at(5_000));
    const document = {
      topology: "build",
      teams: {
        payments: {
          ...DOCUMENT.teams.payments,
          workers: { role: "worker", count: 1 },
          lead: { role: "worker" },
          assistant: { role: "worker" },
        },
      },
    };

    const result = await world.when(apply({ commandId: command("again"), baseVersion: 1, document }), noNewIds(6_000));

    expect(result).toEqual(
      err({
        code: "topology_reapply_not_supported",
        detail: { change: "position_role_changed", key: "payments/lead" },
      }),
    );
  });
});

describe("an apply that names a plan's hash", () => {
  /** The hash of `document` over `version`, whose document is `applied`, absent below version 1. */
  const hashOf = (version: number, applied: unknown, document: unknown): Promise<PlanHash> =>
    planHash({
      baseVersion: version,
      ...(applied === undefined ? {} : { applied: made(normaliseTopology(applied)) }),
      document: made(normaliseTopology(document)),
      terminated: [],
      held: [],
    });

  it("goes through when the hash is the one its document has on the current version", async () => {
    await world.when(apply(), at(5_000));

    const result = await world.when(
      apply({
        commandId: command("again"),
        baseVersion: 1,
        document: GROWN,
        planHash: await hashOf(1, DOCUMENT, GROWN),
      }),
      idsFrom("added", 6_000),
    );

    expect(result.ok).toBe(true);
  });

  it("is topology_plan_stale, carrying the current hash, when the document has changed since the plan", async () => {
    await world.when(apply(), at(5_000));
    const before = await world.log();

    const result = await world.when(
      apply({
        commandId: command("again"),
        baseVersion: 1,
        document: GROWN,
        planHash: await hashOf(1, DOCUMENT, DOCUMENT),
      }),
      noNewIds(6_000),
    );

    expect(result).toEqual(err({ code: "topology_plan_stale", current: await hashOf(1, DOCUMENT, GROWN) }));
    expect(await world.log()).toEqual(before);
  });

  it("is topology_plan_stale for a hash of the same document on another version", async () => {
    await world.when(apply(), at(5_000));

    const result = await world.when(
      apply({
        commandId: command("again"),
        baseVersion: 1,
        document: GROWN,
        planHash: await hashOf(0, undefined, GROWN),
      }),
      noNewIds(6_000),
    );

    expect(result).toEqual(err({ code: "topology_plan_stale", current: await hashOf(1, DOCUMENT, GROWN) }));
  });

  it("is judged before what the document changes, so a stale plan of a change not taken is stale", async () => {
    await world.when(apply(), at(5_000));
    const removed = { topology: "build", teams: { payments: { lead: { role: "lead" } } } };

    const result = await world.when(
      apply({
        commandId: command("again"),
        baseVersion: 1,
        document: removed,
        planHash: await hashOf(1, DOCUMENT, GROWN),
      }),
      noNewIds(6_000),
    );

    expect(result).toEqual(err({ code: "topology_plan_stale", current: await hashOf(1, DOCUMENT, removed) }));
  });

  it("goes through as before when no hash is given", async () => {
    await world.when(apply(), at(5_000));

    const result = await world.when(
      apply({ commandId: command("again"), baseVersion: 1, document: GROWN }),
      idsFrom("added", 6_000),
    );

    expect(result.ok).toBe(true);
  });

  it("goes through on a first apply that names the hash of no applied document", async () => {
    const result = await world.when(apply({ planHash: await hashOf(0, undefined, DOCUMENT) }), at(5_000));

    expect(result.ok).toBe(true);
  });

  it("is stale on a first apply that names a hash made over an applied document", async () => {
    const result = await world.when(apply({ planHash: await hashOf(0, DOCUMENT, DOCUMENT) }), noNewIds(5_000));

    expect(result).toEqual(err({ code: "topology_plan_stale", current: await hashOf(0, undefined, DOCUMENT) }));
  });

  it("is still a conflict on a stale base, whatever the hash, since the base guards every apply", async () => {
    await world.when(apply(), at(5_000));

    const result = await world.when(
      apply({
        commandId: command("again"),
        baseVersion: 0,
        document: GROWN,
        planHash: await hashOf(0, undefined, GROWN),
      }),
      noNewIds(6_000),
    );

    expect(result).toMatchObject({ ok: false, error: { code: "topology_version_conflict" } });
  });

  it("is refused as topology_invalid, not stale, for a document with faults", async () => {
    await world.when(apply(), at(5_000));

    const result = await world.when(
      apply({ commandId: command("again"), baseVersion: 1, document: {}, planHash: await hashOf(1, DOCUMENT, GROWN) }),
      noNewIds(6_000),
    );

    expect(result).toMatchObject({ ok: false, error: { code: "topology_invalid" } });
  });

  it("returns a stored topology_plan_stale to a retry of the same command", async () => {
    await world.when(apply(), at(5_000));
    const stale = await hashOf(1, DOCUMENT, DOCUMENT);
    const first = await world.when(
      apply({ commandId: command("again"), baseVersion: 1, document: GROWN, planHash: stale }),
      noNewIds(6_000),
    );

    const again = await world.when(
      apply({ commandId: command("again"), baseVersion: 1, document: GROWN, planHash: stale }),
      noNewIds(7_000),
    );

    expect(again).toEqual(first);
    expect(first).toMatchObject({ ok: false, error: { code: "topology_plan_stale" } });
  });
});

describe("re-applies that drop and bring back keys, as a property", () => {
  // Pure: the decision and the fold alone, with what each position holds
  // drawn, so the rule is read against the documents and the draw rather
  // than against anything the decision computes.
  const owner = RoleBindings.fromEvents([
    { ...firstOwnerBound("ada"), v: 2, streamVersion: 1, sequence: 1, recordedAt: made(instant(500)) },
  ]);
  const shape = fc.record({ workers: fc.integer({ min: 0, max: 3 }), reviewer: fc.boolean() });
  // Each later step draws which positions a session holds and which removed keys the owner names to terminate.
  const flags = fc.array(fc.boolean(), { minLength: 5, maxLength: 5 });
  const steps = fc.array(fc.tuple(shape, flags, flags), {
    minLength: 1,
    maxLength: 6,
  });
  function documentOf({ workers, reviewer }: { readonly workers: number; readonly reviewer: boolean }): object {
    const payments = {
      lead: { role: "lead" },
      ...(workers > 0 ? { workers: { role: "worker", count: workers } } : {}),
      ...(reviewer ? { teams: { api: { reviewer: { role: "worker" } } } } : {}),
    };
    return { topology: "build", teams: { payments } };
  }

  /** The position of `key` as its stream holds it: created, and bound to a session when `session` says so. */
  function positionOf(id: string, key: string, session: boolean): Position {
    return Position.fromEvents(positionEvents(id, key, session));
  }

  /** The events of {@link positionOf}'s position. */
  function positionEvents(id: string, key: string, session: boolean): readonly StoredEvent<PositionEvent>[] {
    const stored = { assertedBy: { kind: "control_plane" as const }, recordedAt: made(instant(500)) };
    const created: StoredEvent<PositionEvent> = {
      ...stored,
      type: "PositionCreated",
      v: 2,
      stream: { kind: "position", id },
      streamVersion: 1,
      sequence: 1,
      occurredAt: made(instant(500)),
      commandId: command("created"),
      payload: {
        topology: BUILD,
        topologyVersion: 1,
        key: made(parsePositionKey(key)),
        team: made(parseTeamPath("payments")),
        role: made(roleName("worker")),
        origin: { kind: "apply" },
      },
    };
    const bound: StoredEvent<PositionEvent> = {
      ...stored,
      type: "SessionBound",
      v: 4,
      stream: { kind: "position", id },
      streamVersion: 2,
      sequence: 2,
      occurredAt: made(instant(600)),
      commandId: command("report"),
      payload: {
        generation: 1,
        boundBy: { kind: "enrolment_code", id: made(enrolmentCodeId("code-1")) },
        charterVersion: 1,
      },
    };
    return session ? [created, bound] : [created];
  }

  /** A position of `key` an apply at version 2 retired, with no session. */
  function retiredOf(id: string, key: string): Position {
    const [created] = positionEvents(id, key, false);
    if (created === undefined) throw new Error("A position with no creation");
    return Position.fromEvents([
      created,
      {
        ...created,
        type: "PositionRetired",
        v: 1,
        streamVersion: 2,
        sequence: 2,
        commandId: command("retire"),
        payload: { topologyVersion: 2 },
      },
    ]);
  }

  /** A position of `key` whose session an apply at version 2 left draining. */
  function drainingOf(id: string, key: string): Position {
    const events = positionEvents(id, key, true);
    const [created] = events;
    if (created === undefined) throw new Error("A position with no creation");
    return Position.fromEvents([
      ...events,
      {
        ...created,
        type: "PositionDrainApplied",
        v: 2,
        streamVersion: 3,
        sequence: 3,
        commandId: command("drain"),
        payload: { topologyVersion: 2, generation: 1 },
      },
    ]);
  }

  /** The version 1 of DOCUMENT, decided and stored. */
  function first(): Topology {
    const [event] = made(
      Topology.fromEvents([]).apply(firstApply(), {
        bindings: owner,
        context: at(5_000),
        removing: new Map(),
        addingBack: new Map(),
      }),
    );
    if (event === undefined) throw new Error("A first apply that decided no event");
    return Topology.fromEvents([{ ...event, streamVersion: 1, sequence: 1, recordedAt: made(instant(5_000)) }]);
  }
  const firstApply = (): ApplyTopology => ({ ...apply(), removing: [], addingBack: [] });
  const shrink = (removing: readonly string[]): ApplyTopology => ({
    ...apply({ commandId: command("again"), baseVersion: 1, document: SHRUNK }),
    removing: removing.map((id) => made(positionId(id))),
    addingBack: [],
  });

  it("throws when a key removed is judged without its position, since the handler loads each one named", () => {
    expect(() =>
      first().apply(shrink(["position-1", "position-4"]), {
        bindings: owner,
        context: noNewIds(6_000),
        removing: new Map(),
        addingBack: new Map(),
      }),
    ).toThrow("ApplyTopology removes payments/api/reviewer, whose position position-1 is not loaded");
  });

  it("throws when a key removed is judged with its position absent, retired or draining already", () => {
    const created = positionOf("position-1", "payments/api/reviewer", false);
    const [createdEvent] = made(
      created.retire(
        { commandId: command("elsewhere"), position: made(positionId("position-1")), topologyVersion: 2 },
        at(600),
      ),
    );
    if (createdEvent?.type !== "PositionRetired") throw new Error("A retirement that decided no PositionRetired");
    const retired = Position.fromEvents([
      ...positionEvents("position-1", "payments/api/reviewer", false),
      { ...createdEvent, streamVersion: 2, sequence: 2, recordedAt: made(instant(600)) },
    ]);
    // A drain, as an earlier apply that removed the key would have recorded it while a session was bound.
    const draining = Position.fromEvents([
      ...positionEvents("position-1", "payments/api/reviewer", true),
      {
        type: "PositionDrainApplied",
        v: 2,
        stream: { kind: "position", id: "position-1" },
        streamVersion: 3,
        sequence: 3,
        assertedBy: { kind: "control_plane" },
        occurredAt: made(instant(700)),
        recordedAt: made(instant(700)),
        commandId: command("elsewhere"),
        payload: { topologyVersion: 2, generation: 1 },
      },
    ]);
    for (const [position, status] of [
      [Position.fromEvents([]), "absent"],
      [retired, "retired"],
      [draining, "draining"],
    ] as const) {
      const removing = new Map([
        [made(positionId("position-1")), position],
        [made(positionId("position-4")), positionOf("position-4", "payments/workers-2", false)],
      ]);
      expect(() =>
        first().apply(shrink(["position-1", "position-4"]), {
          bindings: owner,
          context: noNewIds(6_000),
          removing,
          addingBack: new Map(),
        }),
      ).toThrow(`ApplyTopology removes payments/api/reviewer, whose position position-1 is ${status}`);
    }
  });

  it("refuses no removal, whatever holds it, since every removed key now drains or retires", () => {
    const key = made(parsePositionKey("payments/api/reviewer"));
    expect(reapplyRefusal({ change: "position_removed", key }, new Map())).toBeUndefined();
  });

  it("refuses as topology_version_moved, not a conflict, a command whose ids removed are not those the version loaded gives", () => {
    const removing = new Map([
      [made(positionId("position-1")), positionOf("position-1", "payments/api/reviewer", false)],
      [made(positionId("position-4")), positionOf("position-4", "payments/workers-2", false)],
    ]);
    for (const named of [
      [],
      ["position-1"],
      ["position-4", "position-1"],
      ["position-1", "position-4", "position-2"],
      ["position-1", "position-3"],
    ]) {
      expect(
        first().apply(shrink(named), { bindings: owner, context: noNewIds(6_000), removing, addingBack: new Map() }),
      ).toEqual(err({ code: "topology_version_moved" }));
    }
    expect(
      first().apply(shrink(["position-1", "position-4"]), {
        bindings: owner,
        context: noNewIds(6_000),
        removing,
        addingBack: new Map(),
      }).ok,
    ).toBe(true);
  });

  it("retires every key removed, a session's included, and records as terminated only the named keys a session holds", () => {
    const removing = new Map([
      [made(positionId("position-1")), positionOf("position-1", "payments/api/reviewer", false)],
      [made(positionId("position-4")), positionOf("position-4", "payments/workers-2", true)],
    ]);
    const reviewer = made(parsePositionKey("payments/api/reviewer"));
    const worker = made(parsePositionKey("payments/workers-2"));
    for (const [terminate, terminated] of [
      [undefined, []],
      [[], []],
      [[reviewer], []],
      [[worker], [worker]],
      [[worker, reviewer, worker], [worker]],
      ["removed", [worker]],
    ] as const) {
      const [event] = made(
        first().apply(
          { ...shrink(["position-1", "position-4"]), ...(terminate === undefined ? {} : { terminate }) },
          { bindings: owner, context: noNewIds(6_000), removing, addingBack: new Map() },
        ),
      );
      expect(event?.payload.retired).toEqual([
        { key: reviewer, id: "position-1" },
        { key: worker, id: "position-4" },
      ]);
      expect(event?.payload.terminated).toEqual(terminated);
    }
  });

  it("records the drain's end as the apply's time and the limit, only for an apply that drains a key a session holds (#297)", () => {
    const removing = new Map([
      [made(positionId("position-1")), positionOf("position-1", "payments/api/reviewer", false)],
      [made(positionId("position-4")), positionOf("position-4", "payments/workers-2", true)],
    ]);
    const worker = made(parsePositionKey("payments/workers-2"));
    const judgement = { bindings: owner, context: noNewIds(6_000), removing, addingBack: new Map() };
    const limited = { ...shrink(["position-1", "position-4"]), drainLimit: made(duration(3_600_000)) };

    const [event] = made(first().apply(limited, judgement));
    expect(event?.payload.drainEndsBy).toBe(6_000 + 3_600_000);

    // No limit given, no drain's end recorded: the key is absent, not undefined.
    const [unlimited] = made(first().apply(shrink(["position-1", "position-4"]), judgement));
    expect(unlimited !== undefined && Object.hasOwn(unlimited.payload, "drainEndsBy")).toBe(false);

    // A limit the apply would put on no drain is refused: every key a session
    // holds terminated, or none held.
    expect(first().apply({ ...limited, terminate: [worker] }, judgement)).toEqual(
      err({ code: "topology_drain_limit_unused" }),
    );
    expect(first().apply({ ...limited, terminate: "removed" }, judgement)).toEqual(
      err({ code: "topology_drain_limit_unused" }),
    );
    const unheld = new Map([
      [made(positionId("position-1")), positionOf("position-1", "payments/api/reviewer", false)],
      [made(positionId("position-4")), positionOf("position-4", "payments/workers-2", false)],
    ]);
    expect(first().apply(limited, { ...judgement, removing: unheld })).toEqual(
      err({ code: "topology_drain_limit_unused" }),
    );
  });

  it("refuses a limit on a first apply, which removes nothing and so drains nothing", () => {
    expect(
      Topology.fromEvents([]).apply(
        { ...firstApply(), drainLimit: made(duration(1_000)) },
        { bindings: owner, context: at(5_000), removing: new Map(), addingBack: new Map() },
      ),
    ).toEqual(err({ code: "topology_drain_limit_unused" }));
  });

  it("refuses as topology_terminate_not_removed the first key named that the document does not remove, before the hash", async () => {
    const removing = new Map([
      [made(positionId("position-1")), positionOf("position-1", "payments/api/reviewer", false)],
      [made(positionId("position-4")), positionOf("position-4", "payments/workers-2", true)],
    ]);
    const kept = made(parsePositionKey("payments/lead"));
    const unknown = made(parsePositionKey("payments/nobody"));
    const worker = made(parsePositionKey("payments/workers-2"));
    expect(
      first().apply(
        { ...shrink(["position-1", "position-4"]), terminate: [worker, kept, unknown] },
        { bindings: owner, context: noNewIds(6_000), removing, addingBack: new Map() },
      ),
    ).toEqual(err({ code: "topology_terminate_not_removed", key: "payments/lead" }));
    // Judged before the hash: a stale hash does not hide it.
    expect(
      first().apply(
        {
          ...shrink(["position-1", "position-4"]),
          terminate: [unknown],
          planHash: storedPlanHash.parse("0".repeat(64)),
        },
        {
          bindings: owner,
          context: noNewIds(6_000),
          removing,
          addingBack: new Map(),
          currentHash: storedPlanHash.parse("1".repeat(64)),
        },
      ),
    ).toEqual(err({ code: "topology_terminate_not_removed", key: "payments/nobody" }));
  });

  it("retires exactly the keys removed, terminates exactly the named ones a session holds, and never gives an id twice", () => {
    fc.assert(
      fc.property(shape, steps, (start, later) => {
        const events: StoredEvent<TopologyEvent>[] = [];
        const everGiven = new Map<string, string>();
        let topology = Topology.fromEvents([]);
        let ids = 0;
        const context: CallContext = {
          now: made(instant(5_000)),
          newId: () => {
            ids += 1;
            return `id-${ids}`;
          },
        };
        for (const [index, [next, held, named]] of [[start, [], []] as const, ...later].entries()) {
          const before = topology.at(topology.version);
          const document = documentOf(next);
          const keys = new Set(normalised(document).positions.map(({ key }) => key));
          const removed = (before?.positions ?? []).filter(({ key }) => !keys.has(key));
          const sessions = new Set(
            (before?.positions ?? []).filter((_position, at) => held[at] === true).map(({ key }) => key),
          );
          const removing = new Map(removed.map(({ key, id }) => [id, positionOf(id, key, sessions.has(key))]));
          // A key brought back had its earlier position retired, as one removed with no session is.
          const addedBack = topology.addedBackBy({ document });
          const addingBack = new Map(addedBack.map(({ key, id }) => [id, retiredOf(id, key)]));
          const decided = topology.apply(
            {
              ...apply({ commandId: command(`apply-${index}`), baseVersion: topology.version, document }),
              removing: removed.map(({ id }) => id),
              addingBack: addedBack.map(({ id }) => id),
              terminate: removed.filter((_removed, at) => named[at] === true).map(({ key }) => key),
            },
            { bindings: owner, context, removing, addingBack },
          );
          if (!decided.ok) throw new Error(`Refused ${decided.error.code}`);
          const [event] = decided.value;
          if (event === undefined) throw new Error("An apply that decided no event");
          const { payload } = event;
          expect(payload.retired).toEqual(removed.map(({ key, id }) => ({ key, id })));
          expect(payload.terminated).toEqual(
            removed.filter(({ key }, at) => named[at] === true && sessions.has(key)).map(({ key }) => key),
          );
          for (const { key, id } of payload.positions) {
            const earlier = everGiven.get(id);
            expect(earlier === undefined || (earlier === key && before?.positions.some((held) => held.id === id))).toBe(
              true,
            );
            everGiven.set(id, key);
          }
          events.push({
            ...event,
            streamVersion: events.length + 1,
            sequence: events.length + 1,
            recordedAt: made(instant(5_000)),
          });
          topology = Topology.fromEvents(events);
          expect(topology.version).toBe(events.length);
        }
      }),
    );
  });

  describe("a key added back while its earlier position drains (#257)", () => {
    // Version 2 removes the reviewer and the second worker, neither held, and
    // retires both; the document applied again brings both keys back.
    function second(): Topology {
      return Topology.fromEvents(secondEvents());
    }
    function secondEvents(): readonly StoredEvent<TopologyEvent>[] {
      const v1 = first();
      const removing = new Map([
        [made(positionId("position-1")), positionOf("position-1", "payments/api/reviewer", false)],
        [made(positionId("position-4")), positionOf("position-4", "payments/workers-2", false)],
      ]);
      const [event] = made(
        v1.apply(shrink(["position-1", "position-4"]), {
          bindings: owner,
          context: noNewIds(6_000),
          removing,
          addingBack: new Map(),
        }),
      );
      if (event === undefined) throw new Error("A re-apply that decided no event");
      const [firstEvent] = made(
        Topology.fromEvents([]).apply(firstApply(), {
          bindings: owner,
          context: at(5_000),
          removing: new Map(),
          addingBack: new Map(),
        }),
      );
      if (firstEvent === undefined) throw new Error("A first apply that decided no event");
      return [
        { ...firstEvent, streamVersion: 1, sequence: 1, recordedAt: made(instant(5_000)) },
        { ...event, streamVersion: 2, sequence: 2, recordedAt: made(instant(6_000)) },
      ];
    }
    const back = (addingBack: readonly string[]): ApplyTopology => ({
      ...apply({ commandId: command("back"), baseVersion: 2 }),
      removing: [],
      addingBack: addingBack.map((id) => made(positionId(id))),
    });
    const earlier = (reviewer: Position, worker: Position) =>
      new Map([
        [made(positionId("position-1")), reviewer],
        [made(positionId("position-4")), worker],
      ]);

    it("names the latest earlier position of each key the document adds back, in the document's order", () => {
      expect(second().addedBackBy({ document: apply().document })).toEqual([
        { key: "payments/api/reviewer", id: "position-1" },
        { key: "payments/workers-2", id: "position-4" },
      ]);
      // A key no version held is added, not added back; one the version holds is kept.
      expect(first().addedBackBy({ document: apply().document })).toEqual([]);
      expect(Topology.fromEvents([]).addedBackBy({ document: apply().document })).toEqual([]);
    });

    it("refuses a key added back while its earlier position drains, naming the drain, and appends nothing", () => {
      const refused = second().apply(back(["position-1", "position-4"]), {
        bindings: owner,
        context: at(7_000),
        removing: new Map(),
        addingBack: earlier(
          retiredOf("position-1", "payments/api/reviewer"),
          drainingOf("position-4", "payments/workers-2"),
        ),
      });
      expect(refused).toEqual(
        err({
          code: "topology_reapply_not_supported",
          detail: { change: "position_added", key: "payments/workers-2", heldBy: "drain" },
        }),
      );
    });

    it("takes the keys added back once no earlier position drains, as after a drain ends, under new ids", () => {
      let given = 0;
      const taken = second().apply(back(["position-1", "position-4"]), {
        bindings: owner,
        context: {
          now: made(instant(7_000)),
          newId: () => {
            given += 1;
            return `new-${given}`;
          },
        },
        removing: new Map(),
        addingBack: earlier(
          retiredOf("position-1", "payments/api/reviewer"),
          retiredOf("position-4", "payments/workers-2"),
        ),
      });
      const [event] = made(taken);
      if (event?.type !== "TopologyApplied") throw new Error("A re-apply that decided no TopologyApplied");
      const ids = new Map(event.payload.positions.map(({ key, id }) => [key, id]));
      expect(ids.get(made(parsePositionKey("payments/api/reviewer")))).toBe("new-1");
      expect(ids.get(made(parsePositionKey("payments/workers-2")))).toBe("new-2");

      // Removed again at version 4, each key's latest earlier position is the
      // one version 3 gave it, never the one version 2 retired.
      const thirdEvents = [
        ...secondEvents(),
        { ...event, streamVersion: 3, sequence: 3, recordedAt: made(instant(7_000)) },
      ];
      const third = Topology.fromEvents(thirdEvents);
      // Held again at version 3, neither key is added back by a document that keeps it.
      expect(third.addedBackBy({ document: apply().document })).toEqual([]);
      const removing = new Map([
        [made(positionId("new-1")), positionOf("new-1", "payments/api/reviewer", false)],
        [made(positionId("new-2")), positionOf("new-2", "payments/workers-2", false)],
      ]);
      const [fourth] = made(
        third.apply(
          { ...shrink(["new-1", "new-2"]), commandId: command("again-4"), baseVersion: 3 },
          { bindings: owner, context: noNewIds(8_000), removing, addingBack: new Map() },
        ),
      );
      if (fourth === undefined) throw new Error("A re-apply that decided no event");
      const latest = Topology.fromEvents([
        ...thirdEvents,
        { ...fourth, streamVersion: 4, sequence: 4, recordedAt: made(instant(8_000)) },
      ]);
      expect(latest.addedBackBy({ document: apply().document })).toEqual([
        { key: "payments/api/reviewer", id: "new-1" },
        { key: "payments/workers-2", id: "new-2" },
      ]);
    });

    it("refuses ids added back that differ from the loaded version's as moved", () => {
      for (const named of [
        [],
        ["position-1"],
        ["position-4", "position-1"],
        ["position-1", "position-4", "position-2"],
      ]) {
        expect(
          second().apply(back(named), {
            bindings: owner,
            context: at(7_000),
            removing: new Map(),
            addingBack: earlier(
              retiredOf("position-1", "payments/api/reviewer"),
              drainingOf("position-4", "payments/workers-2"),
            ),
          }),
        ).toEqual(err({ code: "topology_version_moved" }));
      }
    });

    it("throws for an earlier position not loaded, or neither retired nor draining", () => {
      const judge = (worker: Position | undefined) =>
        second().apply(back(["position-1", "position-4"]), {
          bindings: owner,
          context: at(7_000),
          removing: new Map(),
          addingBack:
            worker === undefined
              ? new Map([[made(positionId("position-1")), retiredOf("position-1", "payments/api/reviewer")]])
              : earlier(retiredOf("position-1", "payments/api/reviewer"), worker),
        });
      expect(() => judge(undefined)).toThrow(
        "ApplyTopology adds back payments/workers-2, whose earlier position position-4 was not loaded",
      );
      for (const [worker, status] of [
        [Position.fromEvents([]), "absent"],
        [positionOf("position-4", "payments/workers-2", false), "created"],
        [positionOf("position-4", "payments/workers-2", true), "bound"],
      ] as const) {
        expect(() => judge(worker)).toThrow(
          `ApplyTopology adds back payments/workers-2, whose earlier position position-4 is ${status}`,
        );
      }
    });

    it("marks a key added back refused by the same rule while its earlier position drains, and taken otherwise", () => {
      const key = made(parsePositionKey("payments/workers-2"));
      expect(reapplyRefusal({ change: "position_added", key }, new Map([[key, "drain"]]))).toEqual({
        change: "position_added",
        key,
        heldBy: "drain",
      });
      expect(reapplyRefusal({ change: "position_added", key }, new Map([[key, "none"]]))).toBeUndefined();
      expect(reapplyRefusal({ change: "position_added", key }, new Map())).toBeUndefined();
    });
  });
});
