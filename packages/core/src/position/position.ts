import { z } from "zod";
import type { NewEvent, StoredEvent, StreamRef } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { Command } from "../handler/handler.ts";
import type { EventBody } from "../model/model.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import {
  storedPositionKey,
  storedRoleName,
  storedTeamPath,
  storedTopologyName,
} from "../topology-document/topology-document.ts";
import type { PositionKey, RoleName, TeamPath, TopologyName } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// A seat in a topology, in a stream of its own whose id is the position's id.
// The apply that first names its key opens the stream, through a policy, and
// the event repeats what the position needs from that apply, so the position
// never reads the topology's stream.

export type PositionCreatedPayload = {
  /** The topology whose apply created the position. */
  readonly topology: TopologyName;
  /** The version of the topology that apply made. */
  readonly topologyVersion: number;
  readonly key: PositionKey;
  /** The team the position sits in and the role it holds there: its one membership, until memberships are a list. */
  readonly team: TeamPath;
  readonly role: RoleName;
};

/** Asserted by the control plane: creating a position is its own decision about its own records. */
export type PositionCreated = NewEvent<"PositionCreated", 1, PositionCreatedPayload>;
export type PositionEvent = PositionCreated;

const positionEvents = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("PositionCreated"),
    v: z.literal(1),
    payload: z.strictObject({
      topology: storedTopologyName,
      topologyVersion: z.int().min(1),
      key: storedPositionKey,
      team: storedTeamPath,
      role: storedRoleName,
    }),
  }),
]);

/** Each status carries only what exists in it: a position not created has no key. */
export type PositionState = { readonly status: "absent" } | ({ readonly status: "created" } & PositionCreatedPayload);

export type PositionError =
  /** The position's stream is already open. Only a policy creates positions, so this is a bug where it is seen. */
  { readonly code: "position_already_created" };

/** Create the position `position` for the apply that names it. Issued by the topology's policy, never by a caller. */
export type CreatePosition = Command & { readonly position: PositionId } & PositionCreatedPayload;

type Decision = Result<readonly PositionEvent[], PositionError>;

export class Position {
  static readonly streamKind: string = "position";
  static readonly events: z.ZodType<EventBody<PositionEvent>> = positionEvents;

  readonly state: PositionState;

  private constructor(state: PositionState) {
    this.state = state;
  }

  static stream(id: PositionId): StreamRef {
    return { kind: Position.streamKind, id };
  }

  static fromEvents(events: readonly StoredEvent<PositionEvent>[]): Position {
    return events.reduce((position, event) => position.#evolve(event), new Position({ status: "absent" }));
  }

  create(command: CreatePosition, context: CallContext): Decision {
    switch (this.state.status) {
      case "absent":
        break;
      case "created":
        return err({ code: "position_already_created" });
      default:
        return unreachable(this.state);
    }
    // Copied field by field: the event's schema is strict, and a key the
    // command happened to carry would make the stream unloadable.
    const payload: PositionCreatedPayload = {
      topology: command.topology,
      topologyVersion: command.topologyVersion,
      key: command.key,
      team: command.team,
      role: command.role,
    };
    // Read back as a load will read it, so an event the model could not load
    // is never appended: that would make every later load of the stream throw.
    const readBack = Position.events.safeParse({ type: "PositionCreated", v: 1, payload });
    if (!readBack.success) {
      throw new Error(`CreatePosition decided an event its own schema refuses:\n${z.prettifyError(readBack.error)}`);
    }
    return ok([
      {
        type: "PositionCreated",
        v: 1,
        stream: Position.stream(command.position),
        assertedBy: { kind: "control_plane" },
        occurredAt: context.now,
        commandId: command.commandId,
        payload,
      },
    ]);
  }

  // Never refuses an event: the decision above already did. An event that
  // cannot follow the state is a bug or corruption, so it throws.
  #evolve(event: StoredEvent<PositionEvent>): Position {
    switch (event.type) {
      case "PositionCreated":
        if (this.state.status !== "absent") {
          throw new Error(
            `PositionCreated cannot follow a position that is ${this.state.status}, in position/${event.stream.id} at stream version ${event.streamVersion}`,
          );
        }
        return new Position({ status: "created", ...event.payload });
      default:
        return unreachable(event.type);
    }
  }
}
