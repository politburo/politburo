import { type CommandId, commandId } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { Host, PageHost } from "../host/host.ts";
import { sha256Hex } from "../sha256-hex/sha256-hex.ts";
import { ownersJudged, type RemovalBinding, type TakeOver, takeOver } from "../takeover/takeover.ts";
import { type Duration, duration } from "../time/time.ts";
import { closeTheWorkspace } from "../workspace-closing/workspace-closing-operations.ts";
import { listWorkspacePositions } from "../workspace-positions/workspace-positions.ts";

// What removing a person does in one workspace (#470 part 3): a workspace
// they made, where a topology was applied and, with them removed, no topology
// keeps an owner who can sign in, is closed by the control plane, with no
// takeover there; any other gets the takeovers it needs, as #462 part 4 made
// them. Who made the workspace is the host's to say, from its record of
// people, so the host passes it in.

/** Whether the person a removal is about made this workspace, as the host's record of people says. */
export type WorkspaceMaker = "removed_person" | "someone_else";

/** What a removal does, or would do, in one workspace: the takeovers, or its closing, with what the closing stops. */
export type WorkspaceRemoval = {
  /** Present in a preview only, where the person would keep one or more bindings. */
  readonly bindingsLeft?: readonly RemovalBinding[];
} & (
  | { readonly kind: "takes_over"; readonly takeOvers: readonly TakeOver[] }
  | {
      readonly kind: "closes";
      /** How many positions have a session bound now that was heard from within {@link CLOSING_HEARD_WITHIN}. */
      readonly positionsHeard: number;
    }
);

/**
 * How recently a bound session must have been heard from for a closing's
 * preview to count it, which is the owner's sign that a team still works
 * there.
 */
export const CLOSING_HEARD_WITHIN: Duration = aDay();

function aDay(): Duration {
  const made = duration(24 * 60 * 60 * 1_000);
  if (!made.ok) throw new Error(`Invalid constant: ${made.error.code}`);
  return made.value;
}

/**
 * What removing `removing` would do in this workspace, judged and not done:
 * a preview, which writes nothing. `to` is the deployment's owner, who
 * would take over.
 */
export async function previewWorkspaceRemoval(
  host: Pick<Host, "storage" | "identity">,
  given: {
    readonly to: string;
    readonly removing: string;
    readonly maker: WorkspaceMaker;
    readonly context: CallContext;
  },
): Promise<WorkspaceRemoval> {
  const { to, removing, maker, context } = given;
  const judged = await ownersJudged(host, { to, preview: removing });
  // Closing moves no binding. A takeover replaces exactly one owner, even
  // when the same person is also an admin or another lost owner was first.
  if (closes({ ...judged, maker })) {
    return {
      kind: "closes",
      positionsHeard: await positionsHeard(host, context),
      ...(judged.bindings.length === 0 ? {} : { bindingsLeft: judged.bindings }),
    };
  }
  const moves = new Map(judged.needed.map((move) => [move.topology, move]));
  const bindingsLeft = judged.bindings.flatMap((binding) => {
    const move = moves.get(binding.topology);
    if (move === undefined) return [binding];
    if (binding.role === "owner" && move.from === removing) return [];
    return [{ ...binding, owners: [to] }];
  });
  return { kind: "takes_over", takeOvers: judged.needed, ...(bindingsLeft.length === 0 ? {} : { bindingsLeft }) };
}

/**
 * Removes a person, already marked removed, from this workspace: closes it
 * where {@link previewWorkspaceRemoval} would, as the control plane, under a
 * command id made from the removal's own, `run`, and the workspace's name, or
 * else makes its takeovers under `run`. Sent again under the same `run`, it
 * changes nothing; a new run judges again. A workspace closed already, by
 * whoever, counts as closed: its refusal stores nothing new.
 */
export async function removeFromWorkspace(
  host: PageHost & Pick<Host, "identity">,
  given: {
    readonly to: string;
    readonly run: CommandId;
    readonly workspace: string;
    readonly maker: WorkspaceMaker;
    readonly context: CallContext;
  },
): Promise<WorkspaceRemoval> {
  const { to, run, workspace, maker, context } = given;
  const judged = await ownersJudged(host, { to });
  if (!closes({ ...judged, maker })) {
    return { kind: "takes_over", takeOvers: await takeOver(host, { to, run, context }) };
  }
  const heard = await positionsHeard(host, context);
  const id = commandId(await sha256Hex(`CloseWorkspace:${run}:${workspace}`));
  if (!id.ok) throw new Error(`A SHA-256 digest in hex did not parse as a command id: ${id.error.code}`);
  const closed = await closeTheWorkspace(host, {
    command: { commandId: id.value, closedBy: { kind: "control_plane" } },
    context,
  });
  if (!closed.ok && closed.error.code !== "workspace_already_closed") {
    throw new Error(`A removal's close was refused as ${closed.error.code}`);
  }
  return { kind: "closes", positionsHeard: heard };
}

// Closed only where the removed person made it, a topology was applied, and
// none keeps an owner who can sign in: an empty log gets no WorkspaceClosed.
function closes(judged: {
  readonly needed: readonly TakeOver[];
  readonly kept: number;
  readonly maker: WorkspaceMaker;
}): boolean {
  return judged.maker === "removed_person" && judged.needed.length > 0 && judged.kept === 0;
}

// The positions with a session bound now that was heard from within the
// window, by the binding's own generation, read a page at a time.
async function positionsHeard(host: Pick<Host, "storage">, context: CallContext): Promise<number> {
  let heard = 0;
  let after = 0;
  for (;;) {
    const page = await listWorkspacePositions(host, { after, context });
    for (const position of page.positions) {
      const { lastHeardAt } = position;
      if (lastHeardAt !== undefined && context.now - lastHeardAt <= CLOSING_HEARD_WITHIN) heard += 1;
    }
    if (!page.more) return heard;
    after = page.next;
  }
}
