import type { Host } from "../host/host.ts";
import type { Caller } from "../identity/identity.ts";
import { countOutstanding } from "../inbox/inbox.ts";
import { load } from "../model/model.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { POSITION_LIST_PAGE_MAX, readPositionList } from "../position-list/position-list.ts";
import { err, ok, type Result } from "../result/result.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import { type PlanHash, planHash } from "../topology/plan-hash.ts";
import { reapplyRefuses, Topology, type TopologyChange, topologyDiff } from "../topology/topology.ts";
import { normaliseTopology, type TopologyInvalid } from "../topology-document/topology-document.ts";
import type { PositionKey, TopologyName } from "../topology-document/topology-names.ts";

// A plan: what applying a document over a topology's current version would
// change, and what it would reach, for an owner to see before applying. A
// read, not a command: it takes no command id and no new ids, appends nothing
// and stores no outcome. It names keys, never ids, since a key it adds is
// given its id only by the apply, from the apply's own call.

/** Plan applying `document` over `topology`'s current version, for the person `caller`. */
export type PlanTopology = {
  readonly topology: TopologyName;
  readonly caller: Extract<Caller, { readonly kind: "person" }>;
  /** The topology file's parsed form, as an apply takes it. */
  readonly document: unknown;
};

/**
 * What an apply would do to a position of the version applied: `kept`, the
 * document holds its key, or `removed`, it does not. Whether its role or its
 * charter changes is the diff's to say.
 */
export type PlannedFate = "kept" | "removed";

/** A position of the version applied, with what the apply would do to it and what it holds now. */
export type PlannedPosition = {
  readonly key: PositionKey;
  readonly fate: PlannedFate;
  /** Whether a session is bound to the position. */
  readonly bound: boolean;
  /** How many of its deliveries have no processing ack. */
  readonly outstanding: number;
};

/**
 * A session the apply would leave holding an older charter than its
 * position's. No apply that goes through changes a charter yet, so a plan's
 * list of them is empty until charters may change.
 */
export type OlderCharter = { readonly key: PositionKey; readonly generation: number };

/** Whether an apply over the plan's base would take a change or refuse it. */
export type ChangeMark = "taken" | "refused";

/** A change a plan lists, marked by the rule an apply refuses by (see `reapplyRefuses`). */
export type PlannedChange = TopologyChange & { readonly mark: ChangeMark };

/** What applying a document would reach, read from current state. */
export type PlanConsequences = {
  /** Each position of the version applied, in key order. */
  readonly positions: readonly PlannedPosition[];
  readonly olderCharters: readonly OlderCharter[];
};

/**
 * A plan of an apply: the version it would replace, the hash an apply may
 * name to be refused if either has moved, every change the document makes
 * and what it would reach.
 */
export type TopologyPlan = {
  readonly topology: TopologyName;
  readonly baseVersion: number;
  readonly hash: PlanHash;
  readonly changes: readonly PlannedChange[];
  readonly consequences: PlanConsequences;
};

export type TopologyPlanError =
  /**
   * The person is not an owner of the topology, or the topology was never
   * applied, so it has no owner: one code for both, so a person learns
   * nothing of a topology they do not own, not even whether it exists.
   */
  | { readonly code: "topology_plan_not_owner" }
  | TopologyInvalid
  /** The document names another topology than the one planned. */
  | { readonly code: "topology_name_mismatch" };

/**
 * A plan of applying the request's document over its topology's current
 * version. The person is judged first, from the topology's role bindings, as
 * listing its positions judges them, so one who is not an owner learns
 * nothing of the topology or of what is wrong with their document; then the
 * document, as an apply judges it.
 *
 * The changes are the diff an apply decides from (see `topologyDiff`), in
 * its order, so an apply that is refused names the first of them that is not
 * a key added. Each is marked taken or refused by the same function the
 * apply refuses by, so an apply on the plan's base by an owner, with the
 * plan's hash, goes through exactly when every change is marked taken: the
 * marks judge the changes alone, and an apply judges its caller an owner
 * before them. The consequences are read in the same transaction as the
 * version: whether each position of the version applied has a session bound,
 * from the position list, and how much outstanding mail it holds, from its
 * mailbox. The hash covers the base version, the document applied at it and
 * the new document alone (see `planHash`).
 */
export function planTopology(
  host: Pick<Host, "storage">,
  call: { readonly request: PlanTopology },
): Promise<Result<TopologyPlan, TopologyPlanError>> {
  const { topology, caller, document: given } = call.request;
  return host.storage.transaction(async (tx) => {
    const { model: bindings } = await load(tx, RoleBindings, topology);
    if (!bindings.holds(caller.id, "owner")) return err({ code: "topology_plan_not_owner" });
    const { model: applied } = await load(tx, Topology, topology);
    // Bindings come only from an apply, so an owner's topology is applied.
    const before = applied.at(applied.version);
    if (before === undefined) throw new Error(`Topology ${topology} has an owner and no version applied`);
    const document = normaliseTopology(given);
    if (!document.ok) return document;
    if (document.value.topology !== topology) return err({ code: "topology_name_mismatch" });
    const kept = new Set(document.value.positions.map(({ key }) => key));
    const bound = await boundPositions(tx, topology);
    const positions: PlannedPosition[] = [];
    // One after another: calls on one storage transaction are never made together.
    for (const { key, id } of before.positions) {
      positions.push({
        key,
        fate: kept.has(key) ? "kept" : "removed",
        bound: bound.has(id),
        outstanding: await countOutstanding(tx, { kind: "position", position: id }),
      });
    }
    return ok({
      topology,
      baseVersion: applied.version,
      hash: await planHash({ baseVersion: applied.version, applied: before.document, document: document.value }),
      changes: topologyDiff(before.document, document.value).map((change) => ({
        ...change,
        mark: reapplyRefuses(change) ? "refused" : "taken",
      })),
      consequences: { positions, olderCharters: [] },
    });
  });
}

/** The positions of `topology` with a session bound, read from the whole position list. */
async function boundPositions(tx: StorageTransaction, topology: TopologyName): Promise<ReadonlySet<PositionId>> {
  const bound = new Set<PositionId>();
  for (let after = 0; ; ) {
    const page = await readPositionList(tx, { topology, after, limit: POSITION_LIST_PAGE_MAX });
    for (const entry of page.entries) if (entry.generation !== undefined) bound.add(entry.position);
    if (!page.more) return bound;
    after = page.next;
  }
}
