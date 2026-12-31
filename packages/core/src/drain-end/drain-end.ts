import { z } from "zod";
import { returnUncollected } from "../delivery-return/delivery-return.ts";
import { clearDue, drainDueAt, markDue, returnsDueAt } from "../due/due.ts";
import { commandId, type StoredEvent } from "../event/event.ts";
import { indexGroupPositions } from "../group-positions/group-positions.ts";
import type { CallContext } from "../handler/call-context.ts";
import { type Command, type Handler, handle } from "../handler/handler.ts";
import type { Host } from "../host/host.ts";
import { storedPositionId } from "../message-party/message-party.ts";
import { load, parseEvent } from "../model/model.ts";
import { type ExpireDrain, Position, type PositionEvent } from "../position/position.ts";
import type { SessionPositionRetired } from "../position/session-token.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import { sha256Hex } from "../sha256-hex/sha256-hex.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import type { TopologyName } from "../topology-document/topology-names.ts";

// A drain ends in one of three ways: the draining session declares that it
// has handed over, or an owner or admin ends it, whatever
// the session has done (23 Dec 2026, #258); or, when its apply gave a limit,
// the control plane expires it once the limit has run out (25 Dec 2026, #297).
// Each way the position retires,
// and its last session's tokens stop by that state at their next call. Each
// is a command through `handle` on the position's one stream; `endDrain`
// reads the topology's role bindings too, to judge the caller. Once the
// position has retired, its uncollected mail goes back to its senders, each
// return a command of its own after the drain's end (#259); an end refused as
// already done finishes the returns too, since that is what a retry after a
// lost answer, or a run cut off partway, meets. A session's retry over HTTP
// never meets it: its token is refused by the position's state before the
// operation, so a hand-over cut off partway is finished by the alarm its mark
// of work due asks for (#297), or by a call to `endDrain`, whose
// refusal as `position_retired` runs the returns; on a host with no alarm,
// only by `endDrain`.

/** The current group or draining session declares its hand-over. Its token was checked before. */
export type HandOver = Command & { readonly position: PositionId; readonly generation: number };

/**
 * Why a hand-over is refused. A numbered session that holds its position and is not
 * draining has nothing to hand over: `position_not_draining`. The last
 * session of a position whose drain has ended since its token was checked is
 * told it is retired, the stop its token's next check gives, and one a later
 * binding replaced before then is `hand_over_session_not_current`, since it
 * made no hand-over; a session that runs its hand-over again after the
 * answer to the first was lost meets that stop at the token's check, and its
 * client reads it as done (23 Dec 2026, #258). A session that is not the one
 * draining while the position drains, which only a binding between the
 * token's check and the command can make, is `hand_over_session_not_current`
 * too.
 */
export type HandOverRefusal =
  | { readonly code: "position_not_draining" }
  | { readonly code: "hand_over_session_not_current" }
  | SessionPositionRetired;

/** The current group version or the version whose apply began the drain. */
export type HandedOver = { readonly retiredIn: number };

/** An owner or admin ends a drain or an active group session in the named topology. */
export type EndDrainAs = Command & {
  readonly topology: TopologyName;
  readonly position: PositionId;
  readonly endedBy: { readonly kind: "person"; readonly id: string };
};

/**
 * Why ending a drain is refused: the caller is neither an owner nor an admin of the
 * topology named; the position was never created or is of another topology,
 * which is told alike, so a person who holds neither role learns nothing of it
 * (permission is judged first); it holds its key or has no session, so it is not
 * draining; or it is retired, its drain ended already or an apply retired it.
 */
export type EndDrainRefusal =
  | { readonly code: "drain_end_not_owner" }
  | { readonly code: "position_unknown" }
  | { readonly code: "position_not_in_group" }
  | { readonly code: "position_not_draining" }
  | { readonly code: "position_retired" };

/** What `endDrain` records: the position, and the topology version it retires in. */
export type DrainEnded = { readonly position: PositionId; readonly retiredIn: number };

// A refusal is stored with what it was judged for, which a retry is checked
// against, as the events are. None of it is secret.
type StoredHandOverRefusal = HandOverRefusal & { readonly position: PositionId; readonly generation: number };

/**
 * The position `endDrain` was judged for, as it is stored: its
 * id, once the position was found of the topology named, and the digest of the
 * id the request gave when the caller was refused first or no such position was
 * found, since that id is the caller's own text and nothing checked it (#413).
 * A refusal stored before #413 keeps the id whatever it named, and is checked
 * against it as before.
 */
type JudgedPosition = { readonly position: PositionId } | { readonly positionDigest: string };

type StoredEndDrainRefusal =
  | { readonly code: EndDrainRefusal["code"]; readonly position: PositionId; readonly endedBy: string }
  | {
      readonly code: "drain_end_not_owner" | "position_unknown";
      readonly positionDigest: string;
      readonly endedBy: string;
    };

const handOverRefusal: z.ZodType<StoredHandOverRefusal> = z.strictObject({
  code: z.enum(["position_not_draining", "hand_over_session_not_current", "session_position_retired"]),
  position: storedPositionId,
  generation: z.int().min(1),
});

const END_DRAIN_CODES = [
  "drain_end_not_owner",
  "position_unknown",
  "position_not_in_group",
  "position_not_draining",
  "position_retired",
] as const;

const endDrainRefusal: z.ZodType<StoredEndDrainRefusal> = z.union([
  z.strictObject({ code: z.enum(END_DRAIN_CODES), position: storedPositionId, endedBy: z.string() }),
  z.strictObject({
    code: z.enum(["drain_end_not_owner", "position_unknown"]),
    positionDigest: z.string().regex(/^[0-9a-f]{64}$/),
    endedBy: z.string(),
  }),
]);

/** The SHA-256 of a position id a request gave, in hex. */
function positionDigestOf(id: PositionId): Promise<string> {
  return sha256Hex(`position:${id}`);
}

/** Whether a stored refusal was judged for the position a retry names: see {@link JudgedPosition}. */
async function judgedForPosition(stored: JudgedPosition, id: PositionId): Promise<boolean> {
  return "position" in stored ? stored.position === id : stored.positionDigest === (await positionDigestOf(id));
}

// Thin: the position decides. A retired position is the stop the session's
// token would have given, had the drain ended before its check: not current
// for a session replaced before then, retired for the last one; a position
// never created cannot meet a session whose token checked, so it is a bug.
const handOverHandler: Handler<HandOver, StoredHandOverRefusal> = {
  name: "HandOver",
  error: handOverRefusal,
  streams: (command) => ({ reads: [Position.stream(command.position)], writes: [Position.stream(command.position)] }),
  async writeIndexes(tx, { command, context, events }) {
    await indexGroupPositions(tx, events);
    await markReturnsDue(tx, { position: command.position, context });
  },
  async decide(models, command, context) {
    const { model } = await models.load(Position, command.position);
    const decided = model.declareHandOver(command, context);
    if (decided.ok) return decided;
    const judged = { position: command.position, generation: command.generation };
    switch (decided.error.code) {
      case "position_not_draining":
      case "hand_over_session_not_current":
        return err({ code: decided.error.code, ...judged });
      // A session a later binding replaced before the drain ended made no hand-over, so it is told it is not current;
      // the stop that a client reads as its own hand-over done is for the position's last session alone.
      case "position_retired":
        if (model.standing(command.generation) === "replaced")
          return err({ code: "hand_over_session_not_current", ...judged });
        return err({ code: "session_position_retired", ...judged });
      default:
        throw new Error(`A hand-over was refused as ${decided.error.code} for position ${command.position}`);
    }
  },
};

// The caller is judged first, from the bindings of the topology the command
// names, then that the position is of that topology, and then the position
// decides. Read keyed by the command's topology, since streams are declared
// before anything is loaded.
function endHandler(name: "EndDrain" | "EndSession"): Handler<EndDrainAs, StoredEndDrainRefusal> {
  return {
    name,
    error: endDrainRefusal,
    streams: (command) => ({
      reads: [RoleBindings.stream(command.topology), Position.stream(command.position)],
      writes: [Position.stream(command.position)],
    }),
    async writeIndexes(tx, { command, context, events }) {
      await indexGroupPositions(tx, events);
      await markReturnsDue(tx, { position: command.position, context });
    },
    async judgeRetry(models, command) {
      const { model: bindings } = await models.load(RoleBindings, command.topology);
      if (bindings.mayManage(command.endedBy.id)) return ok(undefined);
      return err({
        code: "drain_end_not_owner",
        positionDigest: await positionDigestOf(command.position),
        endedBy: command.endedBy.id,
      });
    },
    async decide(models, command, context) {
      const unchecked = { positionDigest: await positionDigestOf(command.position), endedBy: command.endedBy.id };
      const judged = { position: command.position, endedBy: command.endedBy.id };
      const { model: bindings } = await models.load(RoleBindings, command.topology);
      if (!bindings.mayManage(command.endedBy.id)) return err({ code: "drain_end_not_owner", ...unchecked });
      const { model: position } = await models.load(Position, command.position);
      if (position.state.status === "absent" || position.state.topology !== command.topology) {
        return err({ code: "position_unknown", ...unchecked });
      }
      const decided =
        name === "EndSession" ? position.endSession(command, context) : position.endDrain(command, context);
      if (decided.ok) return decided;
      switch (decided.error.code) {
        case "position_not_in_group":
        case "position_not_draining":
        case "position_retired":
          return err({ code: decided.error.code, ...judged });
        default:
          throw new Error(`${name} was refused as ${decided.error.code} for position ${command.position}`);
      }
    },
  };
}

/**
 * Record the calling session's hand-over, which retires its position, then
 * return its uncollected mail. A retry with the same command id replays it,
 * or its refusal; the boundary scopes the id to the session, so a retry from
 * another session, which throws, is a bug.
 */
export async function handOver(
  host: Pick<Host, "storage" | "notify" | "wake">,
  call: { readonly command: HandOver; readonly context: CallContext },
): Promise<Result<HandedOver, HandOverRefusal>> {
  const { command, context } = call;
  await host.wake.callAt(returnsDueAt(context.now));
  const handled = await handle(host.storage, { handler: handOverHandler, command, context });
  if (!handled.ok) {
    const { position, generation, ...error } = handled.error;
    if (position !== command.position || generation !== command.generation) throw handledForAnother(command);
    if (error.code === "session_position_retired") await returnUncollected(host, { position, context });
    return err(error);
  }
  const events = handled.value.map((stored) => parsedPositionEvent(stored));
  const retired = events.at(-1);
  const declared = events[0];
  if (
    retired?.type !== "PositionRetired" ||
    retired.stream.id !== command.position ||
    !(
      (events.length === 1 &&
        retired.v === 2 &&
        retired.payload.ended.by === "hand_over" &&
        retired.payload.ended.generation === command.generation) ||
      (events.length === 2 &&
        declared?.type === "PositionHandOverDeclared" &&
        declared.stream.id === command.position &&
        declared.payload.generation === command.generation)
    )
  ) {
    throw handledForAnother(command);
  }
  await host.wake.callAt(returnsDueAt(context.now));
  await returnUncollected(host, { position: command.position, context });
  return ok({ retiredIn: retired.payload.topologyVersion });
}

/**
 * End a drain at the request of an owner or admin, which retires the position, then return
 * its uncollected mail. A retry with
 * the same command id replays it, or its refusal; one by another person, or
 * for another position, throws, since a command id is not secret and is no
 * proof of permission. The boundary scopes the id to the person and the
 * position, so at the boundary such a retry is a bug.
 */
export function endDrain(host: EndHost, call: EndCall): Promise<Result<DrainEnded, EndDrainRefusal>> {
  return endPosition(host, call, "EndDrain");
}

type EndHost = Pick<Host, "storage" | "notify" | "wake">;
type EndCall = { readonly command: EndDrainAs; readonly context: CallContext };

/** A separate command name also keeps direct retries apart from an end of a drain. */
export function endSession(host: EndHost, call: EndCall): Promise<Result<DrainEnded, EndDrainRefusal>> {
  return endPosition(host, call, "EndSession");
}

async function endPosition(
  host: EndHost,
  call: EndCall,
  name: "EndDrain" | "EndSession",
): Promise<Result<DrainEnded, EndDrainRefusal>> {
  const { command, context } = call;
  await host.wake.callAt(returnsDueAt(context.now));
  const handled = await handle(host.storage, { handler: endHandler(name), command, context });
  if (!handled.ok) {
    const stored = handled.error;
    if (!(await judgedForPosition(stored, command.position)) || stored.endedBy !== command.endedBy.id) {
      throw handledForAnother(command);
    }
    // A retired position's uncollected mail goes back however it retired, so an end refused as
    // already done finishes a run of returns cut off partway, an apply's included.
    if (stored.code === "position_retired") await returnUncollected(host, { position: command.position, context });
    return err({ code: stored.code });
  }
  const [retired, ...rest] = handled.value.map((stored) => parsedPositionEvent(stored));
  if (
    retired?.type !== "PositionRetired" ||
    rest.length > 0 ||
    retired.stream.id !== command.position ||
    retired.assertedBy.kind !== "person" ||
    retired.assertedBy.id !== command.endedBy.id
  ) {
    throw handledForAnother(command);
  }
  await host.wake.callAt(returnsDueAt(context.now));
  await returnUncollected(host, { position: command.position, context });
  return ok({ position: command.position, retiredIn: retired.payload.topologyVersion });
}

/** The control plane ends the drain of `position` because its limit ran out. Its command id is the call's own. */
export type ExpireDrainFor = { readonly position: PositionId };

/**
 * Why an expiry is refused: the drain ended first, by a hand-over, a person or
 * an expiry before, so the position is retired; its time has not run out, or
 * its apply gave no limit; or it holds its key, which no mark of a drain finds.
 */
export type ExpireDrainRefusal =
  | { readonly code: "position_retired" }
  | { readonly code: "drain_not_expired" }
  | { readonly code: "position_not_draining" };

type StoredExpireDrainRefusal = ExpireDrainRefusal & { readonly position: PositionId };

const expireDrainRefusal: z.ZodType<StoredExpireDrainRefusal> = z.strictObject({
  code: z.enum(["position_retired", "drain_not_expired", "position_not_draining"]),
  position: storedPositionId,
});

const expireDrainHandler: Handler<ExpireDrain, StoredExpireDrainRefusal> = {
  name: "ExpireDrain",
  error: expireDrainRefusal,
  streams: (command) => ({ reads: [Position.stream(command.position)], writes: [Position.stream(command.position)] }),
  async writeIndexes(tx, { command, context, events }) {
    await indexGroupPositions(tx, events);
    await markReturnsDue(tx, { position: command.position, context });
  },
  async decide(models, command, context) {
    const { model } = await models.load(Position, command.position);
    const decided = model.expireDrain(command, context);
    if (decided.ok) return decided;
    switch (decided.error.code) {
      case "position_retired":
      case "drain_not_expired":
      case "position_not_draining":
        return err({ code: decided.error.code, position: command.position });
      default:
        throw new Error(`An expiry of a drain was refused as ${decided.error.code} for position ${command.position}`);
    }
  },
};

/**
 * End a drain whose limit ran out (25 Dec 2026, #297), as the alarm finds its
 * mark due or a caller rule finds a draining session's call past its
 * `drainEndsBy`: the expiry and the retirement, then the session's held
 * receive told, so its next ask meets the stop, then the uncollected mail
 * returned, giving `drain_expired`. A drain that ended first, refused as
 * `position_retired`, tells its session through notify and finishes its
 * returns, as a refused `endDrain` does: an expiry cut off after
 * its commit told no session, and a hand-over or a call to `endDrain` told
 * none either. The notice ends a receive only if it is still held when the run
 * comes: so a run of the alarm's retry, `DUE_RETRY` after an expiry it cut off,
 * ends one only where the host holds a receive longer than that, while the
 * drain's own mark, already due for an expiry a late call began and was cut
 * off in, or falling due soon after a hand-over or `endDrain`, may come well
 * within the hold; otherwise the session's next receive meets the stop;
 * every other refusal leaves the log as it is. Either way the position's
 * mark that its drain is due (`due`, kind `drain`) is taken away last, in a
 * transaction of its own, so a run cut off is run again by the alarm; a mark
 * that came before the drain's time is put back at that time, so the alarm
 * still expires it, and asked of wake. Each
 * call is a command of its own, under an id from the call context, since no
 * caller sends one: a second call for a drain expired is refused, and
 * changes nothing.
 */
export async function expireDrain(
  host: Pick<Host, "storage" | "notify" | "wake">,
  call: { readonly command: ExpireDrainFor; readonly context: CallContext },
): Promise<Result<DrainEnded, ExpireDrainRefusal>> {
  const { context } = call;
  const { position } = call.command;
  const made = commandId(context.newId());
  if (!made.ok) throw new Error(`The call context gave a new id that does not parse: ${made.error.code}`);
  await host.wake.callAt(returnsDueAt(context.now));
  const handled = await handle(host.storage, {
    handler: expireDrainHandler,
    command: { commandId: made.value, position },
    context,
  });
  if (!handled.ok) {
    const { position: judged, ...error } = handled.error;
    if (judged !== position) throw new Error(`A new command id ${made.value} was handled for another position`);
    if (error.code === "position_retired") {
      // An expiry cut off after its commit told no session, nor did a hand-over or `endDrain`, so the run that
      // finds the position retired tells it; that ends a receive still held when the run comes, as when the drain's
      // own mark is already due after an expiry a late call began, or falls due soon after a hand-over or
      // `endDrain`, but not, past the host's hold, at the retry a minute after one the alarm ran. A notice is a hint that may come twice.
      await host.notify.mailWaiting(position);
      await returnUncollected(host, { position, context });
    }
    // A mark that came before its drain's time is moved to that time, so the drain still expires by the alarm;
    // a mark for a drain with no limit, or for a position that does not drain, is taken away.
    const moved = await host.storage.transaction(async (tx) => {
      await clearDue(tx, { kind: "drain", stream: position });
      if (error.code !== "drain_not_expired") return undefined;
      const { state } = (await load(tx, Position, position)).model;
      if (state.status !== "draining" || state.drainEndsBy === undefined) return undefined;
      const at = drainDueAt(state.drainEndsBy);
      await markDue(tx, { kind: "drain", position, at });
      return at;
    });
    if (moved !== undefined) await host.wake.callAt(moved);
    return err(error);
  }
  const [expired, retired, ...rest] = handled.value.map((stored) => parsedPositionEvent(stored));
  if (
    expired?.type !== "PositionDrainExpired" ||
    retired?.type !== "PositionRetired" ||
    rest.length > 0 ||
    retired.stream.id !== position
  ) {
    throw new Error(`A new command id ${made.value} was handled for another command`);
  }
  await host.wake.callAt(returnsDueAt(context.now));
  // After the commit, as an apply that terminates tells its session: its held
  // receive ends, and its next ask meets the stop.
  await host.notify.mailWaiting(position);
  await returnUncollected(host, { position, context });
  await host.storage.transaction((tx) => clearDue(tx, { kind: "drain", stream: position }));
  return ok({ position, retiredIn: retired.payload.topologyVersion });
}

function parsedPositionEvent(stored: StoredEvent): StoredEvent & PositionEvent {
  if (stored.stream.kind !== Position.streamKind) {
    throw new Error(`A drain's end stored an event in a ${stored.stream.kind} stream`);
  }
  return parseEvent(Position, stored);
}

function handledForAnother(command: HandOver | EndDrainAs): Error {
  return new Error(`Command id ${command.commandId} was handled for another caller or position than this one`);
}

// A drain's end marks its position's returns due, in its own transaction, a
// retry's time after its own (`DUE_RETRY`): the operation runs the returns
// at once after the command, and the mark is for a run cut off before it took
// the mark away. The time is asked of wake before the command, so a command cut
// off between its commit and any later ask has still asked; a command refused,
// or cut off before it commits, costs one alarm that finds nothing due. It is
// asked again once the command is stored, since wake keeps one time: an
// earlier time waiting absorbs the first ask, and its alarm, coming before the
// command commits, finds no mark and asks for nothing. The second ask costs a
// read where the first still stands. What is left takes both: that alarm
// spends the first ask before the commit, and the run is then cut off before
// the second ask; either alone leaves a time waiting. Such a mark waits for
// `endDrain`, or for the next time wake is asked for in the
// workspace, whose alarm finds it due.
function markReturnsDue(
  tx: StorageTransaction,
  marked: { readonly position: PositionId; readonly context: CallContext },
): Promise<void> {
  return markDue(tx, { kind: "returns", position: marked.position, at: returnsDueAt(marked.context.now) });
}
