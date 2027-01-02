import {
  instant,
  normaliseTopology,
  parsePositionKey,
  positionId,
  type TreePosition,
  type WorkspaceTree,
} from "@politburo/core";

function checked<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (!result.ok) throw new Error("Invalid tree sample");
  return result.value;
}
const at = checked(instant(Date.UTC(2027, 0, 2, 14, 30)));
const document = checked(
  normaliseTopology({
    topology: "publishing",
    teams: {
      editorial: {
        desk: { role: "lead" },
        proofreader: { role: "worker" },
        teams: { printing: { press: { role: "worker" }, cover: { role: "worker" } } },
      },
      studio: { [`production-${"layout".repeat(8)}-desk`]: { role: "worker", count: 40 } },
      review: { editors: { role: "worker", up_to: 3 }, readers: { role: "worker", up_to: 5 } },
    },
  }),
);
const [editors, readers] = document.groups ?? [];
const lead = document.positions.find((p) => p.name === "desk");
if (!editors || !readers || !lead) throw new Error("Missing example groups");
const positions: TreePosition[] = document.positions.map((p) => ({
  ...p,
  id: checked(positionId(p.team === "studio" ? `desk-${p.key.split("-").at(-1)}` : p.name)),
  state: "bound",
  generation: 1,
  present: p.name !== "proofreader",
  listening: p.name === "desk",
  unread: p.name === "proofreader" ? 2 : 0,
  unattended: p.name === "proofreader",
  ...(p.name === "proofreader" ? { reason: "unread_without_listener" as const } : {}),
  lastHeardAt: checked(instant(at - (p.name === "proofreader" ? 3600000 : 120000))),
  ...(p.name === "desk" ? { lastAskedAt: checked(instant(at - 300000)) } : {}),
}));
positions.push({
  id: checked(positionId("outgoing")),
  team: editors.team,
  role: lead.role,
  key: checked(parsePositionKey("review/outgoing")),
  state: "draining",
  lastHeardAt: checked(instant(at - 10000)),
  generation: 1,
  drainEndsBy: checked(instant(at + 300000)),
  present: true,
  listening: false,
  unread: 0,
  unattended: false,
});
for (const name of ["plum", "fig"]) {
  positions.push({
    id: checked(positionId(name)),
    group: editors.key,
    team: editors.team,
    role: editors.role,
    key: checked(parsePositionKey(`${editors.key}.${name}`)),
    generation: 1,
    present: true,
    listening: name === "plum",
    lastHeardAt: checked(instant(at - 10000)),
    lastAskedAt: checked(instant(at - (name === "plum" ? 30000 : 5400000))),
    state: "bound",
    unread: 0,
    unattended: name === "fig",
    ...(name === "fig" ? { reason: "lapse" as const } : {}),
  });
}
for (const name of ["proofreader", "typesetter"])
  positions.push({
    id: checked(positionId(`former-${name}`)),
    team: editors.team,
    role: editors.role,
    key: checked(parsePositionKey(`review/${name}`)),
    state: "retired",
    retiredIn: 3,
    unread: 1,
    takenUnfinished: 2,
    unattended: true,
    reason: "unread_without_listener",
    present: false,
    listening: false,
  });
export const sampleTree: WorkspaceTree = {
  at,
  topologies: [
    {
      ...document,
      name: document.topology,
      positions,
      groups: [
        { ...editors, occupied: 2, ceiling: 3 },
        { ...readers, occupied: 0, ceiling: 5 },
      ],
    },
  ],
};
