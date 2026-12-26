import { openEventStore } from "../event-store/event-store.ts";
import { countSending } from "../message/message-counts.ts";
import { openProjections } from "../projection/projection.ts";
import { PROJECTORS } from "../projectors/projectors.ts";
import { openSendCounts } from "../send-counts/send-counts.ts";
import type { Storage } from "../storage/storage.ts";
import type { Instant } from "../time/time.ts";

/**
 * Opens a workspace: brings the schema up to date, then rebuilds each query
 * model whose projector's version differs from the one recorded, or that was
 * never built, and the counts the limits on sending read, likewise. Call it when a workspace is opened, before anything reads or
 * appends. `at` is recorded against each step and each rebuild that runs.
 */
export async function openWorkspace(storage: Storage, options: { readonly at: Instant }): Promise<void> {
  await openEventStore(storage, options);
  await openProjections(storage, { projectors: PROJECTORS, at: options.at });
  await openSendCounts(storage, { at: options.at, count: countSending });
}
