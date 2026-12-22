import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  at,
  command,
  firstOwnerBound,
  made,
  noNewIds,
  type TopologyWorld,
  topologyWorld,
} from "../../test-support/topology/topology-world.ts";
import type { CommandId } from "../event/event.ts";
import { type GrantSet, grantSet } from "../grant-set/grant-set.ts";
import { ID_MAX_LENGTH } from "../id/id.ts";
import { positionId } from "../position-id/position-id.ts";
import { err } from "../result/result.ts";
import { instant } from "../time/time.ts";
import { type NormalisedTopology, normaliseTopology } from "../topology-document/topology-document.ts";
import { parseTeamPath, roleName, topologyName } from "../topology-document/topology-names.ts";
import type { Applier, ApplyTopology, TopologyApplied, TopologyAppliedPayload } from "./topology.ts";

// Given events, when ApplyTopology, then events or an error.

let world: TopologyWorld;
beforeEach(() => {
  world = topologyWorld();
});
afterEach(() => world.dispose());

const BUILD = made(topologyName("build"));
const ADA: Applier = { kind: "person", id: "ada" };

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

function apply(overrides: Partial<ApplyTopology> = {}): ApplyTopology {
  return {
    commandId: command("apply"),
    topology: BUILD,
    baseVersion: 0,
    document: DOCUMENT,
    appliedBy: ADA,
    ...overrides,
  };
}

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
  return {
    type: "TopologyApplied",
    v: 2,
    stream: { kind: "topology", id: "build" },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(500)),
    commandId,
    payload: {
      version: 1,
      document,
      grants: grantSet(document),
      positions,
      // Every key added, as a first apply records, from the positions given,
      // so a test that changes the positions reaches the fold's own checks.
      added: positions.map(({ key }) => key),
      kept: [],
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
      appliedBy: ADA,
    };
    expect(result.ok && result.value[0]).toEqual({
      type: "TopologyApplied",
      v: 2,
      stream: { kind: "topology", id: "build" },
      streamVersion: 1,
      sequence: 1,
      assertedBy: { kind: "control_plane" },
      occurredAt: 5_000,
      recordedAt: 5_000,
      commandId: "apply",
      payload,
    });
    expect(document.positions.map((position) => position.key)).toEqual(KEYS);
    expect((await world.load(BUILD)).model.state).toEqual({ status: "applied", ...payload, earlier: [] });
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

  it("is refused as a re-apply when it names the applied version, until re-apply is built", async () => {
    await world.given(applied(), firstOwnerBound("ada"));

    const result = await world.when(apply({ baseVersion: 1 }), noNewIds(5_000));

    expect(result).toEqual(err({ code: "topology_reapply_not_supported" }));
    expect(await world.log()).toHaveLength(2);
  });

  it("is refused as a re-apply over a later version too, which only a given event can make while re-apply is not built", async () => {
    await world.given(applied(), applied({ version: 2 }, command("later")), firstOwnerBound("ada"));

    const result = await world.when(apply({ baseVersion: 2 }), noNewIds(5_000));

    expect(result).toEqual(err({ code: "topology_reapply_not_supported" }));
    expect(await world.log()).toHaveLength(3);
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
    await world.given(applied(), firstOwnerBound("ada"));
    await world.bind(
      { commandId: command("bind"), topology: BUILD, person: "bo", role: "owner", boundBy: ADA },
      noNewIds(4_000),
    );

    const result = await world.when(
      apply({ appliedBy: { kind: "person", id: "bo" }, baseVersion: 1 }),
      noNewIds(5_000),
    );

    // Past the owner check, to the answer an owner gets until re-apply is built.
    expect(result).toEqual(err({ code: "topology_reapply_not_supported" }));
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
    expect(state).toEqual({ status: "applied", ...event.payload, earlier: [] });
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

    expect(model.state).toEqual({ status: "applied", ...second.payload, earlier: [first.payload] });
    expect(model.at(1)).toEqual(first.payload);
    expect(model.at(2)).toEqual(second.payload);
  });

  it("keeps a version from the middle of the earlier ones, past the first, and gives it by its number", async () => {
    const first = applied();
    const second = applied({ version: 2, grants: [] }, command("second"));
    const third = applied({ version: 3, appliedBy: { kind: "person", id: "bo" } }, command("third"));
    await world.given(first, second, third);

    const { model } = await world.load(BUILD);

    expect(model.state).toEqual({ status: "applied", ...third.payload, earlier: [first.payload, second.payload] });
    expect([1, 2, 3].map((version) => model.at(version))).toEqual([first.payload, second.payload, third.payload]);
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
      await otherId.given(applied(), applied({ version: 2, positions: renamed, ...keptSecond }, command("later")));
      await expect(otherId.load(BUILD)).rejects.toThrow(
        new RegExp(
          `TopologyApplied in topology/build at stream version 2 keeps ${second.key}, which the version before`,
        ),
      );

      // Kept under an id an older version gave it, which the version before replaced.
      await olderId.given(
        applied(),
        applied({ version: 2, positions: renamed, added: [second.key], kept: allButSecond }, command("renamed")),
        applied({ version: 3, ...keptSecond }, command("later")),
      );
      await expect(olderId.load(BUILD)).rejects.toThrow(
        new RegExp(
          `TopologyApplied in topology/build at stream version 3 keeps ${second.key}, which the version before`,
        ),
      );

      // Kept under the id it had: it loads.
      await sameId.given(applied(), applied({ version: 2, ...keptSecond }, command("later")));
      const { state } = (await sameId.load(BUILD)).model;
      expect(state.status === "applied" && [state.version, state.kept]).toEqual([2, [second.key]]);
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
      await expect(extra.load(BUILD)).rejects.toThrow(/Event TopologyApplied v2 in topology\/build .* does not parse/);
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
      { ...event, v: 3 },
    ];
    for (const raw of refused) {
      const each = topologyWorld();
      try {
        await each.given(raw);
        await expect(each.load(BUILD)).rejects.toThrow(
          /Event TopologyApplied v[123] in topology\/build at stream version 1 does not parse/,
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
    for (const split of refused) {
      const each = topologyWorld();
      try {
        await each.given({ ...event, payload: { ...event.payload, ...split } });
        await expect(each.load(BUILD)).rejects.toThrow(
          /Event TopologyApplied v2 in topology\/build at stream version 1 does not parse/,
        );
      } finally {
        each.dispose();
      }
    }

    // A version 1 event, read as version 2, is held to the same split: a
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

    // The same split with some keys kept, in the map's order, loads after a
    // version that holds them: the check refuses what is wrong with a split,
    // not a split that keeps keys.
    const kept = topologyWorld();
    try {
      await kept.given(event, {
        ...event,
        commandId: command("later"),
        payload: { ...event.payload, version: 2, added: [first, ...rest], kept: [second] },
      });
      const { state } = (await kept.load(BUILD)).model;
      expect(state.status === "applied" && [state.added, state.kept]).toEqual([[first, ...rest], [second]]);
    } finally {
      kept.dispose();
    }
  });
});
