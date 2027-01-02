import {
  type ConversationCursor,
  type ConversationRead,
  parseTeamPath,
  positionId,
  topologyName,
} from "@politburo/core";
import { historyValue, readHistory } from "../inbox/query.ts";

export function treePath(workspace: string, position?: string): string {
  const params = new URLSearchParams({ workspace });
  if (position) params.set("position", position);
  return `/workspaces/tree?${params}`;
}

export type TreeScope = Pick<ConversationRead, "position" | "team" | "topology">;
export type TreeQuery = {
  selection: string | undefined;
  scope?: TreeScope;
  address?: "position";
  before?: ConversationCursor;
};

function threadParams(workspace: string, scope: TreeScope, before?: ConversationCursor) {
  const params = new URLSearchParams({ workspace, with: "me" });
  if (scope.topology) params.set("topology", scope.topology);
  if (scope.position) params.set("position", scope.position);
  if (scope.team) {
    params.set("team", scope.team.path);
    if (scope.team.descendants) params.set("subteams", "1");
  }
  if (before) params.set("history", historyValue(before));
  return params;
}

export function withMePath(workspace: string, scope: TreeScope, before?: ConversationCursor): string {
  return `/workspaces/tree?${threadParams(workspace, scope, before)}`;
}

export function readTreeQuery(params: URLSearchParams): TreeQuery | undefined {
  const workspace = params.get("workspace");
  if (!workspace || params.size !== new Set(params.keys()).size) return undefined;
  const selection = params.get("position") ?? undefined;
  const position = selection === undefined ? undefined : positionId(selection);
  if (position && !position.ok) return undefined;
  if (!params.has("with")) return params.size === (position ? 2 : 1) ? { selection } : undefined;
  const topology = params.has("topology") ? topologyName(params.get("topology") ?? "") : undefined;
  const team = params.has("team") ? parseTeamPath(params.get("team") ?? "") : undefined;
  if ((team && !team.ok) || (topology && !topology.ok) || (team && position) || ((position || team) && !topology))
    return undefined;
  const scope: TreeScope = {
    ...(topology ? { topology: topology.value } : {}),
    ...(position ? { position: position.value } : {}),
    ...(team ? { team: { path: team.value, descendants: params.has("subteams") } } : {}),
  };
  const before = readHistory(params);
  const expected = threadParams(workspace, scope, before);
  const numbered = position && !before && params.get("address") === "position";
  if (numbered) expected.set("address", "position");
  if (params.size !== expected.size || !Array.from(expected).every(([k, v]) => params.get(k) === v)) return undefined;
  return { selection, scope, ...(numbered ? { address: "position" as const } : {}), ...(before ? { before } : {}) };
}
