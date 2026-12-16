import type { StreamRef } from "../event/event.ts";
import type { MessageRecipient } from "../message-party/message-party.ts";
import { Position } from "../position/position.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import type { TopologyName } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// Who asks for a mailbox's mail, and whether they may: a position's session,
// or a person the host identified. Receiving and fetching judge the caller
// the same way, from the stream that says who they are in the topology the
// call names. It sits in a folder of its own so the delivery's decision and
// the operations that read the inbox can both use it without importing each
// other.

/**
 * Who asks for mail: a position, with the generation its session token
 * proved, or a person the host identified by workspace user id.
 */
export type MailboxCaller =
  | { readonly kind: "position"; readonly position: PositionId; readonly generation: number }
  | { readonly kind: "person"; readonly person: string };

/** What the caller's standing is judged from: the position's own state, or the topology's role bindings for a person. */
export type CallerReading =
  | { readonly kind: "position"; readonly position: Position }
  | { readonly kind: "person"; readonly bindings: RoleBindings };

export type CallerError =
  /**
   * The position was never created or is not of the topology the call
   * names, or the person holds no role in it: they have no mailbox there.
   */
  | { readonly code: "mailbox_unknown" }
  /** The generation the session token proved is not the position's current binding: a later session holds it. */
  | { readonly code: "mailbox_session_not_current" };

/** The one stream a caller's standing is read from: the position's, or the topology's role bindings for a person. */
export function callerStream(caller: MailboxCaller, topology: TopologyName): StreamRef {
  switch (caller.kind) {
    case "position":
      return Position.stream(caller.position);
    case "person":
      return RoleBindings.stream(topology);
    default:
      return unreachable(caller);
  }
}

/**
 * Whether `caller` may ask for its mail in `topology`: a position of that
 * topology whose current binding is the generation the caller proved, or a
 * person who holds a role in it. Who the caller is was settled before: by a
 * session token, or by the host's identity.
 *
 * Throws when the reading is not of the caller's kind: the caller names the
 * stream it is read from, so that is a bug in the code that loaded it.
 */
export function judgeCaller(judged: {
  readonly caller: MailboxCaller;
  readonly topology: TopologyName;
  readonly reading: CallerReading;
}): Result<void, CallerError> {
  const { caller, topology, reading } = judged;
  switch (caller.kind) {
    case "position": {
      if (reading.kind !== "position") throw new Error("A position caller was judged without its position");
      const { state } = reading.position;
      if (state.status === "absent" || state.topology !== topology) return err({ code: "mailbox_unknown" });
      if (!reading.position.admits(caller.generation)) return err({ code: "mailbox_session_not_current" });
      return ok(undefined);
    }
    case "person": {
      if (reading.kind !== "person") throw new Error("A person caller was judged without the role bindings");
      if (reading.bindings.rolesOf(caller.person).length === 0) return err({ code: "mailbox_unknown" });
      return ok(undefined);
    }
    default:
      return unreachable(caller);
  }
}

/**
 * Whether a delivery to `recipient` is in `caller`'s mailbox: the same
 * position, whatever the generation, or the same person, under any role.
 */
export function isRecipient(caller: MailboxCaller, recipient: MessageRecipient): boolean {
  switch (caller.kind) {
    case "position":
      return recipient.kind === "position" && recipient.position === caller.position;
    case "person":
      return recipient.kind === "person" && recipient.person === caller.person;
    default:
      return unreachable(caller);
  }
}
