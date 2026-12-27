import type { CallContext } from "../handler/call-context.ts";
import type { Host } from "../host/host.ts";
import { lastHeardFrom, presenceOf } from "../last-heard/last-heard.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { POSITION_LIST_PAGE_MAX, readWorkspacePositionList } from "../position-list/position-list.ts";
import type { Instant } from "../time/time.ts";
import type { PositionKey, RoleName, TeamPath, TopologyName } from "../topology-document/topology-names.ts";

// What a close of the workspace would stop, for the deployment's owner to see
// before closing (#455, part 3, the lead's ruling of 27 Dec 2026): every
// topology's positions, each with whether a session is bound and when it was
// last heard from, and when a draining one began to drain, never a body or a
// token. A read, not a command: it takes no
// command id, appends nothing and stores no outcome. Who may call it is the
// route's rule, the one `close_workspace` has.

/** One position of the workspace, as the owner is shown it before a close. */
export type WorkspacePosition = {
  readonly topology: TopologyName;
  readonly id: PositionId;
  readonly key: PositionKey;
  readonly team: TeamPath;
  readonly role: RoleName;
  /** The generation of the position's current binding; absent while no session is bound. */
  readonly generation?: number;
  /** When the current binding's session was last heard from, as `list_positions` keeps it; absent when never. */
  readonly lastHeardAt?: Instant;
  /** Whether that is within the presence window of the call's time, as `list_positions` judges it. */
  readonly present: boolean;
  /** When the position began to drain; absent while it does not. A draining session is one a close stops too. */
  readonly drainingSince?: Instant;
  /** The last instant of its drain, where the apply gave the drain a limit; absent otherwise. */
  readonly drainEndsBy?: Instant;
};

/** A page of the workspace's positions, at most {@link POSITION_LIST_PAGE_MAX}, the cursor to read from next, and whether more follow. */
export type WorkspacePositions = {
  readonly positions: readonly WorkspacePosition[];
  readonly next: number;
  readonly more: boolean;
};

/**
 * The workspace's positions after the cursor `after`, 0 the first time, in
 * the order they were created across its topologies, with a position whose
 * drain ended left out, since it holds no session, and one still draining
 * given with its drain, since a close stops its session too. Throws when `after` is not
 * an integer of zero or more that a number holds exactly: the boundary parses
 * it first.
 */
export function listWorkspacePositions(
  host: Pick<Host, "storage">,
  call: { readonly after: number; readonly context: CallContext },
): Promise<WorkspacePositions> {
  const { after, context } = call;
  return host.storage.transaction(async (tx) => {
    const page = await readWorkspacePositionList(tx, { after, limit: POSITION_LIST_PAGE_MAX });
    const positions: WorkspacePosition[] = [];
    // One after another: calls on one storage transaction are never made together.
    for (const entry of page.entries) {
      const { generation } = entry;
      const heard = await lastHeardFrom(tx, entry.position);
      positions.push({
        topology: entry.topology,
        id: entry.position,
        key: entry.key,
        team: entry.team,
        role: entry.role,
        ...(generation === undefined ? {} : { generation }),
        ...presenceOf({ generation, heard, now: context.now }),
        ...(entry.drainingSince === undefined ? {} : { drainingSince: entry.drainingSince }),
        ...(entry.drainEndsBy === undefined ? {} : { drainEndsBy: entry.drainEndsBy }),
      });
    }
    return { positions, next: page.next, more: page.more };
  });
}
