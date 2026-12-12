import { z } from "zod";
import type { NewEvent, StoredEvent, StreamRef } from "../../src/event/event.ts";
import type { CallContext } from "../../src/handler/call-context.ts";
import type { Command } from "../../src/handler/handler.ts";
import { type Id, type IdConstructor, idConstructor } from "../../src/id/id.ts";
import type { EventBody } from "../../src/model/model.ts";
import { err, ok, type Result } from "../../src/result/result.ts";
import type { Instant } from "../../src/time/time.ts";
import { unreachable } from "../../src/unreachable/unreachable.ts";

// A model that exists only to prove the kernel, written as later models will
// be: events, state, decisions and the fold in one place, as an immutable
// class whose state can only come from its events.

export type DoorId = Id<"DoorId">;
export const doorId: IdConstructor<"DoorId"> = idConstructor("DoorId");

// The key is made when the door is installed and recorded in the event, so
// replaying the event never makes a new one.
export type DoorInstalled = NewEvent<"DoorInstalled", 1, { readonly name: string; readonly keyId: string }>;
export type DoorOpened = NewEvent<"DoorOpened", 1, Record<string, never>>;
export type DoorClosed = NewEvent<"DoorClosed", 1, Record<string, never>>;
export type DoorEvent = DoorInstalled | DoorOpened | DoorClosed;

const doorEvents = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("DoorInstalled"),
    v: z.literal(1),
    payload: z.strictObject({ name: z.string(), keyId: z.string().min(1) }),
  }),
  z.strictObject({ type: z.literal("DoorOpened"), v: z.literal(1), payload: z.strictObject({}) }),
  z.strictObject({ type: z.literal("DoorClosed"), v: z.literal(1), payload: z.strictObject({}) }),
]);

/** Each status carries only what exists in it: a door that is not installed has no name. */
export type DoorState =
  | { readonly status: "not_installed" }
  | { readonly status: "closed"; readonly name: string; readonly keyId: string }
  | { readonly status: "open"; readonly name: string; readonly keyId: string; readonly openedAt: Instant };

export type DoorError =
  | { readonly code: "door_already_installed" }
  | { readonly code: "door_not_installed" }
  | { readonly code: "door_already_open" }
  | { readonly code: "door_already_closed" };

export const doorError: z.ZodType<DoorError> = z.strictObject({
  code: z.enum(["door_already_installed", "door_not_installed", "door_already_open", "door_already_closed"]),
});

export type InstallDoor = Command & { readonly doorId: DoorId; readonly name: string };
export type OpenDoor = Command & { readonly doorId: DoorId };
export type CloseDoor = Command & { readonly doorId: DoorId };

type Decision = Result<readonly DoorEvent[], DoorError>;

export class Door {
  static readonly streamKind: string = "door";
  static readonly events: z.ZodType<EventBody<DoorEvent>> = doorEvents;

  readonly state: DoorState;

  private constructor(state: DoorState) {
    this.state = state;
  }

  static stream(id: DoorId): StreamRef {
    return { kind: Door.streamKind, id };
  }

  static fromEvents(events: readonly StoredEvent<DoorEvent>[]): Door {
    return events.reduce((door, event) => door.#evolve(event), new Door({ status: "not_installed" }));
  }

  install(command: InstallDoor, context: CallContext): Decision {
    if (this.state.status !== "not_installed") return err({ code: "door_already_installed" });
    const payload = { name: command.name, keyId: context.newId() };
    return ok([{ type: "DoorInstalled", v: 1, ...envelope(command, context), payload }]);
  }

  open(command: OpenDoor, context: CallContext): Decision {
    switch (this.state.status) {
      case "not_installed":
        return err({ code: "door_not_installed" });
      case "open":
        return err({ code: "door_already_open" });
      case "closed":
        return ok([{ type: "DoorOpened", v: 1, ...envelope(command, context), payload: {} }]);
      default:
        return unreachable(this.state);
    }
  }

  close(command: CloseDoor, context: CallContext): Decision {
    switch (this.state.status) {
      case "not_installed":
        return err({ code: "door_not_installed" });
      case "closed":
        return err({ code: "door_already_closed" });
      case "open":
        return ok([{ type: "DoorClosed", v: 1, ...envelope(command, context), payload: {} }]);
      default:
        return unreachable(this.state);
    }
  }

  // Never refuses an event: the decisions above already did. An event that
  // cannot follow the state is a bug or corruption, so it throws.
  #evolve(event: StoredEvent<DoorEvent>): Door {
    const { state } = this;
    switch (event.type) {
      case "DoorInstalled":
        if (state.status !== "not_installed") throw impossible(event, state);
        return new Door({ status: "closed", name: event.payload.name, keyId: event.payload.keyId });
      case "DoorOpened":
        if (state.status !== "closed") throw impossible(event, state);
        return new Door({ status: "open", name: state.name, keyId: state.keyId, openedAt: event.occurredAt });
      case "DoorClosed":
        if (state.status !== "open") throw impossible(event, state);
        return new Door({ status: "closed", name: state.name, keyId: state.keyId });
      default:
        return unreachable(event);
    }
  }
}

function envelope(
  command: Command & { readonly doorId: DoorId },
  context: CallContext,
): Pick<DoorEvent, "stream" | "assertedBy" | "occurredAt" | "commandId"> {
  return {
    stream: Door.stream(command.doorId),
    assertedBy: { kind: "control_plane" },
    occurredAt: context.now,
    commandId: command.commandId,
  };
}

function impossible(event: StoredEvent, state: DoorState): Error {
  return new Error(
    `${event.type} cannot follow a door that is ${state.status} (stream version ${event.streamVersion})`,
  );
}
