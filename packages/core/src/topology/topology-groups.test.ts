import fc from "fast-check";
import { expect, it } from "vitest";
import { eventFixture, readEventFixture } from "../../test-support/fixtures/event-fixtures.ts";
import { bound, messageWorld } from "../../test-support/message/message-world.ts";
import { at, command, firstOwnerBound, made, topologyWorld } from "../../test-support/topology/topology-world.ts";
import { buildCharter } from "../charter/charter.ts";
import { drainDueAt } from "../due/due.ts";
import { grantSet } from "../grant-set/grant-set.ts";
import { load, parseEvent } from "../model/model.ts";
import { positionId } from "../position-id/position-id.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import { normaliseTopology, POSITION_COUNT_MAX, POSITIONS_MAX } from "../topology-document/topology-document.ts";
import { parseGroupKey, parsePositionKey } from "../topology-document/topology-names.ts";
import { checkedContents } from "./applied-size.ts";
import { Topology } from "./topology.ts";
import { applyPositionVersions, retirePositions } from "./topology-policies.ts";

const prior = readEventFixture("TopologyApplied", 1);
const plain = made(
  normaliseTopology({ topology: "build", teams: { tools: { lead: { role: "lead" }, worker: { role: "worker" } } } }),
);
const positions = plain.positions.map(({ key }, index) => ({ key, id: `position-${index}` }));
const keys = positions.map(({ key }) => key);
const common = {
  document: plain,
  positions,
  appliedBy: { kind: "person", id: "owner" },
  grants: [],
  retired: [],
  terminated: [],
};
const initial = { ...common, version: 1, added: keys, kept: [] };
const group = (name: string, up_to = 2) => ({ key: `tools/${name}`, team: "tools", name, role: "worker", up_to });
const pool = group("pool");
const team = group("team");
const documentGroups = [pool, team];
const groups = documentGroups.map(({ key, up_to }) => ({ key, ceiling: up_to }));
const added = {
  ...common,
  version: 2,
  document: { ...plain, groups: documentGroups },
  added: [],
  kept: keys,
  groups,
  groupsRetired: [],
};
const open = { key: "tools/pool.maple-otter", id: "open-a" };
const other = { key: "tools/pool.oak-hare", id: "open-b" };
const kept = { ...added, version: 3, kept: [...keys, open, other] };
const retired = { key: pool.key, drained: [open.id], terminated: [other.id] };
const empty = { key: team.key, drained: [], terminated: [] };
const removed = {
  ...common,
  version: 4,
  added: [],
  kept: keys,
  groups: [],
  groupsRetired: [retired, empty],
  drainEndsBy: 5000,
};

function body(payload: unknown, v = 7) {
  return { type: "TopologyApplied", v, payload };
}
function event(payload: typeof initial | typeof added | typeof kept | typeof removed, v = 7) {
  return { ...prior, streamVersion: payload.version, sequence: payload.version, v, payload };
}

it("sorts both retirement lists by id even when the index returns the opposite key order", () => {
  const member = (name: string, id: string) => ({
    key: made(parsePositionKey(`tools/pool.${name}`)),
    id: made(positionId(id)),
  });
  const second = member("birch", "y");
  const fourth = member("oak", "a");
  const written = made(
    checkedContents({
      version: 2,
      document: plain,
      grants: grantSet(plain),
      previous: [],
      previousGroups: [{ key: made(parseGroupKey(pool.key)), ceiling: 4 }],
      joined: [member("ash", "z"), second, member("maple", "b"), fourth],
      terminated: [second.key, fourth.key],
      person: "owner",
      limited: false,
    }),
  );
  expect(written.groupsRetired).toEqual([{ key: pool.key, drained: ["b", "z"], terminated: ["a", "y"] }]);
});

it("loads a mixed log and carries both numbered and joined positions forward", async () => {
  const world = topologyWorld();
  try {
    await world.given(event(initial, 6), event(added), event(kept), event(removed));
    const { model } = await world.load(plain.topology);
    expect([1, 2, 3, 4].map((n) => model.at(n))).toStrictEqual([
      { ...initial, groups: [], groupsRetired: [] },
      added,
      kept,
      removed,
    ]);
    expect(applyPositionVersions.streams(parseEvent(Topology, event(kept))).writes.map(({ id }) => id)).toEqual([
      "position-0",
      "position-1",
      "open-a",
      "open-b",
    ]);
  } finally {
    world.dispose();
  }
});

it("gives a drain limit to a removed group's drain alone, through the last millisecond", async () => {
  const parsed = parseEvent(Topology, event(removed));
  expect(retirePositions.streams(parsed).writes.map(({ id }) => id)).toEqual([open.id, other.id]);
  const unexpected = (): never => {
    throw new Error("loading a position");
  };
  const models = { load: unexpected, readIndex: unexpected };
  await expect(retirePositions.decide(models, parsed, at(5000))).rejects.toThrow("loading a position");
  await expect(retirePositions.decide(models, parsed, at(5001))).rejects.toThrow(/before its call/);
  const end = parsed.payload.drainEndsBy;
  if (end === undefined) throw new Error("missing drain limit");
  expect(drainDueAt(end)).toBe(5001);
  expect(Topology.events.safeParse(body({ ...removed, groupsRetired: [{ ...retired, drained: [] }] })).success).toBe(
    false,
  );
});

it("passes the deadline to the draining session and ends the terminated one at once", async () => {
  const world = messageWorld();
  try {
    for (const { id, key } of [open, other]) {
      const credential = { kind: "role_invite", id: "invite" };
      const binding = bound(id, 1);
      await world.given(
        {
          ...readEventFixture("PositionCreated", 2),
          stream: { kind: "position", id },
          payload: {
            topology: plain.topology,
            topologyVersion: 3,
            key,
            team: pool.team,
            role: pool.role,
            origin: { kind: "join", group: pool.key, name: key.slice(pool.key.length + 1), credential },
          },
        },
        { ...binding, payload: { ...binding.payload, boundBy: credential, charterVersion: 3 } },
      );
    }
    const parsed = parseEvent(Topology, event(removed));
    const result = await world.inTransaction((_core, tx) =>
      retirePositions.decide(
        {
          load: (model, id) => load(tx, model, id),
          readIndex: (read) => read(tx),
        },
        parsed,
        at(4000),
      ),
    );
    expect(
      result.ok && result.value.map(({ stream, type, payload }) => [stream.id, type, payload.drainEndsBy]),
    ).toEqual([
      [open.id, "PositionDrainApplied", 5000],
      [other.id, "PositionDrainApplied", undefined],
      [other.id, "PositionRetired", undefined],
    ]);
  } finally {
    world.dispose();
  }
});

it("does not put a dotted key in a numbered map, even in an older event", () => {
  const dotted = { ...initial, positions: [open], added: [open.key] };
  expect(Topology.events.safeParse(body(dotted, 6)).success).toBe(false);
  const document = { ...plain, positions: [{ ...plain.positions[0], key: open.key }] };
  expect(Topology.events.safeParse(body({ ...initial, document }, 6)).success).toBe(false);
});

it("keeps v6 closed to group fields", () => {
  for (const change of [{ document: added.document }, { groups: [] }, { groupsRetired: [] }, { kept: [open] }]) {
    expect(Topology.events.safeParse(body({ ...initial, ...change }, 6)).success).toBe(false);
  }
});

it.each([
  { ...kept, kept: [...keys, "tools/stray"] },
  { ...kept, kept: [...keys, open.key] },
  { ...kept, kept: [...keys, { ...open, key: "tools/absent.oak-hare" }] },
  { ...kept, kept: [...keys, { ...open, key: "tools/pool" }] },
  { ...kept, kept: [open, ...keys] },
  { ...kept, kept: [...keys, other, open] },
  { ...kept, kept: [...keys, open, { ...open, id: "other" }] },
  { ...kept, kept: [...keys, open, { ...other, id: open.id }] },
  { ...kept, kept: [...keys, { ...open, id: "position-0" }] },
  { ...kept, groups: [] },
  { ...kept, groups: [groups[0]] },
  { ...kept, document: { ...plain, groups: [{ ...pool, role: "absent" }, team] } },
  {
    ...kept,
    document: { ...plain, groups: [pool, group("worker")] },
    groups: [groups[0], { key: "tools/worker", ceiling: 2 }],
  },
  {
    ...kept,
    document: { ...plain, groups: [{ ...pool, key: "absent/pool", team: "absent" }, team] },
    groups: [{ key: "absent/pool", ceiling: 2 }, groups[1]],
    kept: keys,
  },
  { ...kept, document: { ...plain, groups: [pool, pool] }, groups: [groups[0], groups[0]] },
  { ...kept, groups: [...groups, { key: "tools/unknown", ceiling: 2 }] },
  { ...kept, groups: [{ key: pool.key, ceiling: 1 }, groups[1]] },
  { ...kept, groups: [...groups].reverse() },
  { ...kept, document: { ...plain, groups: [team, pool] }, groups: [...groups].reverse() },
  { ...kept, groupsRetired: [empty] },
  { ...removed, groupsRetired: [empty, retired] },
  { ...removed, groupsRetired: [retired, empty, empty] },
  { ...removed, groupsRetired: [{ ...retired, drained: ["z", "z"] }] },
  { ...removed, groupsRetired: [{ ...retired, terminated: [open.id] }] },
  { ...removed, groupsRetired: [retired, { ...empty, drained: [open.id] }] },
  { ...removed, groupsRetired: [{ ...retired, drained: ["z", "a"] }] },
  { ...removed, groupsRetired: [{ ...retired, terminated: ["z", "a"] }] },
  { ...removed, groupsRetired: [{ ...retired, terminated: ["z", "z"] }] },
  { ...kept, document: { ...plain, groups: [{ ...pool, name: "elsewhere" }, team] } },
])("refuses invalid group data at index %#", (payload) => {
  expect(Topology.events.safeParse(body(payload)).success).toBe(false);
});

it("holds the ceiling and total capacity to the file's bounds", () => {
  function accepts(ceilings: number[]) {
    const entries = ceilings.map((limit, index) => group(`group-${index}`, limit));
    return Topology.events.safeParse(
      body({
        ...added,
        document: { ...plain, groups: entries },
        groups: entries.map(({ key, up_to }) => ({ key, ceiling: up_to })),
      }),
    ).success;
  }
  expect(accepts([0])).toBe(false);
  expect(accepts([1])).toBe(true);
  expect(accepts([POSITION_COUNT_MAX])).toBe(true);
  expect(accepts([POSITION_COUNT_MAX + 1])).toBe(false);
  const rest = POSITIONS_MAX - keys.length;
  const full = Array.from({ length: Math.floor(rest / POSITION_COUNT_MAX) }, () => POSITION_COUNT_MAX);
  expect(accepts([...full, rest % POSITION_COUNT_MAX])).toBe(true);
  expect(accepts([...full, (rest % POSITION_COUNT_MAX) + 1])).toBe(false);
});

it("checks group membership across applies, without inventing a join or dropping an empty retirement", () => {
  const first = parseEvent(Topology, event(initial, 6));
  expect(() => Topology.fromEvents([first, parseEvent(Topology, event({ ...kept, version: 2 }))])).toThrow(/keeps/);
  const changed = { ...kept, document: { ...plain, groups: [{ ...pool, role: "lead" }, team] } };
  expect(() =>
    Topology.fromEvents([first, parseEvent(Topology, event(added)), parseEvent(Topology, event(changed))]),
  ).toThrow(/role/);
  const prefix = [first, parseEvent(Topology, event(added)), parseEvent(Topology, event(kept))];
  expect(() =>
    Topology.fromEvents([...prefix, parseEvent(Topology, event({ ...removed, groupsRetired: [retired] }))]),
  ).toThrow(/retir/);
  const stray = { ...empty, key: "tools/unknown" };
  expect(() =>
    Topology.fromEvents([
      ...prefix,
      parseEvent(Topology, event({ ...removed, groupsRetired: [retired, empty, stray] })),
    ]),
  ).toThrow(/retir/);
  expect(() =>
    Topology.fromEvents([...prefix, parseEvent(Topology, event({ ...removed, groupsRetired: [retired, stray] }))]),
  ).toThrow(/retir/);
});

it("retains all open positions even when a ceiling falls below their count", () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: POSITION_COUNT_MAX }), (ceiling) => {
      const lowered = {
        ...kept,
        document: { ...plain, groups: [group("pool", ceiling), team] },
        groups: [
          { key: pool.key, ceiling },
          { key: team.key, ceiling: 2 },
        ],
      };
      const model = Topology.fromEvents([
        parseEvent(Topology, event(initial, 6)),
        parseEvent(Topology, event(added)),
        parseEvent(Topology, event(lowered)),
      ]);
      expect(model.at(3)).toStrictEqual(lowered);
    }),
    { examples: [[1], [POSITION_COUNT_MAX]] },
  );
});

it("refuses a group named for a numbered position", () => {
  const document = made(
    normaliseTopology({
      topology: "build",
      teams: { tools: { lead: { role: "lead" }, workers: { role: "worker", count: 2 } } },
    }),
  );
  const positions = document.positions.map(({ key }, index) => ({ key, id: `position-${index}` }));
  const payload = {
    ...initial,
    document: { ...document, groups: [group("workers-1")] },
    positions,
    added: positions.map(({ key }) => key),
    groups: [{ key: "tools/workers-1", ceiling: 2 }],
    groupsRetired: [],
  };
  expect(Topology.events.safeParse(body(payload)).success).toBe(false);
  expect(
    Topology.events.safeParse(
      body({ ...payload, document: { ...document, groups: [pool] }, groups: [{ key: pool.key, ceiling: 2 }] }),
    ).success,
  ).toBe(true);
});

it.each(["kept-id", "drained-id", "terminated-id"])("never gives a new numbered position a group's %s", (id) => {
  // The position kept at version 3 left before version 4. The two retired positions joined later.
  const history = [
    parseEvent(Topology, event(initial, 6)),
    parseEvent(Topology, event(added)),
    parseEvent(Topology, event({ ...kept, kept: [...keys, { ...open, id: "kept-id" }] })),
    parseEvent(
      Topology,
      event({
        ...removed,
        groupsRetired: [{ ...retired, drained: ["drained-id"], terminated: ["terminated-id"] }, empty],
      }),
    ),
  ];
  const model = Topology.fromEvents(history);
  const bindings = RoleBindings.fromEvents([
    { ...firstOwnerBound("owner"), v: 2, streamVersion: 1, sequence: 1, recordedAt: prior.recordedAt },
  ]);
  const apply = (next: string) =>
    model.apply(
      {
        commandId: command("again"),
        topology: plain.topology,
        baseVersion: 4,
        appliedBy: { kind: "person", id: "owner" },
        document: {
          topology: "build",
          teams: { tools: { lead: { role: "lead" }, worker: { role: "worker" }, extra: { role: "worker" } } },
        },
        removing: [],
        addingBack: [],
      },
      { bindings, context: { ...at(6000), newId: () => next }, removing: new Map(), addingBack: new Map() },
    );
  const [fresh] = made(apply("new-id"));
  if (!fresh) throw new Error("Expected an apply");
  const next = { ...fresh, streamVersion: 5, sequence: 5, recordedAt: prior.recordedAt };
  expect(Topology.fromEvents([...history, next]).version).toBe(5);
  const reused = {
    ...next,
    payload: {
      ...next.payload,
      positions: next.payload.positions.map((entry) => (entry.id === "new-id" ? { ...entry, id } : entry)),
    },
  };
  const parsed = parseEvent(Topology, reused);
  expect
    .soft(() => Topology.fromEvents([...history, parsed]))
    .toThrow(/adds tools\/extra under an id an earlier version gave/);
  expect(() => apply(id)).toThrow(/an id an earlier version or key holds/);
});

// Pin the grouped shape the schema accepts and the
// store appends. The base v7 fixture separately pins an apply without groups.
it("reopens a stored apply keeping one group and retiring another", async () => {
  const world = topologyWorld();
  try {
    const change = {
      ...kept,
      grants: grantSet(plain),
      document: { ...plain, groups: [pool] },
      groups: [{ key: pool.key, ceiling: pool.up_to }],
      groupsRetired: [{ key: team.key, drained: ["draining"], terminated: ["ending"] }],
    };
    const prefix = [event(initial, 6), event(added)];
    const parsed = parseEvent(Topology, { ...event(kept), commandId: command("keep-pool"), payload: change });
    await world.record([...prefix, parsed], prior.occurredAt);
    const written = (await world.log()).at(-1);
    if (written === undefined) throw new Error("Expected a stored apply");
    const fixture = eventFixture(written, "groups");
    expect(fixture).toStrictEqual(written);
    const reopened = topologyWorld();
    try {
      await reopened.record([...prefix, fixture], fixture.recordedAt);
      expect((await reopened.log()).at(-1)).toStrictEqual(fixture);
      expect((await reopened.load(plain.topology)).model.at(3)).toStrictEqual(change);
    } finally {
      reopened.dispose();
    }
  } finally {
    world.dispose();
  }
});

it("keeps or retires a group's own id but never reuses a numbered position's id", () => {
  const document = made(
    normaliseTopology({
      topology: "build",
      teams: { tools: { lead: { role: "lead" }, worker: { role: "worker" }, extra: { role: "worker" } } },
    }),
  );
  const extra = { key: "tools/extra", id: "old-id" };
  const before = { ...initial, document, positions: [extra, ...positions], added: [extra.key, ...keys] };
  const prefix = [
    parseEvent(Topology, { ...event(initial, 6), payload: before }),
    parseEvent(Topology, { ...event(added), payload: { ...added, retired: [extra] } }),
  ];
  const keep = (id: string) => parseEvent(Topology, event({ ...kept, kept: [...keys, { key: open.key, id }] }));
  const retire = (drained: string[], terminated: string[], key = pool.key) =>
    parseEvent(
      Topology,
      event({
        ...removed,
        groupsRetired: [pool.key, team.key].map((group) => ({
          key: group,
          drained: group === key ? drained : [],
          terminated: group === key ? terminated : [],
        })),
      }),
    );
  const history = [...prefix, keep(open.id)];
  const again = parseEvent(Topology, event({ ...kept, version: 4, kept: [...keys, open] }));
  expect(Topology.fromEvents([...history, again]).version).toBe(4);
  expect(Topology.fromEvents([...history, retire([open.id], ["joined-later"])]).version).toBe(4);
  expect.soft(() => Topology.fromEvents([...prefix, keep(extra.id)])).toThrow(/reuses/);
  expect.soft(() => Topology.fromEvents([...history, retire([extra.id], [])])).toThrow(/reuses/);
  expect.soft(() => Topology.fromEvents([...history, retire([open.id], [extra.id])])).toThrow(/reuses/);
  expect.soft(() => Topology.fromEvents([...history, retire([open.id], [], team.key)])).toThrow(/reuses/);
  const renamed = parseEvent(Topology, event({ ...kept, version: 4, kept: [...keys, { ...other, id: open.id }] }));
  expect(() => Topology.fromEvents([...history, renamed])).toThrow(/reuses/);
});

it("applies a group without making positions and grants its role on the first charter", async () => {
  const world = topologyWorld();
  const apply = (baseVersion: number, entries: Record<string, unknown>) =>
    world.when(
      {
        commandId: command(`apply-${baseVersion}`),
        topology: plain.topology,
        baseVersion,
        appliedBy: { kind: "person", id: "owner" },
        document: { topology: "build", teams: { tools: { lead: { role: "lead" }, ...entries } } },
      },
      at(5000 + baseVersion),
    );
  try {
    const first = made(await apply(0, { pool: { role: "worker", up_to: 2 } }));
    expect(first.filter(({ type }) => type === "PositionCreated")).toHaveLength(1);
    expect(first[0]).toMatchObject({
      v: 7,
      payload: { groups: [groups[0]], groupsRetired: [], positions: [{ key: "tools/lead" }] },
    });
    const applied = (await world.load(plain.topology)).model.at(1);
    const lead = applied?.document.positions[0];
    if (!applied || !lead) throw new Error("Missing lead");
    expect(applied.document.groups).toEqual([pool]);
    expect(applied.grants.some(({ holder }) => holder.role === "worker")).toBe(true);
    expect(buildCharter(applied, lead).mayDirect).toContainEqual({ role: "worker", team: "tools" });
    expect(made(await apply(1, { pool: { role: "lead", up_to: 1 } }))[0]).toMatchObject({
      v: 7,
      payload: { groups: [{ key: pool.key, ceiling: 1 }] },
    });
    expect(made(await apply(2, {}))[0]).toMatchObject({
      v: 7,
      payload: { groups: [], groupsRetired: [{ key: pool.key, drained: [], terminated: [] }] },
    });
    expect((await world.load(plain.topology)).model.at(3)?.document).not.toHaveProperty("groups");
  } finally {
    world.dispose();
  }
});

it("checks ceilings, count conflicts, key collisions and the total capacity before applying", () => {
  const parse = (entries: Record<string, unknown>) =>
    normaliseTopology({ topology: "build", teams: { tools: entries } });
  for (const up_to of [0, 101, 1.5, "2", null]) expect(parse({ pool: { role: "worker", up_to } }).ok).toBe(false);
  expect(parse({ pool: { role: "worker", up_to: 2, count: 1 } }).ok).toBe(false);
  expect(parse({ pool: { role: "worker", count: 2 }, "pool-1": { role: "worker", up_to: 1 } }).ok).toBe(false);
  const full = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`g${i}`, { role: "worker", up_to: 100 }]));
  expect(parse(full).ok).toBe(true);
  expect(parse({ ...full, lead: { role: "lead" } }).ok).toBe(false);
  expect(made(parse({ team: { role: "worker", up_to: 2 }, pool: { role: "worker", up_to: 2 } }))).toMatchObject({
    positions: [],
    groups: documentGroups,
  });
});

it("refuses changing the role of a group with a recorded open position", () => {
  const model = Topology.fromEvents([
    parseEvent(Topology, event(initial, 6)),
    parseEvent(Topology, event(added)),
    parseEvent(Topology, event(kept)),
  ]);
  const bindings = RoleBindings.fromEvents([
    { ...firstOwnerBound("owner"), v: 2, streamVersion: 1, sequence: 1, recordedAt: prior.recordedAt },
  ]);
  expect(
    model.apply(
      {
        commandId: command("change"),
        topology: plain.topology,
        baseVersion: 3,
        appliedBy: { kind: "person", id: "owner" },
        document: {
          topology: "build",
          teams: {
            tools: {
              lead: { role: "lead" },
              worker: { role: "worker" },
              pool: { role: "lead", up_to: 2 },
              team: { role: "worker", up_to: 2 },
            },
          },
        },
        removing: [],
        addingBack: [],
      },
      { bindings, context: at(6000), removing: new Map(), addingBack: new Map() },
    ),
  ).toEqual({ ok: false, error: { code: "group_role_changed", key: pool.key } });
});

it("never reopens a kept id after a gap or retirement", () => {
  const prefix = [
    parseEvent(Topology, event(initial, 6)),
    parseEvent(Topology, event(added)),
    parseEvent(Topology, event(kept)),
  ];
  const later = (version: number) => parseEvent(Topology, event({ ...kept, version }));
  const gap = (version: number) => parseEvent(Topology, event({ ...added, version }));
  expect(() => Topology.fromEvents([...prefix, gap(4), later(5)])).toThrow(/reuses/);
  expect(() => Topology.fromEvents([...prefix, parseEvent(Topology, event(removed)), gap(5), later(6)])).toThrow(
    /reuses/,
  );
});
