import {
  type ConversationCursor,
  instant,
  type PersonalCursor,
  type PersonalInboxRead,
  type TopologyName,
  topologyName,
} from "@politburo/core";
import type { Boundaries } from "./combined.ts";

// An unsegmented Older link keeps the combined scope that signed its cursors.
export type Scope = Pick<PersonalInboxRead, "segment"> & {
  readonly combined?: true;
  readonly workspace?: string;
  readonly topology?: TopologyName;
  readonly before: Boundaries;
};
export function readScope(params: URLSearchParams): Scope | undefined {
  const segments = params.getAll("segment");
  if (params.getAll("workspace").length > 1 || params.getAll("topology").length > 1) return undefined;
  const combined = params.getAll("combined");
  if (combined.length && (combined.length !== 1 || combined[0] !== "1" || segments.length || params.has("before")))
    return undefined;
  const segment = segments[0] ?? (params.has("before") || combined.length ? undefined : "open");
  if (segments.length > 1 || (segment !== undefined && segment !== "open" && segment !== "done")) return undefined;
  const workspace = params.get("workspace");
  const topology = params.get("topology");
  const parsed = topology ? topologyName(topology) : undefined;
  if (parsed && !parsed.ok) return undefined;
  const before = new Map<string, PersonalCursor>();
  for (const value of params.getAll("before")) {
    const parts = /^([A-Za-z0-9][A-Za-z0-9_-]{0,63}):([a-f0-9]{64}):(-?\d+):(\d+)$/.exec(value);
    if (!parts?.[1] || !parts[2] || before.has(parts[1])) return undefined;
    const at = instant(Number(parts[3])),
      sequence = Number(parts[4]);
    if (!at.ok || !Number.isSafeInteger(sequence) || sequence < 1) return undefined;
    before.set(parts[1], { scope: parts[2], at: at.value, sequence });
  }
  return {
    before,
    ...(segment ? { segment } : combined.length ? { combined: true as const } : {}),
    ...(workspace ? { workspace } : {}),
    ...(parsed ? { topology: parsed.value } : {}),
  };
}
export function inboxPath(scope: Scope, extra: Record<string, string> = {}): string {
  const params = new URLSearchParams(extra);
  if (scope.segment) params.set("segment", scope.segment);
  else if (scope.combined && !scope.before.size) params.set("combined", "1");
  if (scope.workspace) params.set("workspace", scope.workspace);
  if (scope.topology) params.set("topology", scope.topology);
  for (const [name, c] of scope.before) params.append("before", [name, c.scope, c.at, c.sequence].join(":"));
  return params.size ? `/workspaces?${params.toString()}` : "/workspaces";
}

export function readHistory(params: URLSearchParams): ConversationCursor | undefined {
  const values = params.getAll("history");
  if (values.length !== 1) return undefined;
  const parts = /^([a-f0-9]{64}):(\d+):(\d+)$/.exec(values[0] ?? "");
  if (!parts?.[1]) return undefined;
  const incoming = Number(parts[2]);
  const outgoing = Number(parts[3]);
  return Number.isSafeInteger(incoming) && Number.isSafeInteger(outgoing)
    ? { scope: parts[1], incoming, outgoing }
    : undefined;
}

export function historyValue(cursor: ConversationCursor): string {
  return [cursor.scope, cursor.incoming, cursor.outgoing].join(":");
}
