import { grantStands } from "../authority/authority.ts";
import { sessionHoldingOlder } from "../charter-told/charter-told.ts";
import { type GrantSet, grantSet } from "../grant-set/grant-set.ts";
import { openPositions } from "../group-positions/group-positions.ts";
import type { Host } from "../host/host.ts";
import type { Caller } from "../identity/identity.ts";
import { readOpenDirectives } from "../inbox/inbox.ts";
import type { MessageId } from "../message-id/message-id.ts";
import type { MessageSender } from "../message-party/message-party.ts";
import { load } from "../model/model.ts";
import { Position, type RemovalEnding } from "../position/position.ts";
import { type PositionHolding, readDrains, readHoldings } from "../position-holdings/position-holdings.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { type DrainingEntry, readDraining } from "../position-list/position-list.ts";
import { err, ok, type Result } from "../result/result.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import { type LimitRaiseRefusal, limitRaiseRefusal } from "../send-limit/send-limit.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import type { Duration, Instant } from "../time/time.ts";
import { checkedContents, type TooLarge } from "../topology/applied-size.ts";
import { heldKeys, type PlanHash, planHash } from "../topology/plan-hash.ts";
import {
  addedBackHolds,
  changedGroupRole,
  reapplyRefusal,
  type Termination,
  Topology,
  type TopologyChange,
  type TopologyError,
  topologyDiff,
} from "../topology/topology.ts";
import {
  compareText,
  type ListedGroup,
  listedGroups,
  type NormalisedPosition,
  normaliseTopology,
  type TopologyInvalid,
} from "../topology-document/topology-document.ts";
import type { PositionKey, TopologyName } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";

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
  /** The keys removed that the apply would terminate, as the apply takes them: absent for none. */
  readonly terminate?: Termination;
  /** The drain limit the apply would give, which the hash covers: absent for none (#297). */
  readonly drainLimit?: Duration;
};

type Member = Pick<NormalisedPosition, "key" | "team" | "role">;

/**
 * What an apply would do to a position of the version applied: `kept`, the
 * document holds its key, or `removed`, it does not. Whether its role or its
 * charter changes is the diff's to say.
 */
export type PlannedFate = "kept" | "removed";

/**
 * A position of the version applied, with what the apply would do to it and
 * what it holds now: whether a session is bound, when that session was last
 * heard from, how many of its deliveries have no processing ack, and how
 * many of those no session collected, which a removed position gives back to
 * their senders once it retires: at once with no session bound, or
 * terminated, and at the end of its drain otherwise (#326). `ending` says,
 * for a position the apply removes, whether it drains or is terminated, as
 * the apply would take the command's `terminate`; a position with no session
 * retires either way, its mail returned.
 */
export type PlannedPosition = PositionHolding & { readonly key: PositionKey } & (
    | { readonly fate: "kept" }
    | { readonly fate: "removed"; readonly ending: RemovalEnding }
  );

/**
 * A session the apply would leave holding a charter whose words differ from
 * its position's: the session each contact would then tell its charter
 * changed, judged by the same function (see `sessionHoldingOlder`). Since an
 * apply may change the teams, memberships and roles (#207), a plan that goes
 * through lists the sessions it would tell.
 */
export type OlderCharter = { readonly key: PositionKey; readonly generation: number };

/**
 * A directive that no grant of the new version covers, which the apply
 * would leave standing: a delivery of a directive with no processing ack, to
 * a position the document keeps, whose stamp names a grant that no grant of
 * the new version matches for its sender in the role it sent under and its
 * recipient as the new version places it. The file may remove the grant or
 * only move the recipient, so a listed directive is no proof that a grant is
 * removed; moving only the sender lists it just when the move takes the
 * grant with it. It still
 * stands (rule 3), so the plan lists it for a person to see; recalling one is
 * still to come. It names the message, its sender and its recipient, and
 * never carries the body. Its sender is a position: a person's directive
 * rests on the built-in grants of people's roles, which no document removes.
 */
export type StandingDirective = {
  readonly message: MessageId;
  readonly sender: { readonly key: PositionKey };
  readonly recipient: { readonly key: PositionKey };
  readonly sentAt: Instant;
};

/** Whether an apply over the plan's base would take a change or refuse it. */
export type ChangeMark = "taken" | "refused";

/** A change a plan lists, marked by the rule an apply refuses by (see `reapplyRefusal`). */
export type PlannedChange = TopologyChange & { readonly mark: ChangeMark };

/** What applying a document would reach, read from current state. */
export type PlanConsequences = {
  /** Numbered positions then open group positions, each in key order. */
  readonly positions: readonly PlannedPosition[];
  readonly olderCharters: readonly OlderCharter[];
  /** Numbered keys first, then open group keys. Each recipient’s deliveries stay in order. */
  readonly standingDirectives: readonly StandingDirective[];
  /**
   * Each position of the topology that drains now, with when it began, in
   * the order its apply created them: an earlier apply retired its key, so it
   * is of no version the plan lists, and its session may still be handing
   * its work over. A key the document adds back while it drains is refused.
   */
  readonly draining: readonly DrainingEntry[];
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
  readonly groups?: readonly PlannedGroup[];
  readonly consequences: PlanConsequences;
};

export type TopologyPlanError =
  | TooLarge
  | Extract<TopologyError, { code: "group_role_changed" | "group_draining" }>
  /**
   * The person is neither an owner nor an admin of the topology, or the topology was never
   * applied, so it has no owner: one code for both, so a person learns
   * nothing of a topology they do not own, not even whether it exists.
   */
  | { readonly code: "topology_plan_not_owner" }
  | TopologyInvalid
  /** The document names another topology than the one planned. */
  | { readonly code: "topology_name_mismatch" }
  /** The plan names a key to terminate that the document does not remove, as the apply refuses it. */
  | Extract<TopologyError, { readonly code: "topology_terminate_not_removed" }>
  /** The plan gives a drain limit and drains no key a session holds, as the apply refuses it (#297). */
  | Extract<TopologyError, { readonly code: "topology_drain_limit_unused" }>
  /** The document raises a limit the workspace's maker may not raise, or the host cannot tell now, as the apply refuses it (#470). */
  | LimitRaiseRefusal;

/**
 * A plan of applying the request's document over its topology's current
 * version. The person is judged first, from the topology's role bindings, as
 * listing its positions judges them, so one who holds neither role learns
 * nothing of the topology or of what is wrong with their document; then the
 * document, as an apply judges it.
 *
 * The changes are the diff an apply decides from (see `topologyDiff`), in
 * its order, so an apply that is refused names the first of them refused: a
 * key added is refused only while the position it had before drains. Each is marked taken or refused by the same function the
 * apply and its operation's look refuse by, from the holdings read by the
 * function the look reads by, so an apply on the plan's base by an owner,
 * with the plan's hash and no drain limit, goes through exactly when every
 * change is marked taken, while nothing changes between: the marks judge the
 * changes alone, and an apply judges its caller an owner before them. One
 * given a limit is also refused as `topology_drain_limit_unused` where it
 * drains no key, which the marks do not judge, and so is a plan given one
 * whose changes are all marked taken: the apply judges the changes first, so
 * a plan with one marked refused shows that mark instead.
 *
 * The consequences are read in the same transaction as the version: whether
 * a session was ever bound to each position of the version applied, from its
 * own stream; how many open deliveries it holds, and how many of those no
 * session collected, from its mailbox; every position of the topology that
 * drains, and since when, from the position list; and, for each position
 * the document keeps, every directive to it with no processing ack that no
 * grant of the new version covers, judged by the rule its send was
 * authorised by (see `grantStands`). A directive from or to a
 * position the document removes is not judged here: a removed position's mail
 * is the rule for removing positions. The hash covers the base version, the
 * document applied at it, the new document, the keys to terminate and the
 * keys removed a session holds, with its generation for a key to terminate
 * (see `planHash`).
 */
export function planTopology(
  host: Pick<Host, "storage">,
  call: { readonly request: PlanTopology; readonly now: Instant },
): Promise<Result<TopologyPlan, TopologyPlanError>> {
  const { topology, caller, document: given, terminate, drainLimit } = call.request;
  return host.storage.transaction(async (tx) => {
    const { model: bindings } = await load(tx, RoleBindings, topology);
    if (!bindings.mayManage(caller.id)) return err({ code: "topology_plan_not_owner" });
    const { model: applied } = await load(tx, Topology, topology);
    // Bindings come only from an apply, so a topology with bindings is applied.
    const before = applied.at(applied.version);
    if (before === undefined) throw new Error(`Topology ${topology} has an owner and no version applied`);
    const document = normaliseTopology(given);
    if (!document.ok) return document;
    if (document.value.topology !== topology) return err({ code: "topology_name_mismatch" });
    // Where the apply's look judges it: the last check on the document.
    const raised = limitRaiseRefusal(document.value, caller.standing?.raisesLimits);
    if (raised !== undefined) return err(raised);
    const joined = before.document.groups === undefined ? [] : await openPositions(tx, topology);
    const terminating = applied.terminating(
      { document: given, ...(terminate === undefined ? {} : { terminate }) },
      joined,
    );
    if (!terminating.ok) return terminating;
    for (const { key, id } of applied.groupDrainsFor(document.value)) {
      if ((await load(tx, Position, id)).model.state.status === "draining") return err({ code: "group_draining", key });
    }
    const changed = changedGroupRole(before, document.value, joined);
    if (changed !== undefined) return err(changed);
    const terminated = new Set(terminating.value);
    const kept = new Map<PositionKey, Member>(document.value.positions.map((position) => [position.key, position]));
    // A position can join after the last apply. Read the live index for both
    // sides of a directive, even when neither key is in the numbered map.
    const members = [...before.positions, ...joined];
    const keyOf = new Map(members.map(({ key, id }) => [id, key]));
    const groupsByKey = new Map<string, Pick<Member, "team" | "role">>(
      document.value.groups?.map((group) => [group.key, group]),
    );
    for (const { key } of joined) {
      const group = groupsByKey.get(key.slice(0, key.lastIndexOf(".")));
      if (group !== undefined) kept.set(key, { key, team: group.team, role: group.role });
    }
    const grants = grantSet(document.value);
    const holdings = await readHoldings(tx, members, call.now);
    // Each position removed, read as the apply's handler reads it, so the plan's hash and the apply's agree.
    const removedPositions = new Map<PositionId, Position>();
    const removed = applied.removedBy({ document: given }, joined);
    for (const { id } of removed) {
      removedPositions.set(id, (await load(tx, Position, id)).model);
    }
    const held = heldKeys(removed, terminating.value, (id) => removedPositions.get(id));
    if (held === undefined) throw new Error(`The plan of topology ${topology} read no position for a key it removes`);
    // A key added back is refused while its earlier position drains, as the apply refuses it.
    const holds = addedBackHolds(await readDrains(tx, applied.addedBackBy({ document: given })));
    const changes = topologyDiff(before.document, document.value).map((change) => ({
      ...change,
      mark: reapplyRefusal(change, holds) === undefined ? ("taken" as const) : ("refused" as const),
    }));
    // A key held and not terminated drains, as the apply decides it, so a plan gives no hash for a limit the apply
    // refuses. The apply judges the changes first, so a change marked refused is the refusal a plan shows.
    const drains = held.some((key) => key.generation === undefined);
    const applicable = changes.every(({ mark }) => mark === "taken");
    if (drainLimit !== undefined && !drains && applicable) {
      return err({ code: "topology_drain_limit_unused" });
    }
    // A refused change takes precedence in apply. Show its mark here too.
    if (applicable) {
      const contents = checkedContents({
        version: applied.version + 1,
        document: document.value,
        grants,
        previous: before.positions,
        previousGroups: before.groups,
        joined,
        terminated: held.filter((entry) => entry.generation !== undefined).map(({ key }) => key),
        person: caller.id,
        limited: drainLimit !== undefined,
      });
      if (!contents.ok) return contents;
    }
    const positions: PlannedPosition[] = [];
    const standingDirectives: StandingDirective[] = [];
    const olderCharters: OlderCharter[] = [];
    const planned = { version: applied.version + 1, document: document.value, grants };
    // One after another: calls on one storage transaction are never made together.
    for (const { key } of members) {
      const holding = holdings.get(key);
      if (holding === undefined) throw new Error(`The holdings of topology ${topology} leave out ${key}`);
      positions.push(
        kept.has(key)
          ? { key, fate: "kept", ...holding }
          : { key, fate: "removed", ending: terminated.has(key) ? "terminate" : "drain", ...holding },
      );
    }
    for (const { key, id } of members) {
      const recipient = kept.get(key);
      if (recipient === undefined) continue;
      const older = await sessionHoldingOlder(tx, {
        position: id,
        current: { bindings, charter: planned, membership: { team: recipient.team, role: recipient.role } },
      });
      if (older !== undefined) olderCharters.push({ key, generation: older.generation });
      const standing = await standingTo(tx, { now: call.now, position: id, recipient, grants, keyOf, kept });
      standingDirectives.push(...standing);
    }
    const groups = plannedGroups(listedGroups(before.document), listedGroups(document.value), joined);
    return ok({
      ...(groups.length === 0 ? {} : { groups }),
      topology,
      baseVersion: applied.version,
      hash: await planHash({
        baseVersion: applied.version,
        applied: before.document,
        document: document.value,
        terminated: terminating.value,
        held,
        ...(drainLimit === undefined ? {} : { drainLimit }),
      }),
      changes,
      consequences: { positions, olderCharters, standingDirectives, draining: await readDraining(tx, topology) },
    });
  });
}

/**
 * The directives to `position`, which the new document keeps as `recipient`,
 * that no grant in `grants` covers. Each is judged by `grantStands` with the
 * sender's membership stamped when it was sent and the recipient's membership
 * in the new document. A person's directive is never
 * judged, since its grant is built in, and one whose sender is a position the
 * document removes is left to the rule for removing positions.
 */
async function standingTo(
  tx: StorageTransaction,
  to: {
    readonly position: PositionId;
    readonly now: Instant;
    readonly recipient: Member;
    readonly grants: GrantSet;
    readonly keyOf: ReadonlyMap<PositionId, PositionKey>;
    readonly kept: ReadonlyMap<PositionKey, Member>;
  },
): Promise<readonly StandingDirective[]> {
  const { position, recipient, grants, keyOf, kept } = to;
  const membership = { team: recipient.team, role: recipient.role };
  const listed: StandingDirective[] = [];
  for (const directive of await readOpenDirectives(tx, position, to.now)) {
    const sender = keptSender(directive.sender, { keyOf, kept });
    if (sender === undefined) continue;
    if (grantStands(grants, { relied: directive.relied, recipient: [membership] })) continue;
    listed.push({ message: directive.message, sender, recipient: { key: recipient.key }, sentAt: directive.createdAt });
  }
  return listed;
}

/**
 * The key of a directive's sender when the plan judges its directive: a
 * position the document keeps. A position not of the version applied is not
 * kept either, so a later removal of positions leaves its directives to the
 * rule for removing positions. A person's directive is never judged: its grant
 * is built in, and `grantStands` would always find it.
 */
function keptSender(
  sender: MessageSender,
  positions: {
    readonly keyOf: ReadonlyMap<PositionId, PositionKey>;
    readonly kept: ReadonlyMap<PositionKey, Member>;
  },
): StandingDirective["sender"] | undefined {
  switch (sender.kind) {
    case "position": {
      const key = positions.keyOf.get(sender.position);
      return key !== undefined && positions.kept.has(key) ? { key } : undefined;
    }
    case "person":
      return undefined;
    default:
      return unreachable(sender);
  }
}

type PlannedGroup = ListedGroup & { readonly open: number; readonly change: "added" | "kept" | "changed" | "removed" };

/** Keep group entries separate from position changes. A released CLI
 * reads the latter with a closed list of change kinds. */
function plannedGroups(
  before: readonly ListedGroup[],
  after: readonly ListedGroup[],
  joined: readonly { readonly key: PositionKey }[],
): readonly PlannedGroup[] {
  const open = (group: ListedGroup) => joined.filter(({ key }) => key.startsWith(`${group.key}.`)).length;
  const previous = new Map(before.map((group) => [group.key, group]));
  const groups: PlannedGroup[] = after.map((group) => {
    const prior = previous.get(group.key);
    previous.delete(group.key);
    const change =
      prior === undefined ? "added" : prior.role === group.role && prior.ceiling === group.ceiling ? "kept" : "changed";
    return { ...group, open: open(group), change };
  });
  for (const group of previous.values()) groups.push({ ...group, open: open(group), change: "removed" });
  return groups.sort((a, b) => compareText(a.key, b.key));
}
