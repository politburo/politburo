import {
  deliveryId,
  instant,
  messageId,
  normaliseTopology,
  parsePositionKey,
  positionId,
  type TreePosition,
  type WorkspaceTree,
} from "@politburo/core";
import type { BrowserConversation, BrowserEntry } from "../inbox/conversation.ts";
import type { TreeQuery } from "../workspace-tree/query.ts";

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
  ...(p.name === "proofreader"
    ? { reason: "unread_without_listener" as const, waitingSince: checked(instant(at - 3600000)) }
    : {}),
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
    waitingSince: checked(instant(at - 86400000)),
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

export function sampleSendTree(example?: string): WorkspaceTree {
  if (example !== "vacant" && example !== "earlier") return sampleTree;
  return {
    ...sampleTree,
    topologies: sampleTree.topologies.map((t) => ({
      ...t,
      positions: t.positions.map((row): TreePosition => {
        if (row.id !== "proofreader") return row;
        if (example === "earlier") return { ...row, generation: 2 };
        const { generation: _generation, lastHeardAt: _heard, ...vacant } = row;
        return { ...vacant, state: "vacant" };
      }),
    })),
  };
}

export function sampleHistory({ scope, before }: TreeQuery, example?: string): BrowserConversation | undefined {
  if (!scope || (scope.topology && scope.topology !== document.topology)) return undefined;
  const base = { admissionTopology: document.topology };
  const older = { scope: "e".repeat(64), incoming: 9, outgoing: 6 };
  const team = scope.team;
  if (team && !document.teams.some((t) => t.path === team.path)) return undefined;
  const peer = positions.find((p) => p.id === (scope.position ?? "proofreader"));
  if (!peer) return undefined;
  if (team && team.path !== "editorial") return { ...base, entries: [] };
  if (team && !team.descendants && !before)
    return { ...base, entries: [], older, searchedThrough: checked(instant(at - 7200000)) };
  const target = team?.descendants ? positions.find((p) => p.id === "press") : peer;
  if (!target) throw new Error("Missing sample position");
  const position = target.id;
  const key = target.key;
  const topology = document.topology;
  const recipient = { kind: "session" as const, position, generation: 1 };
  const message = checked(messageId("answer"));
  const body = "The proof is ready. Should we use the smaller cover?";
  const incoming: BrowserEntry = {
    direction: "incoming",
    key,
    topology,
    sequence: 9,
    sender: { kind: "position", position, generation: 1 },
    recipient: { kind: "person", person: "viewer", role: "owner" },
    delivery: checked(deliveryId("proof")),
    message: checked(messageId("proof")),
    body,
    bodyBytes: body.length,
    state: "created",
    kind: "inform",
    otherRecipients: 0,
    createdAt: checked(instant(at - (before ? 9000000 : 1800000))),
  };
  const answer: BrowserEntry = {
    direction: "outgoing",
    key,
    topology,
    sequence: 10,
    sender: { kind: "person", person: "viewer" },
    to: recipient,
    kind: "inform",
    body: "Yes, use the smaller cover.",
    message,
    createdAt: checked(instant(at - 900000)),
    deliveries: [
      {
        recipient,
        key,
        delivery: checked(deliveryId("answer")),
        message,
        cursor: 10,
        kind: "inform",
        state: "receipt_acked",
      },
    ],
  };
  const entries = before ? [incoming] : [incoming, answer];
  if (example === "sent" || example === "waiting") {
    const sent = checked(messageId("cover"));
    entries.push({
      ...answer,
      sequence: 11,
      message: sent,
      body: "Please check the new cover.",
      createdAt: at,
      deliveries: [
        {
          recipient,
          key,
          delivery: checked(deliveryId("cover")),
          message: sent,
          cursor: 11,
          kind: "inform",
          state: "created",
        },
      ],
    });
  }
  return { ...base, entries };
}
