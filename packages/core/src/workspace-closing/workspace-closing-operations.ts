import type { CallContext } from "../handler/call-context.ts";
import { handle } from "../handler/handler.ts";
import type { Host } from "../host/host.ts";
import { err, ok, type Result } from "../result/result.ts";
import { type TakeOver, takeOver } from "../takeover/takeover.ts";
import type { Instant } from "../time/time.ts";
import type { CloseWorkspace, OpenWorkspaceAgain, WorkspaceClosingError } from "./workspace-closing.ts";
import { closeWorkspace, openWorkspaceAgain } from "./workspace-closing-handlers.ts";

/** When the workspace was closed, read from the event the close appended, so a retry gives the first close's time. */
export type WorkspaceClosedAt = { readonly closedAt: Instant };

/**
 * When the workspace was opened again, read from the event the opening
 * appended, so a retry gives the first opening's time, and each topology the
 * opening gave to the deployment's owner under its id, a retry's included
 * (#470 part 3).
 */
export type WorkspaceOpenedAt = { readonly openedAt: Instant; readonly takeOvers: readonly TakeOver[] };

/**
 * A refused opening: a workspace open already still has the takeovers it
 * needed made, which the refusal names, so an opening is never silent about
 * a topology it gave to the deployment's owner (the owners' ruling on PR
 * #478, 27 Dec 2026).
 */
export type WorkspaceOpeningRefusal =
  | Exclude<WorkspaceClosingError, { readonly code: "workspace_already_open" }>
  | { readonly code: "workspace_already_open"; readonly takeOvers: readonly TakeOver[] };

/**
 * Closes the workspace for whoever the command names. Who may close is
 * judged before, by the route's caller rule: today the deployment's owner,
 * by the owner token, alone.
 */
export async function closeTheWorkspace(
  host: Pick<Host, "storage">,
  call: { readonly command: CloseWorkspace; readonly context: CallContext },
): Promise<Result<WorkspaceClosedAt, WorkspaceClosingError>> {
  const handled = await handle(host.storage, { handler: closeWorkspace, ...call });
  if (!handled.ok) return err(handled.error);
  return ok({ closedAt: onlyEvent(handled.value, "WorkspaceClosed").occurredAt });
}

/**
 * Opens the closed workspace again for the person the command names, and
 * then makes them an owner of each topology there in which no owner can
 * still sign in, under the opening's command id (#470 part 3): a removal
 * that closed the workspace made no takeover there, so the opening, which
 * only the deployment's owner may ask for, makes the ones it did not. Who may
 * open is judged before, as for a close. Throws where the host cannot tell
 * whether an owner signs in, with the opening kept: the same command sent
 * again gives back the opening and makes the takeovers.
 */
export async function openTheWorkspace(
  host: Pick<Host, "storage" | "wake" | "identity">,
  call: { readonly command: OpenWorkspaceAgain; readonly context: CallContext },
): Promise<Result<WorkspaceOpenedAt, WorkspaceOpeningRefusal>> {
  const { command, context } = call;
  const handled = await handle(host.storage, { handler: openWorkspaceAgain, ...call });
  if (!handled.ok) {
    // The opening commits before it asks wake, so an ask lost to a fault or a
    // reset in between leaves the workspace open with no call asked for. An
    // owner who opens it again under a new id is told it is open: the ask is
    // made then too, so the marks held still run, and so are the takeovers,
    // so a run cut off between the opening and them finishes them.
    if (handled.error.code !== "workspace_already_open") return err(handled.error);
    await host.wake.callAt(context.now);
    const takeOvers = await takeOver(host, { to: command.openedBy.id, run: command.commandId, context });
    return err({ code: "workspace_already_open", takeOvers });
  }
  const openedAt = onlyEvent(handled.value, "WorkspaceOpened").occurredAt;
  // The alarm ran nothing while the workspace was closed and asked for no
  // call, so the opening asks for one at once, which runs every mark held.
  // A retry under the same id asks again, which a late or second call allows.
  await host.wake.callAt(context.now);
  const takeOvers = await takeOver(host, { to: command.openedBy.id, run: command.commandId, context });
  return ok({ openedAt, takeOvers });
}

// Each decision appends one event of its kind, so anything else is a bug.
function onlyEvent<E extends { readonly type: string; readonly occurredAt: Instant }>(
  events: readonly E[],
  type: string,
): E {
  const [event, ...rest] = events;
  if (event === undefined || rest.length > 0 || event.type !== type) {
    throw new Error(`A workspace's ${type} command was handled into events other than one ${type}`);
  }
  return event;
}
