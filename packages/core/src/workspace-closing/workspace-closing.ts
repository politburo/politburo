import { z } from "zod";
import type { NewEvent, StoredEvent, StreamRef } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { Command } from "../handler/handler.ts";
import { isPersonId, type RecordedPerson } from "../identity/identity.ts";
import type { EventBody } from "../model/model.ts";
import { err, ok, type Result } from "../result/result.ts";
import type { Instant } from "../time/time.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// Whether the workspace is closed: while it is, nothing runs there and
// nothing leaves it, and a person's calls are answered as before (#455,
// part of #16). One stream per workspace, since each workspace is its own
// log, so its id is fixed. Today only the deployment's owner closes and
// opens a workspace, by the owner token; removal, in a later step, closes
// one through the same decision as the control plane, which is why a close
// may be the control plane's as well as a person's. Which calls a closed workspace refuses, and
// what its alarm holds, are the operations' and the due-work runner's: this
// model decides only whether it is closed.

/** The id of the workspace's one stream of this kind. */
const STREAM_ID = "workspace";

/** Who closes a workspace: a person who asked, or the control plane, as removal will. */
export type WorkspaceCloser = { readonly kind: "control_plane" } | RecordedPerson;

/** `closedBy` closed the workspace. */
export type WorkspaceClosed = NewEvent<"WorkspaceClosed", 1, { readonly closedBy: WorkspaceCloser }>;
/** The person in `openedBy` opened the closed workspace again. */
export type WorkspaceOpened = NewEvent<"WorkspaceOpened", 1, { readonly openedBy: RecordedPerson }>;
export type WorkspaceClosingEvent = WorkspaceClosed | WorkspaceOpened;

const person = z.strictObject({
  kind: z.literal("person"),
  id: z.string().refine(isPersonId, "not a person's id"),
});

const workspaceClosingEvents = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("WorkspaceClosed"),
    v: z.literal(1),
    payload: z.strictObject({
      closedBy: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("control_plane") }), person]),
    }),
  }),
  z.strictObject({
    type: z.literal("WorkspaceOpened"),
    v: z.literal(1),
    payload: z.strictObject({ openedBy: person }),
  }),
]);

/**
 * A workspace never closed is open, with no `openedAt`. One opened again
 * keeps when it was last opened, from which mail nobody asked for is to be
 * timed afresh. A closed one keeps when it was closed, which the index holds,
 * and who closed it.
 */
export type WorkspaceClosingState =
  | { readonly status: "open"; readonly openedAt?: Instant }
  | { readonly status: "closed"; readonly closedAt: Instant; readonly closedBy: WorkspaceCloser };

/** A close of a closed workspace, or an open of an open one, appends nothing. */
export type WorkspaceClosingError =
  | { readonly code: "workspace_already_closed" }
  | { readonly code: "workspace_already_open" };

export const workspaceClosingError: z.ZodType<WorkspaceClosingError> = z.strictObject({
  code: z.enum(["workspace_already_closed", "workspace_already_open"]),
});

/** `closedBy` closes the workspace. Who may is judged before: today the deployment's owner alone. */
export type CloseWorkspace = Command & { readonly closedBy: WorkspaceCloser };
/** `openedBy` opens the closed workspace again. Who may is judged before: the deployment's owner alone. */
export type OpenWorkspaceAgain = Command & { readonly openedBy: RecordedPerson };

type Decision = Result<readonly WorkspaceClosingEvent[], WorkspaceClosingError>;

export class WorkspaceClosing {
  static readonly streamKind: string = "workspace";
  static readonly events: z.ZodType<EventBody<WorkspaceClosingEvent>> = workspaceClosingEvents;
  /** The one id its stream has, for `load`. */
  static readonly id: string = STREAM_ID;

  readonly state: WorkspaceClosingState;

  private constructor(state: WorkspaceClosingState) {
    this.state = state;
  }

  static stream(): StreamRef {
    return { kind: WorkspaceClosing.streamKind, id: STREAM_ID };
  }

  static fromEvents(events: readonly StoredEvent<WorkspaceClosingEvent>[]): WorkspaceClosing {
    return events.reduce((model, event) => model.#evolve(event), new WorkspaceClosing({ status: "open" }));
  }

  /**
   * When the workspace was last opened again, from which mail nobody asked
   * for is timed afresh (#455, part 2), or nothing for one never closed or
   * closed now: while it is closed no due work runs at all.
   */
  lastOpenedAt(): Instant | undefined {
    return this.state.status === "open" ? this.state.openedAt : undefined;
  }

  close(command: CloseWorkspace, context: CallContext): Decision {
    switch (this.state.status) {
      case "closed":
        return err({ code: "workspace_already_closed" });
      case "open":
        return ok([
          {
            type: "WorkspaceClosed",
            v: 1,
            ...envelope(command.closedBy, command, context),
            payload: readBack("CloseWorkspace", {
              type: "WorkspaceClosed",
              v: 1,
              payload: { closedBy: recordedCloser(command.closedBy) },
            }),
          },
        ]);
      default:
        return unreachable(this.state);
    }
  }

  open(command: OpenWorkspaceAgain, context: CallContext): Decision {
    switch (this.state.status) {
      case "open":
        return err({ code: "workspace_already_open" });
      case "closed":
        return ok([
          {
            type: "WorkspaceOpened",
            v: 1,
            ...envelope(command.openedBy, command, context),
            payload: readBack("OpenWorkspaceAgain", {
              type: "WorkspaceOpened",
              v: 1,
              payload: { openedBy: recorded(command.openedBy) },
            }),
          },
        ]);
      default:
        return unreachable(this.state);
    }
  }

  // Never refuses an event: the decisions above already did. An event that
  // cannot follow the state is a bug or corruption, so it throws.
  #evolve(event: StoredEvent<WorkspaceClosingEvent>): WorkspaceClosing {
    const { state } = this;
    switch (event.type) {
      case "WorkspaceClosed":
        if (state.status !== "open") throw impossible(event, state);
        return new WorkspaceClosing({
          status: "closed",
          closedAt: event.occurredAt,
          closedBy: event.payload.closedBy,
        });
      case "WorkspaceOpened":
        if (state.status !== "closed") throw impossible(event, state);
        return new WorkspaceClosing({ status: "open", openedAt: event.occurredAt });
      default:
        return unreachable(event);
    }
  }
}

// Read back as a load will read it, so an event the model could not load is
// never appended: that would make every later load of the stream throw.
function readBack<E extends EventBody<WorkspaceClosingEvent>>(command: string, body: E): E["payload"] {
  const parsed = WorkspaceClosing.events.safeParse(body);
  if (!parsed.success)
    throw new Error(`${command} decided an event its own schema refuses:\n${z.prettifyError(parsed.error)}`);
  return body.payload;
}

/** Only the person's kind and id are kept, whatever else the caller's value carries. */
function recorded(by: RecordedPerson): RecordedPerson {
  return { kind: "person", id: by.id };
}

function recordedCloser(by: WorkspaceCloser): WorkspaceCloser {
  return by.kind === "control_plane" ? { kind: "control_plane" } : recorded(by);
}

function envelope(
  by: WorkspaceCloser,
  command: Command,
  context: CallContext,
): Pick<WorkspaceClosingEvent, "stream" | "assertedBy" | "occurredAt" | "commandId"> {
  return {
    stream: WorkspaceClosing.stream(),
    assertedBy: recordedCloser(by),
    occurredAt: context.now,
    commandId: command.commandId,
  };
}

function impossible(event: StoredEvent, state: WorkspaceClosingState): Error {
  return new Error(`Event ${event.type} cannot follow a workspace that is ${state.status}`);
}
