import type { StreamRef } from "../event/event.ts";
import type { ModelLoader } from "../handler/handler.ts";
import type { DeliveryRecipient } from "../message-party/message-party.ts";
import { Position } from "../position/position.ts";
import type { SessionPositionRetired } from "../position/session-token.ts";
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

/**
 * A position's listener, as a mailbox token proved it: the position and the
 * generation of the binding the token was issued for. Its kind is its own, so
 * only receive accepts it: passing it to fetch, an ack or a send does not
 * compile. A person has no mailbox token, so no such caller is a person.
 */
export type MailboxTokenCaller = {
  readonly kind: "mailbox_token";
  readonly position: PositionId;
  readonly generation: number;
};

/** Who may receive: any mailbox caller, or a position's listener holding a mailbox token. */
export type ReceiveCaller = MailboxCaller | MailboxTokenCaller;

/**
 * The mailbox caller a receive acts as: a listener receives as its position,
 * in the generation its token proved, so its handovers record that session.
 */
export function receivingAs(caller: ReceiveCaller): MailboxCaller {
  switch (caller.kind) {
    case "position":
    case "person":
      return caller;
    case "mailbox_token":
      return { kind: "position", position: caller.position, generation: caller.generation };
    default:
      return unreachable(caller);
  }
}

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
  | { readonly code: "mailbox_session_not_current" }
  | SessionPositionRetired;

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

/** The caller's standing, read from the one stream `callerStream` names. */
export async function readCaller(
  models: ModelLoader,
  judged: { readonly caller: MailboxCaller; readonly topology: TopologyName },
): Promise<CallerReading> {
  const { caller, topology } = judged;
  switch (caller.kind) {
    case "position":
      return { kind: "position", position: (await models.load(Position, caller.position)).model };
    case "person":
      return { kind: "person", bindings: (await models.load(RoleBindings, topology)).model };
    default:
      return unreachable(caller);
  }
}

/**
 * Whether `caller` may ask for its mail in `topology`: a position of that
 * topology whose current binding is the generation the caller proved, or a
 * person who holds a role in it. A retired position of that topology is
 * `session_position_retired` for its last session, and for every session of
 * one an apply retired, and `mailbox_session_not_current` for a session a
 * later binding replaced before its drain ended. Who the caller is was settled before: by a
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
      // A retired position holds no session: the last one of a drain that ended, by its hand-over, an owner's end or
      // its limit running out, is told its position retired, where the generation's check would tell it a later session holds it, and one a
      // later binding replaced before the drain ended is told it is not current, as before the drain ended (#258).
      if (state.status === "retired") {
        const replaced = reading.position.standing(caller.generation) === "replaced";
        return err({ code: replaced ? "mailbox_session_not_current" : "session_position_retired" });
      }
      // A draining session passes here on purpose, so it still receives, is handed over and acks its mail: those are
      // calls its narrowed token allows, and the caller rule has refused every other before this runs (issue #257).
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
 * position, whatever the generation, the same session, a position's in the
 * generation of its binding, or the same person, under any role. A session's
 * mail is no other session's, an earlier or a later one of its position
 * included (#360).
 */
export function isRecipient(caller: MailboxCaller, recipient: DeliveryRecipient): boolean {
  switch (caller.kind) {
    case "position":
      switch (recipient.kind) {
        case "position":
          return recipient.position === caller.position;
        case "session":
          return recipient.position === caller.position && recipient.generation === caller.generation;
        case "person":
          return false;
        default:
          return unreachable(recipient);
      }
    case "person":
      return recipient.kind === "person" && recipient.person === caller.person;
    default:
      return unreachable(caller);
  }
}
