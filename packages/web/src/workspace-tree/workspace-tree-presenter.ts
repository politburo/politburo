import { type TreePosition, type TreeTopology, visibleLine, type WorkspaceTree } from "@politburo/core";
import type { Branch, Row, TreeModel, TreeSend } from "../design-system/workspace-tree.tsx";
import type { BrowserConversation } from "../inbox/conversation.ts";
import { addressColour, presentExchange } from "../inbox/exchange-presenter.ts";
import { inboxPath } from "../inbox/query.ts";
import { type TreeQuery, treePath, withMePath } from "./query.ts";

export type TreeView = TreeQuery & {
  send?: TreeSend | undefined;
  tree: WorkspaceTree & { conversation?: BrowserConversation };
  person: string;
  workspace: string;
};
function time(value: number) {
  return new Date(value)
    .toISOString()
    .replace("T", " ")
    .replace(/\.\d+Z$/, " UTC");
}
function spanOf(delta: number) {
  const seconds = Math.max(0, Math.floor(delta / 1000));
  return seconds < 60
    ? `${seconds} s`
    : seconds < 3600
      ? `${Math.floor(seconds / 60)} min`
      : seconds < 86400
        ? `${Math.floor(seconds / 3600)} h`
        : `${Math.floor(seconds / 86400)} d`;
}
function elapsed(at: number, heard: number): string {
  return `${spanOf(at - heard)} ago`;
}
function factTime(at: number, value: number | undefined, deadline = false) {
  if (value === undefined) return undefined;
  const span = spanOf(deadline ? Math.abs(at - value) : at - value);
  return {
    iso: new Date(value).toISOString(),
    exact: time(value),
    span,
    label: deadline && value > at ? `in ${span}` : `${span} ago`,
  };
}
const scopes = {
  team: "this team",
  subtree: "this team and its subteams",
  topology: "this topology",
  parent: "the parent team",
};
const reasons = { lapse: "Listening lapsed", unread_without_listener: "Unread without a listener" };
function warning(p: TreePosition, at: number) {
  if (!p.reason) return undefined;
  if (p.reason === "lapse") return "Lapsed";
  if (p.waitingSince === undefined) return "Waiting";
  const minutes = Math.max(0, Math.floor((at - p.waitingSince) / 60000));
  if (minutes >= 1440) return `${Math.floor(minutes / 1440)}d`;
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h`;
  return minutes ? `${minutes}m` : "<1m";
}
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
    ...(p.lastHeardAt === undefined ? {} : { heardAgo: elapsed(view.tree.at, p.lastHeardAt) }),
    id: p.id,
    href: treePath(view.workspace, p.id),
    thread: withMePath(view.workspace, { topology: t.name, position: p.id }),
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
    warning: warning(p, view.tree.at),
    reason: p.reason ? reasons[p.reason] : undefined,
    listening: p.listening ? "Listening" : "Not listening",
    presence: p.present ? "Present" : "Not present",
    generation: p.generation,
    unread: p.unread,
    unfinished: p.takenUnfinished,
    asked: factTime(view.tree.at, p.state === "retired" ? undefined : p.lastAskedAt),
    heard: factTime(view.tree.at, p.state === "retired" ? undefined : p.lastHeardAt),
    drain: factTime(view.tree.at, p.drainEndsBy, true),
    waiting: factTime(view.tree.at, p.waitingSince),
    retired: p.retiredIn !== undefined,
    selected: p.id === view.selection,
    held: p.generation !== undefined && p.state !== "retired" && p.state !== "vacant",
  };
}
function alerts(rows: readonly Row[]) {
  return rows.filter((r) => r.reason);
}
function topology(view: TreeView, t: TreeTopology): Branch {
  const root: Branch = {
    id: t.name,
    thread: withMePath(view.workspace, { topology: t.name }),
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
      thread: withMePath(view.workspace, { topology: t.name, team: { path: team.path, descendants: false } }),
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
  function collect(branch: Branch): Row[] {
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
function thread(view: TreeView, selected: Row | undefined): TreeModel["thread"] {
  const { workspace, tree, scope, before } = view;
  const conversation = tree.conversation;
  if (!scope || !conversation || (scope.position && !selected)) return undefined;
  const { entries, older, searchedThrough } = conversation;
  if (!entries.length && older && searchedThrough === undefined) throw new Error("Missing search time");
  const { team, topology } = scope;
  const label = selected?.path ?? (team ? `${topology} / ${team.path}` : (topology ?? workspace));
  const subject = selected ? "this position" : team ? "this team" : topology ? "this topology" : "this workspace";
  const today = new Date(tree.at).toISOString().slice(0, 10);
  return {
    ...(view.send &&
    selected &&
    !before &&
    (!selected.retired ||
      view.send.form?.readOnly ||
      view.send.form?.state === "pending" ||
      (!view.send.form && (view.send.recovery || view.send.unconfirmed)))
      ? { send: { ...view.send, numbered: view.address === "position", closed: tree.closedAt !== undefined } }
      : {}),
    title: visibleLine(label),
    branch: team ? `${topology}/${team.path}` : (topology ?? ""),
    toggle: team
      ? {
          included: team.descendants,
          href: withMePath(workspace, { ...scope, team: { ...team, descendants: !team.descendants } }),
        }
      : undefined,
    older: older && withMePath(workspace, scope, older),
    latest: before && withMePath(workspace, scope),
    empty: entries.length
      ? undefined
      : older
        ? `None of the messages searched so far were with ${subject}. Searched back to ${searchedThrough === undefined ? "" : time(searchedThrough)}.`
        : before
          ? `No older messages with ${subject}.`
          : `No messages with ${subject}.`,
    messages: entries.map((entry) => {
      const peer = entry.direction === "incoming" ? entry.sender : entry.to;
      const colour =
        selected?.held &&
        entry.topology === topology &&
        (peer.kind === "session" || peer.kind === "position") &&
        peer.position === selected.id
          ? selected.colour
          : addressColour(entry, entries);
      return {
        ...presentExchange(entry, visibleLine(`${workspace} / ${entry.topology}`), today),
        ...(colour ? { addressColour: colour } : {}),
      };
    }),
  };
}
export function presentTree(view: TreeView): TreeModel {
  const { tree, workspace, selection } = view;
  let selected: Row | undefined;
  for (const t of tree.topologies) {
    const found = t.positions.find((p) => p.id === selection);
    if (found) selected = position(view, t, found);
  }
  const conversation = thread(view, selected);
  // Back is usable before the controller starts, including on Older pages.
  const anchor = selected
    ? `position-${selected.id}`
    : conversation?.branch
      ? `scope-${conversation.branch}`
      : "workspace-history";
  return {
    detailsPage: !!selection && !view.scope,
    thread: conversation,
    all: withMePath(workspace, {}),
    person: visibleLine(view.person),
    workspace: visibleLine(workspace),
    at: new Date(tree.at).toISOString(),
    closed: tree.closedAt === undefined ? undefined : time(tree.closedAt),
    inbox: inboxPath({ workspace, before: new Map() }),
    back: conversation ? `${treePath(workspace)}#${anchor}` : treePath(workspace),
    refresh:
      conversation && view.scope
        ? withMePath(workspace, view.scope, view.before) + (view.address ? "&address=position" : "")
        : treePath(workspace, selected?.id),
    missing:
      selection && !selected
        ? "Position no longer available"
        : view.scope && !conversation
          ? "Conversation no longer available"
          : undefined,
    selected,
    branches: tree.topologies.map((t) => topology(view, t)),
  };
}
