import type { StoredEvent } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import { readOutcome } from "../handler/command-outcome.ts";
import { type Handler, handle } from "../handler/handler.ts";
import { load } from "../model/model.ts";
import { Position } from "../position/position.ts";
import { readDrains, readHoldings } from "../position-holdings/position-holdings.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import type { Storage, StorageTransaction } from "../storage/storage.ts";
import { normaliseTopology } from "../topology-document/topology-document.ts";
import { type PlanHash, planHash } from "./plan-hash.ts";
import { type ApplyTopology, removalHolds, Topology, type TopologyError, topologyError } from "./topology.ts";
import { applyPositionVersions, bindFirstOwner, createPositions, retirePositions } from "./topology-policies.ts";

// Thin: declare the topology's stream, its role bindings and the position of
// each key the command names as removed, load them and ask the topology to
// decide, the bindings telling it who owns it and each position whether a
// session holds it. The kernel appends what it returns, then, in the same
// transaction, creates the positions the apply adds, binds the first owner of
// a first apply, carries the positions it keeps to its version and retires
// each key it removes, through the policies, in that order. A command that
// names a plan's hash is given the hash its document has on the current
// version, taken here since a digest is asynchronous and the decision is not.
const applyTopologyHandler: Handler<ApplyTopology, TopologyError> = {
  name: "ApplyTopology",
  error: topologyError,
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
    const currentHash = await currentPlanHash(topology, command);
    return topology.apply(command, {
      bindings,
      context,
      removing,
      addingBack,
      ...(currentHash === undefined ? {} : { currentHash }),
    });
  },
  policies: [createPositions, bindFirstOwner, applyPositionVersions, retirePositions],
};

/**
 * Applies a topology document: looks first, then handles the command.
 *
 * The look, in a transaction of its own, reads the topology and names in the
 * command the position of each key its document removes, since the handler
 * declares their streams before it loads anything. It then reads what holds
 * each, by the function the plan reads by, and refuses a removal held by mail
 * as the decision would order it, storing nothing, so the same command goes
 * through once the mail is acked. Mail is not the topology's rule: the
 * refusal lasts only until step 8c returns what a retired position holds,
 * which takes the look away (ruled on #247, 23 Dec 2026). A message that
 * lands between the look and the command stays with the retired position;
 * that race is accepted. Mail there before the look is not: when the look
 * stops at a refusal it leaves to the decision while a key removed holds
 * mail, it marks the command `mailUnjudged`, and the decision refuses it if
 * that refusal is gone by then (23 Dec 2026). A command id with an outcome
 * stored is not looked at: `handle` replays it whatever the command holds.
 */
export async function applyTopology(
  storage: Storage,
  call: {
    readonly command: Omit<ApplyTopology, "removing" | "addingBack" | "mailUnjudged">;
    readonly context: CallContext;
  },
): Promise<Result<readonly StoredEvent[], TopologyError>> {
  const looked = await storage.transaction((tx) => look(tx, call.command));
  if (!looked.ok) return looked;
  return handle(storage, {
    handler: applyTopologyHandler,
    command: { ...call.command, ...looked.value },
    context: call.context,
  });
}

/** What the look names in the command, or a removal's refusal for the mail it holds. */
type Looked = Pick<ApplyTopology, "removing" | "addingBack" | "mailUnjudged">;

/** The ids the command removes and whether mail was left unjudged, or a removal's refusal for the mail it holds. */
async function look(
  tx: StorageTransaction,
  command: Omit<ApplyTopology, "removing" | "addingBack" | "mailUnjudged">,
): Promise<Result<Looked, TopologyError>> {
  if ((await readOutcome(tx, command.commandId)) !== undefined) return ok({ removing: [], addingBack: [] });
  const { model: topology } = await load(tx, Topology, command.topology);
  const { model: bindings } = await load(tx, RoleBindings, command.topology);
  const removed = topology.removedBy(command);
  const addedBack = topology.addedBackBy(command);
  const named: ApplyTopology = {
    ...command,
    removing: removed.map(({ id }) => id),
    addingBack: addedBack.map(({ id }) => id),
  };
  const holds = removalHolds(await readHoldings(tx, removed), await readDrains(tx, addedBack));
  const currentHash = await currentPlanHash(topology, named);
  const refusal = topology.refusal(named, {
    bindings,
    holds,
    ...(currentHash === undefined ? {} : { currentHash }),
  });
  // Every other refusal is the decision's to give and store.
  if (refusal?.code === "topology_reapply_not_supported" && refusal.detail?.change === "position_removed") {
    if ("heldBy" in refusal.detail && refusal.detail.heldBy === "mail") return err(refusal);
  }
  // A key removed held mail, and yet the look gave no refusal of mail's: a
  // refusal of another kind came first, so the mail was not judged. The
  // decision, which is given no mail, must not retire on it should that
  // refusal be gone by the command.
  const unjudged = [...holds.values()].includes("mail");
  const { removing, addingBack } = named;
  return ok(unjudged ? { removing, addingBack, mailUnjudged: true } : { removing, addingBack });
}

/**
 * The hash the command's document has on the topology's current version, for
 * a command that names a plan's hash; undefined for one that names none, or
 * whose document does not read, which the decision refuses first.
 */
async function currentPlanHash(topology: Topology, command: ApplyTopology): Promise<PlanHash | undefined> {
  if (command.planHash === undefined) return undefined;
  const document = normaliseTopology(command.document);
  if (!document.ok) return undefined;
  const applied = topology.at(topology.version)?.document;
  return planHash({
    baseVersion: topology.version,
    ...(applied === undefined ? {} : { applied }),
    document: document.value,
  });
}
