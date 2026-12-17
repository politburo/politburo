import type { CallContext } from "../handler/call-context.ts";
import type { Host } from "../host/host.ts";
import type { Caller } from "../identity/identity.ts";
import { lastHeardFrom, presenceOf } from "../last-heard/last-heard.ts";
import { load } from "../model/model.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import type { Instant } from "../time/time.ts";
import type { PositionKey, RoleName, TeamPath, TopologyName } from "../topology-document/topology-names.ts";
import { POSITION_LIST_PAGE_MAX, readPositionList } from "./position-list.ts";

// Listing a topology's positions for an owner: the position list, joined at
// read time with when each was last heard from, and whether each is present.
// A read, not a command: it takes no command id, appends nothing and stores
// no outcome.

/** List `topology`'s positions after the cursor `after`, 0 the first time, for `caller`. */
export type ListPositions = {
  readonly topology: TopologyName;
  readonly caller: Extract<Caller, { readonly kind: "person" }>;
  readonly after: number;
};

/** One position as an owner sees it. */
export type ListedPosition = {
  readonly id: PositionId;
  readonly key: PositionKey;
  readonly team: TeamPath;
  readonly role: RoleName;
  /** The generation of the position's current binding; absent while no session is bound. */
  readonly generation?: number;
  /** When the current binding's session was last heard from; absent when it has not been. */
  readonly lastHeardAt?: Instant;
  /** Whether the current binding's session was heard from within the presence window of the call's time. */
  readonly present: boolean;
};

/** One page of a topology's positions, the cursor to list from next, and whether more follow. */
export type PositionList = {
  readonly positions: readonly ListedPosition[];
  readonly next: number;
  readonly more: boolean;
};

export type PositionListError =
  /**
   * The person is not an owner of the topology, or the topology was never
   * applied, so it has no owner: one code for both, so a person learns
   * nothing of a topology they do not own, not even whether it exists.
   */
  { readonly code: "position_list_not_owner" };

/**
 * A page of `topology`'s positions, at most {@link POSITION_LIST_PAGE_MAX},
 * in the order their apply created them, each with its binding's generation,
 * when that binding's session was last heard from and whether it is present
 * at the call's time (see `presenceOf`). The caller is judged first, from the
 * topology's role bindings, as issuing a code judges its issuer: a person who
 * is not an owner is `position_list_not_owner` and learns nothing of the
 * positions.
 *
 * The bindings, the list and every last contact are read in one transaction,
 * so the generation each contact is compared with is the binding's as it
 * stands in that same reading. Appends nothing and stores no outcome.
 *
 * Throws when `after` is not an integer of zero or more that a number holds
 * exactly: the boundary parses it first.
 */
export function listPositions(
  host: Pick<Host, "storage">,
  call: { readonly request: ListPositions; readonly context: CallContext },
): Promise<Result<PositionList, PositionListError>> {
  const { topology, caller, after } = call.request;
  const { now } = call.context;
  return host.storage.transaction(async (tx) => {
    const { model: bindings } = await load(tx, RoleBindings, topology);
    if (!bindings.holds(caller.id, "owner")) return err({ code: "position_list_not_owner" });
    const page = await readPositionList(tx, { topology, after, limit: POSITION_LIST_PAGE_MAX });
    const positions: ListedPosition[] = [];
    // One after another: calls on one storage transaction are never made together.
    for (const entry of page.entries) {
      const { generation } = entry;
      const presence = presenceOf({ generation, heard: await lastHeardFrom(tx, entry.position), now });
      positions.push({
        id: entry.position,
        key: entry.key,
        team: entry.team,
        role: entry.role,
        ...(generation === undefined ? {} : { generation }),
        ...presence,
      });
    }
    return ok({ positions, next: page.next, more: page.more });
  });
}
