import { openEventStore } from "../event-store/event-store.ts";
import { openGroupPositions } from "../group-positions/group-positions.ts";
import { countSending } from "../message/message-counts.ts";
import { openProjections } from "../projection/projection.ts";
import { PROJECTORS } from "../projectors/projectors.ts";
import { openSendCounts } from "../send-counts/send-counts.ts";
import type { Storage } from "../storage/storage.ts";
import type { Instant } from "../time/time.ts";
import { Topology } from "../topology/topology.ts";
import { openWorkspaceClosedIndex } from "../workspace-closing/workspace-closed-index.ts";

/**
 * Opens a workspace: brings the schema up to date, then rebuilds each query
 * model whose projector's version differs from the one recorded, or that was
 * never built, and likewise the write-side indexes of send counts,
 * workspace closure, group positions and names. Call it when a
 * workspace is opened, before anything reads or appends. `at` is recorded against each step and each rebuild that runs.
 */
export async function openWorkspace(storage: Storage, options: { readonly at: Instant }): Promise<void> {
  await openEventStore(storage, options);
  await openProjections(storage, { projectors: PROJECTORS, at: options.at });
  await openSendCounts(storage, { at: options.at, count: countSending });
  await openWorkspaceClosedIndex(storage, options);
  await openGroupPositions(storage, options);
}

/**
 * Whether a topology was ever applied in this workspace: its log holds an
 * event of a topology's stream (#420 part 3c). It only reads: it brings no
 * schema up to date and creates no table, so a host may ask it of storage
 * nobody opened, which answers no and is left as it was. A host asks it
 * before {@link openWorkspace}, to answer a workspace nobody opened as one
 * that is not there.
 */
export function topologyApplied(storage: Storage): Promise<boolean> {
  return storage.transaction(async (tx) => {
    const tables = await tx.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'events'", []);
    if (tables.length === 0) return false;
    const events = await tx.query("SELECT 1 FROM events WHERE stream_kind = ? LIMIT 1", [Topology.streamKind]);
    return events.length > 0;
  });
}
