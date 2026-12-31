import type { MessageSender } from "../message-party/message-party.ts";
import type { Position } from "../position/position.ts";
import type { PositionId } from "../position-id/position-id.ts";
import type { PositionIdEntry } from "../topology/topology.ts";
import type { GroupKey, TeamPath } from "../topology-document/topology-names.ts";

export type SelectedSession = { readonly position: PositionId; readonly generation: number };
export type MulticastAddress =
  | { readonly kind: "group"; readonly group: GroupKey }
  | { readonly kind: "team"; readonly team: TeamPath }
  | { readonly kind: "selection"; readonly sessions: readonly SelectedSession[] };

/**
 * Candidate streams, before reading their bindings. Both numbered keys and
 * open group keys end in one segment below their team. The group's suffix
 * uses a dot, so the final slash always separates the whole team path.
 */
export function teamPositions(
  team: TeamPath,
  sender: MessageSender,
  numbered: readonly PositionIdEntry[],
  joined: readonly PositionIdEntry[],
): readonly PositionId[] {
  return [...numbered, ...joined]
    .filter(
      ({ key, id }) =>
        key.slice(0, key.lastIndexOf("/")) === team && (sender.kind === "person" || sender.position !== id),
    )
    .map(({ id }) => id)
    .sort();
}

/** Preserve the requested generations, including stale ones, until after the grant checks. */
export function orderedSelection(sessions: readonly SelectedSession[]): readonly SelectedSession[] {
  return [...sessions].sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0));
}

/** Vacancies on the team have no session. A list, by contrast, is never shortened. */
export function selectedSessions(
  to: MulticastAddress,
  sender: MessageSender,
  positions: ReadonlyMap<PositionId, Position>,
): readonly SelectedSession[] {
  if (to.kind === "selection") return orderedSelection(to.sessions);
  const sessions: SelectedSession[] = [];
  for (const [position, { state }] of positions) {
    if (sender.kind === "position" && sender.position === position) continue;
    if (state.status !== "bound") continue;
    const member =
      to.kind === "team" ? state.team === to.team : state.origin.kind === "join" && state.origin.group === to.group;
    if (member) sessions.push({ position, generation: state.session.generation });
  }
  return orderedSelection(sessions);
}
