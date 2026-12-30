import { z } from "zod";
import { buildCharter, type Charter } from "../charter/charter.ts";
import type { StoredEvent } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import { type Command, type Handler, handle } from "../handler/handler.ts";
import type { Host } from "../host/host.ts";
import { storedPositionId } from "../message-party/message-party.ts";
import { load, parseEvent } from "../model/model.ts";
import { Position } from "../position/position.ts";
import type { SessionPositionRetired } from "../position/session-token.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import { Topology } from "../topology/topology.ts";

// A session asks for its charter, and the control plane hands it over at the
// topology version its position is at, recording what it gave as
// `CharterHandedOver`. The command decides the version alone, in the
// position's stream; the charter is built afterwards from the stored event's
// version, so a retry, which replays the event, builds the same charter even
// after a later version applied.

/** Hand the session `generation` of `position` its charter. The session's token was checked before. */
export type FetchCharter = Command & { readonly position: PositionId; readonly generation: number };

/**
 * The session is not the one bound to its position: a later session was
 * bound since its token was issued. A session that meets this was replaced.
 */
export type CharterRefusal = { readonly code: "charter_session_not_current" } | SessionPositionRetired;

/**
 * The refusal as it is stored: the error, with the session it was judged
 * for, so a retry is checked against it as a handover is through its event.
 * None of it is secret.
 */
type StoredCharterRefusal = CharterRefusal & { readonly position: PositionId; readonly generation: number };

const charterRefusal: z.ZodType<StoredCharterRefusal> = z.strictObject({
  code: z.enum(["charter_session_not_current", "session_position_retired"]),
  position: storedPositionId,
  generation: z.int().min(1),
});

/** What a session that fetched its charter learns: the handover sequence, the version handed over and one charter per membership. */
export type HandedOverCharter = {
  readonly handoverSequence: number;
  readonly version: number;
  readonly charters: readonly Charter[];
};

// Thin: declare the position's one stream, load it and ask it to decide; a
// refusal keeps the session it was judged for. A session whose token checked
// names a position bound or draining, so `position_unknown` is a bug here;
// `position_retired` is not, since a drain can end between the token's check
// and this command, by the session's own hand-over in a call beside it or by
// an owner's end, and the session meets the stop its token would now meet
// (#258): a session replaced before then as not current, the last one as
// retired. A draining position is answered by the rule a bound one is: its own
// session is handed its charter, and an earlier one is refused as not current.
const handOverCharterHandler: Handler<FetchCharter, StoredCharterRefusal> = {
  name: "HandOverCharter",
  error: charterRefusal,
  streams: (command) => ({ reads: [Position.stream(command.position)], writes: [Position.stream(command.position)] }),
  async decide(models, command, context) {
    const { model } = await models.load(Position, command.position);
    const decided = model.handOverCharter(command, context);
    if (decided.ok) return decided;
    if (decided.error.code === "charter_session_not_current") {
      return err({ code: decided.error.code, position: command.position, generation: command.generation });
    }
    if (decided.error.code === "position_retired") {
      // A session a later binding replaced before the drain ended is told so, as a fresh call's token check would
      // tell it; only the position's last session is told its position retired.
      const code =
        model.standing(command.generation) === "replaced" ? "charter_session_not_current" : "session_position_retired";
      return err({ code, position: command.position, generation: command.generation });
    }
    throw new Error(`A session's charter was refused as ${decided.error.code} for position ${command.position}`);
  },
};

/**
 * Hand the calling session its charter at the topology version its position
 * is at, and record it. A retry with the same command id replays the
 * handover and builds the same charter again, whatever has applied since.
 *
 * Throws when the stored outcome is not one `CharterHandedOver` for the
 * session the command names, or a refusal judged for another session: a
 * command id is not secret, and a later session given an earlier one's stop
 * would read itself as replaced. The boundary scopes a command id to the
 * session, so at the boundary this is a bug.
 */
export async function fetchCharter(
  host: Pick<Host, "storage">,
  call: { readonly command: FetchCharter; readonly context: CallContext },
): Promise<Result<HandedOverCharter, CharterRefusal>> {
  const { command, context } = call;
  const handled = await handle(host.storage, { handler: handOverCharterHandler, command, context });
  if (!handled.ok) {
    const { position, generation, ...error } = handled.error;
    if (position !== command.position || generation !== command.generation) throw handledForAnother(command);
    return err(error);
  }
  const { version, sequence } = handedOver(command, handled.value);
  return host.storage.transaction(async (tx) => {
    const { model: position } = await load(tx, Position, command.position);
    // A draining session still takes its charter at its own version, as handing over goes on (issue #257), and the
    // draining state keeps the team, role and topology a bound one does. So does a retired one: a drain can end
    // between the handover and this read, or before a retry that replays it, and the charter handed over stands.
    if (
      position.state.status !== "bound" &&
      position.state.status !== "draining" &&
      position.state.status !== "retired"
    ) {
      throw new Error(`Position ${command.position} is ${position.state.status} after a charter was handed over`);
    }
    const { model: topology } = await load(tx, Topology, position.state.topology);
    const applied = topology.state.status === "applied" ? topology.at(version) : undefined;
    if (applied === undefined) {
      throw new Error(
        `Topology ${position.state.topology} never applied version ${version}, which a handover recorded`,
      );
    }
    const { model: bindings } = await load(tx, RoleBindings, position.state.topology);
    const source = { ...applied, namesAdmins: bindings.namesAdminsAt(sequence) };
    return ok({
      handoverSequence: sequence,
      version,
      charters: [buildCharter(source, { team: position.state.team, role: position.state.role })],
    });
  });
}

/** The version the stored outcome handed over, checked to be the one handover of the command's session. */
function handedOver(command: FetchCharter, stored: readonly StoredEvent[]): { version: number; sequence: number } {
  const [first, ...rest] = stored;
  if (first?.stream.kind !== Position.streamKind || rest.length > 0) {
    throw new Error("HandOverCharter stored an outcome other than one CharterHandedOver");
  }
  const event = parseEvent(Position, first);
  if (
    event.type !== "CharterHandedOver" ||
    event.stream.id !== command.position ||
    event.payload.generation !== command.generation
  ) {
    throw handledForAnother(command);
  }
  return { version: event.payload.charterVersion, sequence: event.sequence };
}

function handledForAnother(command: FetchCharter): Error {
  return new Error(
    `Command id ${command.commandId} was handled for another session or event than ${command.position}.${command.generation}`,
  );
}
