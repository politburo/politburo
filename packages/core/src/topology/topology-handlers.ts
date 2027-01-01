import { returnUncollected, uncollectedAt } from "../delivery-return/delivery-return.ts";
import { type Due, drainDueAt, markDue, returnsDueAt } from "../due/due.ts";
import type { StoredEvent } from "../event/event.ts";
import { indexGroupPositions, openPositions } from "../group-positions/group-positions.ts";
import type { CallContext } from "../handler/call-context.ts";
import { readOutcome } from "../handler/command-outcome.ts";
import { type Handler, handle, sameCommandRetried } from "../handler/handler.ts";
import type { Host, PageHost } from "../host/host.ts";
import { load, parseEvent } from "../model/model.ts";
import { Position } from "../position/position.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import { type LimitRaiseRefusal, limitRaiseRefusal } from "../send-limit/send-limit.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import { addDuration, type Instant } from "../time/time.ts";
import { normaliseTopology } from "../topology-document/topology-document.ts";
import { type ApplyRefusal, answerOf, keptOf, type StoredApplyRefusal, storedApplyRefusal } from "./apply-refusal.ts";
import { heldKeys, type PlanHash, planHash } from "./plan-hash.ts";
import { type ApplyTopology, type PositionIdEntry, Topology } from "./topology.ts";
import { applyPositionVersions, bindFirstOwner, createPositions, retirePositions } from "./topology-policies.ts";

// Thin: declare the topology's stream, its role bindings and the position of
// each key the command names as removed, load them and ask the topology to
// decide, the bindings telling it who owns it and each position whether a
// session holds it. The kernel appends what it returns, then, in the same
// transaction, creates the positions the apply adds, binds the first owner of
// a first apply, carries the positions it keeps to its version and drains,
// terminates or retires each key it removes, through the policies, in that
// order. A command that
// names a plan's hash is given the hash its document has on the current
// version, taken here since a digest is asynchronous and the decision is not.
// What it keeps of a refusal is `keptOf`'s, and the operation answers it
// through `answerOf` (#413).
const applyTopologyHandler: Handler<ApplyTopology, StoredApplyRefusal> = {
  name: "ApplyTopology",
  error: storedApplyRefusal,
  streams: (command) => ({
    reads: [
      Topology.stream(command.topology),
      RoleBindings.stream(command.topology),
      ...command.removing.map((id) => Position.stream(id)),
      ...command.addingBack.map((id) => Position.stream(id)),
    ],
    writes: [Topology.stream(command.topology)],
  }),
  async decide(models, command, context) {
    const { model: topology } = await models.load(Topology, command.topology);
    const { model: bindings } = await models.load(RoleBindings, command.topology);
    const removing = new Map<PositionId, Position>();
    // One after another: calls on one storage transaction are never made together.
    for (const id of command.removing) removing.set(id, (await models.load(Position, id)).model);
    const addingBack = new Map<PositionId, Position>();
    for (const id of command.addingBack) addingBack.set(id, (await models.load(Position, id)).model);
    const joined =
      topology.at(topology.version)?.document.groups === undefined
        ? []
        : await models.readIndex((tx) => openPositions(tx, command.topology));
    const currentHash = await currentPlanHash(topology, command, removing, joined);
    const decided = topology.apply(command, {
      joined,
      bindings,
      context,
      removing,
      addingBack,
      ...(currentHash === undefined ? {} : { currentHash }),
    });
    return decided.ok ? decided : err(await keptOf(decided.error));
  },
  // Judged by the decision's own rule for who may apply, so a retry is given
  // back only where a new command would pass it.
  async judgeRetry(models, command, earlier) {
    const applied = (event: StoredEvent) =>
      event.stream.kind === Topology.streamKind && event.stream.id === command.topology;
    sameCommandRetried({ handler: "ApplyTopology", command }, earlier, applied);
    const { model: topology } = await models.load(Topology, command.topology);
    const { model: bindings } = await models.load(RoleBindings, command.topology);
    return topology.admits(bindings, command.appliedBy);
  },
  policies: [createPositions, bindFirstOwner, applyPositionVersions, retirePositions],
  // A drain given a limit is marked due at its expiry in the apply's own
  // transaction, so no drain is left unmarked and the alarm ends it (#297),
  // and each position the apply retires has its returns marked due a retry
  // after the apply, so the alarm finishes a run of them cut off (#330).
  writeIndexes: async (tx, { events, context }) => {
    // One after another: calls on one storage transaction are never made together.
    await indexGroupPositions(tx, events);
    for (const due of drainsDue(events)) await markDue(tx, due);
    for (const position of retiredBy(events)) {
      await markDue(tx, { kind: "returns", position, at: returnsDueAt(context.now) });
    }
  },
};

/**
 * The drain marks an apply's outcome makes due: one for each position its
 * policy drained with a limit, at the millisecond after its `drainEndsBy`.
 * A termination drains with no limit, so it makes none.
 */
function drainsDue(outcome: readonly StoredEvent[]): readonly Due[] {
  const due: Due[] = [];
  for (const stored of outcome) {
    if (stored.stream.kind !== Position.streamKind) continue;
    const event = parseEvent(Position, stored);
    if (event.type !== "PositionDrainApplied" || event.payload.drainEndsBy === undefined) continue;
    const position = positionId(event.stream.id);
    if (!position.ok) throw new Error(`An apply drained a position whose id does not parse: ${event.stream.id}`);
    due.push({ kind: "drain", position: position.value, at: drainDueAt(event.payload.drainEndsBy) });
  }
  return due;
}

/** The earliest of the drain marks an apply's outcome makes due, or undefined for none. */
function earliestDrainDue(outcome: readonly StoredEvent[]): Instant | undefined {
  let earliest: Instant | undefined;
  for (const { at } of drainsDue(outcome)) if (earliest === undefined || at < earliest) earliest = at;
  return earliest;
}

/** What an apply did: its stored events, and how many deliveries its retired positions still hold uncollected. */
export type AppliedTopology = {
  readonly events: readonly StoredEvent[];
  /**
   * The deliveries still uncollected at the positions the apply retired, once
   * its returns ran: 0 unless a return was refused by a race, which the
   * same apply sent again, or a call to `endDrain`, runs once more.
   */
  readonly unreturned: number;
  /** Group retirements store ids only. Recover their immutable keys for the apply answer, including on replay. */
  readonly terminatedGroupKeys: readonly string[];
};

/**
 * Applies a topology document: looks first, handles the command, then
 * returns the uncollected mail of each position the apply retired.
 *
 * The look, in a transaction of its own, reads the topology and names in the
 * command the position of each key its document removes and the earlier
 * position of each key it adds back, since the handler declares their
 * streams before it loads anything. A command id with an outcome stored is
 * not looked at: `handle` replays it whatever the command holds.
 *
 * The returns follow the command, one each, since no handler writes several
 * delivery streams (#259, 24 Dec 2026): a position retired with no session
 * gives its mail back as `no_session`, and one terminated as `owner_ended`,
 * each reading its reason from the position. They run after a replay too, so
 * the same apply sent again finishes a run cut off partway. The command marks
 * each retired position's returns due a retry after it, as a drain's end
 * does, so the alarm finishes a run cut off with no apply sent again (#330):
 * wake is asked for that time before the command when the look names a key
 * removed, and again once it is stored when it retired a position.
 *
 * Before the returns, the host's notify is told of each position terminated,
 * so its session's held receive ends and its next answer is the stop; a
 * replay tells it again, a notice being a hint.
 */
export async function applyTopology(
  host: PageHost & Pick<Host, "notify" | "wake">,
  call: {
    readonly command: Omit<ApplyTopology, "removing" | "addingBack">;
    readonly context: CallContext;
  },
): Promise<Result<AppliedTopology, ApplyRefusal>> {
  const { storage } = host;
  // A limit's drains are due at the call's time plus the limit, so wake is
  // asked before the command, as a drain's end asks for its returns: an apply
  // cut off between its commit and the ask after it has still asked. One
  // refused, a person's who owns nothing included since the ask comes before
  // anything is judged, or that drains with no session to hold the key, costs
  // an alarm that finds no mark and asks for nothing more.
  const { drainLimit } = call.command;
  if (drainLimit !== undefined) await host.wake.callAt(drainDueAt(addDuration(call.context.now, drainLimit)));
  const looked = await storage.transaction((tx) => look(tx, call.command));
  if (!looked.ok) return looked;
  // Before the command, as a drain's end asks, so an apply cut off between its
  // commit and the ask after it has still asked. Only a key removed can
  // retire, so an apply that removes none asks nothing; one refused, or that
  // only drains, costs an alarm that finds no mark of its returns.
  const returnsDue = returnsDueAt(call.context.now);
  if (looked.value.removing.length > 0) await host.wake.callAt(returnsDue);
  const handled = await handle(host, {
    handler: applyTopologyHandler,
    command: { ...call.command, ...looked.value },
    context: call.context,
  });
  if (!handled.ok) return err(await answerOf(handled.error, call.command));
  // Asked again for the earliest drain marked, after the commit, since wake
  // keeps one time and an earlier one waiting absorbed the first ask; a
  // replay, whose call time is not the apply's, asks for the stored time.
  const drainDue = earliestDrainDue(handled.value);
  if (drainDue !== undefined) await host.wake.callAt(drainDue);
  // Asked again for the returns once the command is stored, for the same
  // reason. A replay, which looked at nothing, asks only here, a retry after
  // its own call: its returns take the mark away when they finish, and a
  // mark one cut off leaves, at the first call's time, is due by that alarm.
  const retired = retiredBy(handled.value);
  if (retired.length > 0) await host.wake.callAt(returnsDue);
  // After the commit, and before the returns, which can take long: the
  // session of a position terminated is told at once, so its held receive
  // ends and its next answer is the stop (#259). A drained position's session
  // is told its drain by its next answer as before.
  for (const position of terminatedBy(handled.value)) await host.notify.mailWaiting(position);
  let unreturned = 0;
  // One after another: each return is a command of its own.
  for (const position of retired) {
    await returnUncollected(host, { position, context: call.context });
    unreturned += await storage.transaction(async (tx) => uncollectedAt(tx, position));
  }
  const terminatedGroupKeys: string[] = [];
  const first = handled.value[0];
  if (first !== undefined) {
    const { groupsRetired } = parseEvent(Topology, first).payload;
    const ids = groupsRetired.flatMap((group) => group.terminated);
    if (ids.length)
      await storage.transaction(async (tx) => {
        for (const id of ids) {
          const { state } = (await load(tx, Position, id)).model;
          if (state.status !== "retired") throw new Error("An apply terminated a group position that has not retired");
          terminatedGroupKeys.push(state.key);
        }
      });
  }
  return ok({ events: handled.value, unreturned, terminatedGroupKeys: terminatedGroupKeys.sort() });
}

/**
 * The ids the command removes and adds back, as the topology read now names
 * them; or the refusal of an apply by anyone but an owner, whether the
 * topology was applied or not, whose start the host cannot judge now, so the
 * wait says nothing of whether the name is used (#420); or, for a caller the
 * decision would admit, the refusal of a document that raises a limit the
 * workspace's maker may not raise, or that waits while the host cannot tell
 * whether they may (#470). Each stores nothing, so the same command id goes
 * through once the host can, or once the owner allows it. It judges in the
 * decision's order and gives only its own refusals, leaving the others to
 * the decision: the applier first, then, for the limits, a base that is
 * current and a document that reads and names this topology, so the
 * decision's refusal of any of those comes first; the bound is the last
 * check on the document, before those that need the positions it removes.
 * The decision judges the bound again, since an apply or a binding between
 * can make a file this passed over judgeable, and refuses one that raises a
 * limit as `topology_version_moved`.
 */
async function look(
  tx: StorageTransaction,
  command: Omit<ApplyTopology, "removing" | "addingBack">,
): Promise<
  Result<
    Pick<ApplyTopology, "removing" | "addingBack">,
    Extract<ApplyRefusal, { code: "topology_start_unknown" }> | LimitRaiseRefusal
  >
> {
  if ((await readOutcome(tx, command.commandId)) !== undefined) return ok({ removing: [], addingBack: [] });
  const { model: topology } = await load(tx, Topology, command.topology);
  const { model: bindings } = await load(tx, RoleBindings, command.topology);
  const admitted = topology.admits(bindings, command.appliedBy);
  if (!admitted.ok && admitted.error.code === "topology_start_unknown") return err(admitted.error);
  const document = normaliseTopology(command.document);
  const reads = document.ok && document.value.topology === command.topology;
  if (admitted.ok && command.baseVersion === topology.version && document.ok && reads) {
    const refused = limitRaiseRefusal(document.value, command.appliedBy.standing?.raisesLimits);
    if (refused !== undefined) return err(refused);
  }
  const joined =
    topology.at(topology.version)?.document.groups === undefined ? [] : await openPositions(tx, command.topology);
  const drains = document.ok ? topology.groupDrainsFor(document.value) : [];
  return ok({
    removing: topology.removedBy(command, joined).map(({ id }) => id),
    addingBack: [...topology.addedBackBy(command), ...drains].map(({ id }) => id),
  });
}

/** Each position an apply's outcome retired, in its order: those its policy retired or terminated. */
function retiredBy(outcome: readonly StoredEvent[]): readonly PositionId[] {
  return positionsWith(outcome, "PositionRetired");
}

/**
 * The positions an apply terminated: those it drained and retired at once,
 * which only a key named to terminate with a session bound is. A key retired
 * with no session bound is never drained.
 */
function terminatedBy(outcome: readonly StoredEvent[]): readonly PositionId[] {
  const drained = new Set(positionsWith(outcome, "PositionDrainApplied"));
  return retiredBy(outcome).filter((position) => drained.has(position));
}

function positionsWith(outcome: readonly StoredEvent[], type: string): readonly PositionId[] {
  return outcome
    .filter((event) => event.stream.kind === Position.streamKind && event.type === type)
    .map((event) => {
      const id = positionId(event.stream.id);
      if (!id.ok)
        throw new Error(`An apply wrote a ${type} for a position whose id does not parse: ${event.stream.id}`);
      return id.value;
    });
}

/**
 * The hash the command's document has on the topology's current version, for
 * a command that names a plan's hash; undefined for one that names none, or
 * whose document does not read, names a key to terminate that it does not
 * remove, or names other positions as removed than the version's, which the
 * decision refuses first.
 */
async function currentPlanHash(
  topology: Topology,
  command: ApplyTopology,
  removing: ReadonlyMap<PositionId, Position>,
  joined: readonly PositionIdEntry[],
): Promise<PlanHash | undefined> {
  if (command.planHash === undefined) return undefined;
  const document = normaliseTopology(command.document);
  if (!document.ok) return undefined;
  const terminated = topology.terminating(command, joined);
  if (!terminated.ok) return undefined;
  const held = heldKeys(topology.removedBy(command, joined), terminated.value, (id) => removing.get(id));
  if (held === undefined) return undefined;
  const applied = topology.at(topology.version)?.document;
  return planHash({
    baseVersion: topology.version,
    ...(applied === undefined ? {} : { applied }),
    document: document.value,
    terminated: terminated.value,
    held,
    ...(command.drainLimit === undefined ? {} : { drainLimit: command.drainLimit }),
  });
}
