import { lastEvent } from "../event-store/event-store.ts";
import type { Host } from "../host/host.ts";
import { pageMail } from "../inbox/inbox.ts";
import { type Listening, listeningOf, type Presence, pageContacts, presenceOf } from "../last-heard/last-heard.ts";
import { personActions } from "../message/message.ts";
import type { MessageKind } from "../message-kind/message-kind.ts";
import { load, parseEvent } from "../model/model.ts";
import { Position } from "../position/position.ts";
import { type PositionListEntry, treePositionPage } from "../position-list/position-list.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import type { Instant } from "../time/time.ts";
import { Topology } from "../topology/topology.ts";
import { type GroupDocument, storedTopologyName } from "../topology-document/topology-document.ts";
import { type GroupKey, parseGroupKey, type TopologyName } from "../topology-document/topology-names.ts";
import { type MailAttentionReason, mailAttention } from "../unattended/unattended.ts";
import { readWorkspaceClosed } from "../workspace-closing/workspace-closed-index.ts";

export type TreePosition = Pick<
  PositionListEntry,
  "key" | "team" | "role" | "generation" | "drainingSince" | "drainEndsBy" | "retiredIn"
> &
  Presence &
  Listening & {
    readonly id: PositionListEntry["position"];
    readonly state: "vacant" | "bound" | "draining" | "retired";
    readonly group?: GroupKey;
    readonly unread: number;
    readonly waitingSince?: Instant;
    readonly takenUnfinished?: number;
    readonly unattended: boolean;
    readonly reason?: MailAttentionReason;
  };
export type TreeTopology = Pick<GroupDocument, "teams" | "roles"> & {
  readonly name: TopologyName;
  readonly groups: readonly {
    readonly key: GroupKey;
    readonly team: TreePosition["team"];
    readonly role: TreePosition["role"];
    readonly ceiling: number;
    readonly occupied: number;
  }[];
  readonly positions: readonly TreePosition[];
};
/** A session never falls back to its position. Only an explicit position can wait for a later holder. */
export type TreeSelection = {
  readonly topology: string;
  readonly to:
    | { readonly kind: "position"; readonly position: string }
    | { readonly kind: "session"; readonly position: string; readonly generation: number };
};
export type WorkspaceTree = {
  readonly target?: TreeSelection & { readonly actions: readonly MessageKind[] };
  readonly at: Instant;
  readonly closedAt?: Instant;
  readonly topologies: readonly TreeTopology[];
};

/** No workspace data, including closure, is disclosed without a current grant. */
export function workspaceTree(
  host: Pick<Host, "storage">,
  request: { readonly person: string; readonly now: Instant; readonly selection?: TreeSelection },
): Promise<WorkspaceTree | undefined> {
  const { person, now, selection } = request;
  return host.storage.transaction(async (tx) => {
    const streams = await tx.query("SELECT DISTINCT stream_id FROM events WHERE stream_kind = ? ORDER BY stream_id", [
      RoleBindings.streamKind,
    ]);
    const topologies: TreeTopology[] = [];
    let target: WorkspaceTree["target"];
    for (const row of streams) {
      const name = storedTopologyName.parse(row.stream_id);
      const { model } = await load(tx, RoleBindings, name);
      if (!model.mayManage(person)) continue;
      const tree = await readTopology(tx, name, now);
      topologies.push(tree);
      if (selection?.topology === name) target = await selectedTarget(tx, tree, model, person, selection.to);
    }
    if (!topologies.length) return undefined;
    return { at: now, ...(await readWorkspaceClosed(tx)), topologies, ...(target ? { target } : {}) };
  });
}

async function selectedTarget(
  tx: StorageTransaction,
  tree: TreeTopology,
  bindings: RoleBindings,
  person: string,
  choice: TreeSelection["to"],
): Promise<WorkspaceTree["target"]> {
  const row = tree.positions.find((entry) => entry.id === choice.position);
  if (!row || row.state === "retired") return;
  if (choice.kind !== "session" && choice.kind !== "position") return;
  if (choice.kind === "position" && row.group !== undefined) return;
  if (choice.kind === "session" && choice.generation !== row.generation) return;
  const to =
    choice.kind === "session"
      ? { kind: "session" as const, position: row.id, generation: choice.generation }
      : { kind: "position" as const, position: row.id };
  const { model: topology } = await load(tx, Topology, tree.name);
  const { model: position } = await load(tx, Position, row.id);
  const actions = personActions(
    { topology, bindings, positions: new Map([[row.id, position]]) },
    person,
    tree.name,
    to,
  );
  return actions.length ? { topology: tree.name, to, actions } : undefined;
}

async function readTopology(tx: StorageTransaction, name: TopologyName, now: Instant): Promise<TreeTopology> {
  const latest = await lastEvent(tx, Topology.stream(name));
  if (!latest) throw new Error("Role bindings without an applied topology");
  const document: GroupDocument = parseEvent(Topology, latest).payload.document;
  const positions: TreePosition[] = [];
  const occupied = new Map<GroupKey, number>();
  let after = 0;
  for (;;) {
    const page = await treePositionPage(tx, name, after);
    if (!page.entries.length) break;
    const contacts = await pageContacts(
      tx,
      page.entries
        .filter((entry) => entry.generation !== undefined && entry.retiredIn === undefined)
        .map((entry) => entry.position),
    );
    const mail = await pageMail(tx, page.entries, now);
    for (const entry of page.entries) {
      const { position: id, key, team, role, generation, drainingSince, drainEndsBy, retiredIn, lapse } = entry;
      const heard = retiredIn === undefined ? contacts.get(id) : undefined;
      const listening = listeningOf({ generation, heard, now });
      const counts = mail.get(id);
      const unread = counts?.unread ?? { kind: "none" };
      const attention = mailAttention({ lapse, unread, listening, now });
      const group = groupOf(key);
      if (group !== undefined && retiredIn === undefined) occupied.set(group, (occupied.get(group) ?? 0) + 1);
      positions.push({
        id,
        key,
        team,
        role,
        state:
          retiredIn !== undefined
            ? "retired"
            : drainingSince !== undefined
              ? "draining"
              : generation === undefined
                ? "vacant"
                : "bound",
        ...(generation === undefined ? {} : { generation }),
        ...(group === undefined ? {} : { group }),
        ...(drainingSince === undefined ? {} : { drainingSince }),
        ...(drainEndsBy === undefined ? {} : { drainEndsBy }),
        ...(retiredIn === undefined
          ? {}
          : { retiredIn, takenUnfinished: group === undefined ? (counts?.taken ?? 0) : 0 }),
        ...presenceOf({ generation, heard, now }),
        ...listening,
        unread: unread.kind === "none" ? 0 : unread.count,
        ...attention,
        ...(attention.unattended && attention.reason === "unread_without_listener" && unread.kind !== "none"
          ? { waitingSince: unread.oldestAt }
          : {}),
      });
    }
    if (!page.more) break;
    after = page.next;
  }
  const groups = (document.groups ?? []).map(({ key, team, role, up_to }) => ({
    key,
    team,
    role,
    ceiling: up_to,
    occupied: occupied.get(key) ?? 0,
  }));
  return { name, teams: document.teams, roles: document.roles, groups, positions };
}

function groupOf(key: TreePosition["key"]): GroupKey | undefined {
  const dot = key.indexOf(".");
  if (dot === -1) return undefined;
  const group = parseGroupKey(key.slice(0, dot));
  if (!group.ok) throw new Error("Invalid group position key");
  return group.value;
}
