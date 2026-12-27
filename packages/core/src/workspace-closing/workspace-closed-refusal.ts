import type { Host } from "../host/host.ts";
import { readWorkspaceClosed } from "./workspace-closed-index.ts";

/**
 * What a closed workspace answers every call a session's token makes, and
 * every report-in by an enrolment code or an invite (#455, part 2). It is a
 * stop, as the owners ruled on issue #455 (27 Dec 2026): a closed workspace
 * must end its listeners, or closing it saves nothing, so a released CLI
 * that does not know the code still stops, and one that knows it says the
 * workspace is closed. A person's call is answered as when it is open.
 */
export type WorkspaceClosedRefusal = { readonly code: "workspace_closed" };

/** The refusal, in the one place its shape is written. */
export const WORKSPACE_CLOSED: WorkspaceClosedRefusal = { code: "workspace_closed" };

/**
 * Whether the workspace is closed now, read from the index in a transaction
 * of its own and before the call stores anything, so a call it refuses
 * stores nothing and a retry under the same command id is answered alike
 * while the workspace stays closed.
 */
export async function closedNow(host: Pick<Host, "storage">): Promise<boolean> {
  return (await host.storage.transaction((tx) => readWorkspaceClosed(tx))) !== undefined;
}
