import { type TreePosition, type TreeTopology, visibleLine, type WorkspaceTree } from "@politburo/core";
import type { Branch, Row, TreeModel } from "../design-system/workspace-tree.tsx";
import { inboxPath } from "../inbox/query.ts";
import { treePath } from "./query.ts";

export type TreeView = { tree: WorkspaceTree; workspace: string; selection: string | undefined };
function time(value: number) {
  return new Date(value)
    .toISOString()
    .replace("T", " ")
    .replace(/\.\d+Z$/, " UTC");
}
const scopes = {
  team: "this team",
  subtree: "this team and its subteams",
  topology: "this topology",
  parent: "the parent team",
};
const reasons = { lapse: "Listening lapsed", unread_without_listener: "Unread without a listener" };
function position(view: TreeView, t: TreeTopology, p: TreePosition): Row {
  const index = t.roles.findIndex((role) => role.name === p.role);
  const role = t.roles[index];
  const name = p.key.slice((p.group ?? p.team).length + 1);
  const state =
    p.state === "retired"
      ? `Retired in version ${p.retiredIn}`
      : p.state === "vacant"
        ? "Nobody bound"
        : p.state === "draining"
          ? "Draining"
          : p.lastAskedAt === undefined && p.lastHeardAt === undefined
            ? "Just joined"
            : "Bound";
  return {
    id: p.id,
    href: treePath(view.workspace, p.id),
    name: visibleLine(name),
    parent: visibleLine(`${t.name} / ${p.group ?? p.team}`),
    path: visibleLine(`${t.name} / ${p.key}`),
    role: visibleLine(p.role),
    colour: index < 0 ? 0 : 1 + (index % 8),
    state,
    grants:
      p.state === "retired" || p.state === "draining"
        ? []
        : (role?.grants
            .filter((g) => g.may === "direct")
            .map((g) => visibleLine(`↑ May direct ${g.to?.join(", ") ?? "all roles"} in ${scopes[g.over]}`)) ?? []),
    reason: p.reason ? reasons[p.reason] : undefined,
    listening: p.listening ? "Listening" : "Not listening",
    presence: p.present ? "Present" : "Not present",
    generation: p.generation,
    unread: p.unread,
    unfinished: p.takenUnfinished,
    asked: p.state === "retired" ? "Unavailable" : p.lastAskedAt === undefined ? "Never asked" : time(p.lastAskedAt),
    heard: p.state === "retired" ? "Unavailable" : p.lastHeardAt === undefined ? "Never heard" : time(p.lastHeardAt),
    drain: p.drainEndsBy === undefined ? undefined : time(p.drainEndsBy),
    retired: p.retiredIn !== undefined,
    selected: p.id === view.selection,
  };
}
function alerts(rows: readonly Row[]) {
  return rows.flatMap((r) => (r.reason ? [`${r.path} · ${r.reason}`] : []));
}
function topology(view: TreeView, t: TreeTopology): Branch {
  const root: Branch = {
    id: t.name,
    name: visibleLine(t.name),
    groups: [],
    rows: [],
    children: [],
    alerts: [],
    retired: false,
  };
  const teams = new Map<string, Branch>();
  for (const team of t.teams) {
    const branch: Branch = {
      id: `${t.name}/${team.path}`,
      name: visibleLine(team.path.slice(team.path.lastIndexOf("/") + 1)),
      groups: [],
      rows: [],
      children: [],
      alerts: [],
      retired: false,
    };
    teams.set(team.path, branch);
    const parent = team.parent ? teams.get(team.parent) : root;
    if (!parent) throw new Error("Missing parent team");
    parent.children.push(branch);
  }
  const groups = new Map<string, Row[]>();
  for (const g of t.groups) {
    const rows: Row[] = [];
    groups.set(g.key, rows);
    teams.get(g.team)?.groups.push({
      name: visibleLine(g.key.slice(g.team.length + 1)),
      role: visibleLine(g.role),
      occupied: g.occupied,
      ceiling: g.ceiling,
      rows,
    });
  }
  const retired: Row[] = [];
  for (const p of t.positions) {
    const rows = p.state === "retired" ? retired : p.group ? groups.get(p.group) : teams.get(p.team)?.rows;
    // An apply can remove a team before its last session finishes draining.
    // Keep that position under the topology with its original path.
    const row = position(view, t, p);
    if (rows) rows.push(row);
    else root.rows.push({ ...row, name: visibleLine(p.key) });
  }
  if (retired.length)
    root.children.push({
      id: `${t.name}:retired`,
      name: `Retired positions (${retired.length})`,
      groups: [],
      rows: retired,
      children: [],
      alerts: [],
      retired: true,
    });
  function collect(branch: Branch): string[] {
    branch.alerts = [
      ...alerts(branch.rows),
      ...branch.groups.flatMap((g) => alerts(g.rows)),
      ...branch.children.flatMap(collect),
    ];
    return branch.alerts;
  }
  collect(root);
  return root;
}
export function presentTree(view: TreeView): TreeModel {
  const { tree, workspace, selection } = view;
  let selected: Row | undefined;
  for (const t of tree.topologies) {
    const found = t.positions.find((p) => p.id === selection);
    if (found) selected = position(view, t, found);
  }
  return {
    workspace: visibleLine(workspace),
    at: time(tree.at),
    closed: tree.closedAt === undefined ? undefined : time(tree.closedAt),
    inbox: inboxPath({ workspace, before: new Map() }),
    back: treePath(workspace),
    refresh: treePath(workspace, selected?.id),
    missing: Boolean(selection && !selected),
    selected,
    branches: tree.topologies.map((t) => topology(view, t)),
  };
}
