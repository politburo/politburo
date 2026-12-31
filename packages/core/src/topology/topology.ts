import { z } from "zod";
import type { NewEvent, StoredEvent, StreamRef } from "../event/event.ts";
import { type GrantSet, grantSet, storedGrantSet } from "../grant-set/grant-set.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { Command } from "../handler/handler.ts";
import type { Caller, RecordedPerson } from "../identity/identity.ts";
import type { EventBody } from "../model/model.ts";
import type { Position } from "../position/position.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import type { RoleBindings } from "../role-bindings/role-bindings.ts";
import {
  type LimitPlace,
  type LimitStanding,
  limitRaiseRefusal,
  limitStanding,
  ownSetting,
} from "../send-limit/send-limit.ts";
import { addDuration, type Duration, type Instant, storedInstant } from "../time/time.ts";
import {
  compareText,
  type GroupDocument,
  LIMIT_NAMES,
  type LimitName,
  type NormalisedTopology,
  normaliseTopology,
  POSITION_COUNT_MAX,
  storedGroupDocument,
  storedGroupKey,
  storedNormalisedTopology,
  storedNormalisedTopologyBeforeLimits,
  storedNumberedKey,
  storedPositionKey,
  storedTopologyInvalid,
  type TopologyInvalid,
  type TopologyIssueCode,
  topologyIssueCode,
} from "../topology-document/topology-document.ts";
import type { GroupKey, PositionKey, TopologyName } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import { checkedContents, type TooLarge } from "./applied-size.ts";
import { type PlanHash, storedPlanHash } from "./plan-hash.ts";
import {
  upcastTopologyAppliedV1,
  upcastTopologyAppliedV2,
  upcastTopologyAppliedV3,
  upcastTopologyAppliedV4,
  upcastTopologyAppliedV5,
  upcastTopologyAppliedV6,
} from "./topology-upcasters.ts";

// The structure of one topology, as applied versions in its own stream. Each
// apply records what it decided and what it computed: the normalised
// document, the grant set worked out from it, the id of every position key
// and which keys the apply added, kept, retired and terminated. Replay reads
// them all from the event and never works them out again. It keeps every
// version it applied, not only the latest, since a session bound at one
// version is given that version's charter after another applies.

/** Who applied a topology: a person the host identified. */
export type Applier = Extract<Caller, { readonly kind: "person" }>;

/** A position key and the id made for it when it first appeared. */
export type PositionIdEntry = { readonly key: PositionKey; readonly id: PositionId };

export type TopologyAppliedPayload = {
  /** The version this apply made: 1 for the first, then one more than its base. */
  readonly version: number;
  /**
   * The document applied. Since version 6 it may hold the limits its file
   * sets, as the file names them (#381, step 3); no apply before version 6
   * could set any, so its document holds none.
   */
  readonly document: NormalisedTopology;
  readonly grants: GrantSet;
  /** One entry per position of the document, in the document's order of keys. */
  readonly positions: readonly PositionIdEntry[];
  /** The keys this apply gave a new id, in the document's order of keys. */
  readonly added: readonly PositionKey[];
  /** The keys this apply gave the id the version before gave them, in the document's order of keys. */
  readonly kept: readonly PositionKey[];
  /**
   * The keys of the version before that this apply took away, each with the
   * id that version gave it, in its order of keys: the keys that left the
   * topology by this apply. The position's own stream says whether each is
   * retired or draining. A key retired is in no list above, since the
   * document no longer holds it, so its id is kept here. Empty when the apply
   * removes no key.
   */
  readonly retired: readonly PositionIdEntry[];
  /**
   * The keys of `retired` whose positions this apply terminated, in
   * `retired`'s order (24 Dec 2026, #259). To terminate a position is to cut
   * off the session bound to it: the apply ends that session at once rather
   * than leaving the position to drain. So a key is here only when an owner
   * named it to terminate and its position had a session bound when the
   * apply was decided; a key named whose position had no session is not,
   * since it is treated as any removed key with no session is, so one apply
   * is logged one way and a key here is always a session ended early. The
   * fold cannot check that, since it holds no position's state; the apply's
   * decision holds the list to it, writing the keys named to terminate that
   * its loaded positions show bound. Every apply before version 4 recorded
   * none.
   */
  readonly terminated: readonly PositionKey[];
  readonly appliedBy: RecordedPerson;
  /**
   * The last instant the drains this apply begins may run: the apply's time
   * plus the limit its owner gave (25 Dec 2026, #297). One instant for the
   * whole apply, which each position it drains records as its own drain's
   * end. Absent when the owner gave no limit, and from every apply before
   * version 5, which could take none. Present only when the apply drains a
   * key, one of `retired` not in `terminated` whose position a session held:
   * an apply given a limit that drains nothing is refused. The fold can
   * check only that `retired` holds a key `terminated` does not, since it
   * holds no position's state; the decision holds the rest.
   */
  readonly drainEndsBy?: Instant;
};

/** Numbered keys first in map order, then the open positions a join made, in key order. */
export type TopologyAppliedV7Payload = Omit<TopologyAppliedPayload, "document" | "kept"> & {
  readonly document: GroupDocument;
  readonly groups: readonly { readonly key: GroupKey; readonly ceiling: number }[];
  readonly kept: readonly (PositionKey | PositionIdEntry)[];
  readonly groupsRetired: readonly {
    readonly key: GroupKey;
    readonly drained: readonly PositionId[];
    readonly terminated: readonly PositionId[];
  }[];
};

/** Asserted by the control plane: applying is its own decision about its own records. */
export type TopologyAppliedV7 = NewEvent<"TopologyApplied", 7, TopologyAppliedV7Payload>;
/** Version 6, kept for callers supplying earlier applies directly. */
export type TopologyApplied = NewEvent<"TopologyApplied", 6, TopologyAppliedPayload>;
export type TopologyEvent = TopologyApplied | TopologyAppliedV7;

const storedId = z.string().transform((input, context) => {
  const made = positionId(input);
  if (made.ok) return made.value;
  context.issues.push({ code: "custom", input, message: made.error.code });
  return z.NEVER;
});

const storedPositionIdEntries = z.array(z.strictObject({ key: storedNumberedKey, id: storedId }));

const SPLIT_REFUSED =
  "added and kept are not exactly the map's keys, each once, in its order, or retired repeats a key or holds one of the map's, or terminated is not keys of retired, each once, in its order";

const LIMIT_REFUSED = "drainEndsBy is given, and retired holds no key that terminated does not";

/** Whether an apply that records a drain's end has a key it leaves to drain. */
function limitsADrain(payload: {
  readonly retired: readonly { readonly key: string }[];
  readonly terminated: readonly string[];
  readonly drainEndsBy?: number;
  readonly groupsRetired?: readonly { readonly drained: readonly string[] }[];
}): boolean {
  if (payload.drainEndsBy === undefined || payload.groupsRetired?.some((group) => group.drained.length > 0))
    return true;
  const terminated = new Set(payload.terminated);
  return payload.retired.some(({ key }) => !terminated.has(key));
}

const storedApplier = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("person"), id: z.string().min(1) }),
]);

const storedApplies = z.discriminatedUnion("type", [
  z.discriminatedUnion("v", [
    z
      .strictObject({
        type: z.literal("TopologyApplied"),
        v: z.literal(1),
        payload: z.strictObject({
          version: z.int().min(1),
          document: storedNormalisedTopologyBeforeLimits,
          grants: storedGrantSet,
          positions: storedPositionIdEntries,
          appliedBy: storedApplier,
        }),
      })
      .transform((body) => ({
        type: body.type,
        v: 6 as const,
        payload: upcastTopologyAppliedV5(
          upcastTopologyAppliedV4(
            upcastTopologyAppliedV3(upcastTopologyAppliedV2(upcastTopologyAppliedV1(body.payload))),
          ),
        ),
      }))
      // The upcast event is held to the split a version 6 event must make,
      // so a version 1 map that repeats a key is refused as version 6's is.
      .refine((body) => splitsTheMap(body.payload), { message: SPLIT_REFUSED }),
    z
      .strictObject({
        type: z.literal("TopologyApplied"),
        v: z.literal(2),
        payload: z.strictObject({
          version: z.int().min(1),
          document: storedNormalisedTopologyBeforeLimits,
          grants: storedGrantSet,
          positions: storedPositionIdEntries,
          added: z.array(storedNumberedKey),
          kept: z.array(storedNumberedKey),
          appliedBy: storedApplier,
        }),
      })
      .transform((body) => ({
        type: body.type,
        v: 6 as const,
        payload: upcastTopologyAppliedV5(
          upcastTopologyAppliedV4(upcastTopologyAppliedV3(upcastTopologyAppliedV2(body.payload))),
        ),
      }))
      .refine((body) => splitsTheMap(body.payload), { message: SPLIT_REFUSED }),
    z
      .strictObject({
        type: z.literal("TopologyApplied"),
        v: z.literal(3),
        payload: z.strictObject({
          version: z.int().min(1),
          document: storedNormalisedTopologyBeforeLimits,
          grants: storedGrantSet,
          positions: storedPositionIdEntries,
          added: z.array(storedNumberedKey),
          kept: z.array(storedNumberedKey),
          retired: storedPositionIdEntries,
          appliedBy: storedApplier,
        }),
      })
      .transform((body) => ({
        type: body.type,
        v: 6 as const,
        payload: upcastTopologyAppliedV5(upcastTopologyAppliedV4(upcastTopologyAppliedV3(body.payload))),
      }))
      .refine((body) => splitsTheMap(body.payload), { message: SPLIT_REFUSED }),
    z
      .strictObject({
        type: z.literal("TopologyApplied"),
        v: z.literal(4),
        payload: z.strictObject({
          version: z.int().min(1),
          document: storedNormalisedTopologyBeforeLimits,
          grants: storedGrantSet,
          positions: storedPositionIdEntries,
          added: z.array(storedNumberedKey),
          kept: z.array(storedNumberedKey),
          retired: storedPositionIdEntries,
          terminated: z.array(storedNumberedKey),
          appliedBy: storedApplier,
        }),
      })
      .transform((body) => ({
        type: body.type,
        v: 6 as const,
        payload: upcastTopologyAppliedV5(upcastTopologyAppliedV4(body.payload)),
      }))
      .refine((body) => splitsTheMap(body.payload), { message: SPLIT_REFUSED }),
    z
      .strictObject({
        type: z.literal("TopologyApplied"),
        v: z.literal(5),
        payload: z
          .strictObject({
            version: z.int().min(1),
            document: storedNormalisedTopologyBeforeLimits,
            grants: storedGrantSet,
            positions: storedPositionIdEntries,
            added: z.array(storedNumberedKey),
            kept: z.array(storedNumberedKey),
            retired: storedPositionIdEntries,
            terminated: z.array(storedNumberedKey),
            appliedBy: storedApplier,
            drainEndsBy: storedInstant.exactOptional(),
          })
          .refine(splitsTheMap, { message: SPLIT_REFUSED })
          .refine(limitsADrain, { message: LIMIT_REFUSED }),
      })
      .transform((body) => ({ type: body.type, v: 6 as const, payload: upcastTopologyAppliedV5(body.payload) })),
    z.strictObject({
      type: z.literal("TopologyApplied"),
      v: z.literal(6),
      payload: z
        .strictObject({
          version: z.int().min(1),
          document: storedNormalisedTopology,
          grants: storedGrantSet,
          positions: storedPositionIdEntries,
          added: z.array(storedNumberedKey),
          kept: z.array(storedNumberedKey),
          retired: storedPositionIdEntries,
          terminated: z.array(storedNumberedKey),
          appliedBy: storedApplier,
          drainEndsBy: storedInstant.exactOptional(),
        })
        .refine(splitsTheMap, { message: SPLIT_REFUSED })
        .refine(limitsADrain, { message: LIMIT_REFUSED }),
    }),
    z.strictObject({
      type: z.literal("TopologyApplied"),
      v: z.literal(7),
      payload: z
        .strictObject({
          version: z.int().min(1),
          document: storedGroupDocument,
          grants: storedGrantSet,
          positions: storedPositionIdEntries,
          added: z.array(storedNumberedKey),
          kept: z.array(z.union([storedNumberedKey, z.strictObject({ key: storedPositionKey, id: storedId })])),
          retired: storedPositionIdEntries,
          terminated: z.array(storedNumberedKey),
          appliedBy: storedApplier,
          drainEndsBy: storedInstant.exactOptional(),
          groups: z.array(z.strictObject({ key: storedGroupKey, ceiling: z.int().min(1).max(POSITION_COUNT_MAX) })),
          groupsRetired: z.array(
            z.strictObject({ key: storedGroupKey, drained: z.array(storedId), terminated: z.array(storedId) }),
          ),
        })
        .refine(
          (payload) => splitsTheMap({ ...payload, kept: payload.kept.filter((entry) => typeof entry === "string") }),
          SPLIT_REFUSED,
        )
        .refine(groupsMatch, "groups, open positions and retirements must match the document and be in order")
        .refine(limitsADrain, "drainEndsBy needs a numbered or group position left to drain"),
    }),
  ]),
]);

const topologyEvents = storedApplies.transform((body) =>
  body.v === 7 ? body : { type: body.type, v: 7 as const, payload: upcastTopologyAppliedV6(body.payload) },
);

function ascending(ids: readonly PositionId[]): boolean {
  return ids.every((id, index) => {
    const previous = ids[index - 1];
    return previous === undefined || previous < id;
  });
}

function groupsMatch(payload: TopologyAppliedV7Payload): boolean {
  const { groups, document, groupsRetired } = payload;
  const entries = document.groups ?? [];
  if (
    groups.length !== entries.length ||
    !groups.every(({ key, ceiling }, i) => key === entries[i]?.key && ceiling === entries[i]?.up_to)
  )
    return false;
  const active = new Set<string>(groups.map(({ key }) => key));
  const ids = new Set([...payload.positions, ...payload.retired].map(({ id }) => id));
  let last: PositionKey | undefined;
  for (const entry of payload.kept) {
    if (typeof entry === "string") {
      if (last !== undefined) return false;
      continue;
    }
    const { key, id } = entry;
    const dot = key.indexOf(".");
    if (dot < 0 || !active.has(key.slice(0, dot)) || (last !== undefined && key <= last) || ids.has(id)) return false;
    last = key;
    ids.add(id);
  }
  for (const [index, { key, drained, terminated }] of groupsRetired.entries()) {
    const prior = groupsRetired[index - 1];
    if (active.has(key) || (prior !== undefined && prior.key >= key) || !ascending(drained) || !ascending(terminated))
      return false;
    for (const id of [...drained, ...terminated]) {
      if (ids.has(id)) return false;
      ids.add(id);
    }
  }
  return true;
}

/**
 * Whether `added` and `kept` split the map's keys, and `retired` stands apart
 * from both: every key of the map in exactly one of `added` and `kept`,
 * nothing else in either, each in the map's order, each key retired once and
 * not in the map, and each key terminated one of `retired`, once, in its
 * order. Whether a key retired was the version before's, under its id and in
 * its order, needs that version, so the fold checks it.
 */
function splitsTheMap(payload: {
  readonly positions: readonly { readonly key: string }[];
  readonly added: readonly string[];
  readonly kept: readonly string[];
  readonly retired: readonly { readonly key: string }[];
  readonly terminated: readonly string[];
}): boolean {
  const keys = payload.positions.map((entry) => entry.key);
  const added = new Set(payload.added);
  const kept = new Set(payload.kept);
  const mapped = new Set(keys);
  const retired = new Set(payload.retired.map((entry) => entry.key));
  // Each of `list` is one of `among`, once, in its order. `among` holds each
  // key once, so `expected` holds each key of `list` it has once, and a key
  // listed twice or not among them leaves a place in `list` past its end.
  const inOrderOf = (among: readonly string[], list: readonly string[]) => {
    const named = new Set(list);
    const expected = among.filter((key) => named.has(key));
    return list.every((key, index) => key === expected[index]);
  };
  const inOrder = (list: readonly string[], set: ReadonlySet<string>) => {
    const expected = keys.filter((key) => set.has(key));
    return list.length === expected.length && list.every((key, index) => key === expected[index]);
  };
  // The sizes refuse a map that holds one key twice, which the sets below would hide.
  return (
    added.size + kept.size === keys.length &&
    keys.every((key) => added.has(key) !== kept.has(key)) &&
    inOrder(payload.added, added) &&
    inOrder(payload.kept, kept) &&
    retired.size === payload.retired.length &&
    payload.retired.every(({ key }) => !mapped.has(key)) &&
    inOrderOf(
      payload.retired.map(({ key }) => key),
      payload.terminated,
    )
  );
}

/**
 * Each status carries only what exists in it: a topology never applied has no
 * document. An applied one is its latest version, with each version before it,
 * oldest first, in `earlier`: version N at index N - 1. The latest is kept
 * once, in the state's own fields, so the two can never disagree.
 */
export type TopologyState =
  | { readonly status: "not_applied" }
  | ({ readonly status: "applied" } & TopologyAppliedV7Payload & {
        readonly earlier: readonly TopologyAppliedV7Payload[];
      });

export type TopologyError =
  | TooLarge
  | TopologyInvalid
  /**
   * The topology exists, and the person applying it is not one of its
   * owners or admins; or it was never applied, and the host says the person may not
   * start it (#420, 26 Dec 2026), which reads the same, so the refusal does
   * not say whether the topology exists.
   */
  | { readonly code: "topology_not_owner" }
  /**
   * The person may make workspaces on the deployment and holds no role in
   * this topology, which they may not start: told that the name is taken
   * whether it exists or not, since such a person could learn that much by
   * making a workspace (#420, 26 Dec 2026).
   */
  | { readonly code: "topology_name_taken" }
  /**
   * The person is neither an owner nor an admin of the topology, whether it was applied or
   * not, and the host cannot tell now whether they may start it, as when
   * what it asks is down: a refusal that passes, which the apply's operation
   * gives before the command and stores nothing for, and a retry's
   * judgement gives back (#420, 26 Dec 2026). The decision never returns
   * it: one it meets is an owner's unbound since the look, refused as
   * `topology_version_moved`.
   */
  | { readonly code: "topology_start_unknown" }
  /** The base the command names is not the topology's current version, which this carries. */
  | { readonly code: "topology_version_conflict"; readonly current: number }
  /**
   * The topology moved while the operation read it before the command, so the
   * apply was not judged as it now stands: another apply came between, so
   * the keys the command names as removed or added back are another
   * version's, or the caller the read admitted as an owner while the host
   * could not judge their start was unbound before the command (#420, 26 Dec
   * 2026), or the file raises a limit on sending, which the read judged
   * only for a caller it admitted at a current base, and an apply or a
   * binding between made it judgeable (#470, 27 Dec 2026). Its own code, since a conflict would carry as current the base
   * the command sent (#247, 23 Dec 2026). A refusal stored before #259 may
   * also have been given to a command whose read had not judged the mail of
   * a key removed, which no apply refuses since.
   */
  | { readonly code: "topology_version_moved" }
  /**
   * The apply names a key to terminate that its document does not remove from
   * the version applied, which this names: the first such of the keys named,
   * in their order (#259, 24 Dec 2026). A plan gives it too, so an owner
   * meets it before the apply.
   */
  | { readonly code: "topology_terminate_not_removed"; readonly key: PositionKey }
  /**
   * The apply gives a limit for its drains and drains no key: it removes
   * none whose position a session holds, or terminates every such key (25
   * Dec 2026, #297). Refused rather than dropped, so an owner who meant to
   * limit a drain learns that none would run.
   */
  | { readonly code: "topology_drain_limit_unused" }
  | { readonly code: "group_not_empty"; readonly key: GroupKey }
  | { readonly code: "group_draining"; readonly key: GroupKey }
  | { readonly code: "group_role_changed"; readonly key: GroupKey }
  /**
   * The base is current, but the re-apply refuses a change to
   * a kept key's role, or a key added back whose earlier position drains. The detail names the first change of the diff a plan
   * lists (see {@link topologyDiff}) that a re-apply refuses (see
   * {@link reapplyRefusal}), so a plan and the refusal never disagree. It is
   * absent only from a refusal stored before re-apply was built, when every
   * re-apply was refused, names the teams, the memberships or the roles only
   * in one stored before those were taken (#207), and names a key removed
   * only in one stored before every removal was taken (#259): without what
   * held it before #247, with it after.
   */
  | { readonly code: "topology_reapply_not_supported"; readonly detail?: ReapplyDetail }
  /**
   * The apply names a plan's hash, and the base version, the document applied
   * at it and the new document hash to another, which this carries: the plan
   * was made for another file, base or workspace (see {@link planHash}).
   */
  | { readonly code: "topology_plan_stale"; readonly current: PlanHash }
  /** The document names another topology than the one being applied. */
  | { readonly code: "topology_name_mismatch" };

/**
 * What held a removed key's position in a refusal stored between #247 and
 * #259: `session`, a session was bound to it, or `mail`, no session ever was
 * and it held deliveries with no processing ack. Since #259 an apply takes
 * every removal, draining or terminating a position a session holds and
 * retiring one that none does, its mail returned to its senders (24 Dec 2026).
 */
export type RemovalHold = "session" | "mail";

/**
 * What holds a key added back, as {@link reapplyRefusal} judges it: `drain`
 * while the key's latest earlier position drains, or `none` (#257, 23 Dec
 * 2026).
 */
export type AddedBackHold = "drain" | "none";

/**
 * What holds the earlier position of each key a re-apply adds back, by key. A
 * key added that no version held before is not in it.
 */
export type AddedBackHolds = ReadonlyMap<PositionKey, AddedBackHold>;

/**
 * Changes a re-apply refuses. A key names its team, so a
 * position moved to another team is a key removed and another added.
 */
export type RefusedChange =
  /** A kept key must keep its role, whether a session holds it or not (#329). */
  | { readonly change: "position_role_changed"; readonly key: PositionKey }
  /**
   * A key an earlier version held and the document adds back while the
   * position it had drains: its session is still bound, handing over, and the
   * key's new position would share its key with it. Taken once the drain ends
   * (#257, 23 Dec 2026).
   */
  | { readonly change: "position_added"; readonly key: PositionKey; readonly heldBy: "drain" };

/** A key of the version applied that the document does not hold. */
export type PositionRemoved = { readonly change: "position_removed"; readonly key: PositionKey };

/**
 * A key removed, as a refusal stored before #259 names it: before #247 every
 * removal was refused, so it says nothing of what held the position; from
 * #247 one held by a session or mail was, and it says which.
 */
export type RemovalRefusedBefore = PositionRemoved & { readonly heldBy?: RemovalHold };

/**
 * A change to a charter's sources that a re-apply takes (#207): the teams,
 * the memberships and the roles are lifted together with the grants, since
 * all four feed a charter, and a session whose charter's text changes is told.
 */
export type CharterSourceChange =
  /** The teams differ, which can change the teams a grant's scope reaches. */
  | { readonly change: "teams" }
  /** A role is held in a team where it was not, or no longer is, which changes the roles a charter names. */
  | { readonly change: "memberships" }
  /**
   * The roles differ: a role's grants, a role declared and held by no one, or
   * a built-in role newly held or no longer held, which changes the
   * memberships too and is listed after them.
   */
  | { readonly change: "roles" };

/**
 * The detail of a refused re-apply: a change a re-apply refuses, or, in a
 * refusal stored before #207, one of a charter's sources, which were refused
 * then, or, in one stored before #259, a key removed. A refusal is stored against its command id and replays as stored.
 */
export type ReapplyDetail = RefusedChange | RemovalRefusedBefore | CharterSourceChange;

/**
 * One change a document makes to the version applied, as a plan lists it: a
 * key added or removed, a kept key's role changed, a charter's source, or
 * the send limits.
 * Whether a re-apply takes it is {@link reapplyRefusal}'s to say, from what
 * each removed key's position holds.
 */
export type TopologyChange =
  | { readonly change: "position_added"; readonly key: PositionKey }
  | PositionRemoved
  | { readonly change: "position_role_changed"; readonly key: PositionKey }
  | CharterSourceChange
  /**
   * The send limits differ, at the top or in a team (#381, step 3), with
   * each setting that differs (step 4). No charter is made from them, so an
   * apply whose only change this is drains no one and tells no session its
   * charter changed. A plan lists it only to a client that reads it, so a
   * released CLI, up to 0.19.0, still shows a file that changes only its
   * limits as no change.
   */
  | { readonly change: "limits"; readonly settings: readonly LimitSettingChange[] };

/**
 * One limit whose own setting at one place differs between two versions, with
 * what it is there in each, as a send reads it ({@link limitStanding}), so an
 * owner sees where it is set, what it was and what it becomes.
 */
export type LimitSettingChange = {
  readonly place: LimitPlace;
  readonly limit: LimitName;
  readonly before: LimitStanding;
  readonly after: LimitStanding;
};

/** One fault of a document by its code alone. */
export type IssueCode = { readonly code: TopologyIssueCode };

export const issueCode: z.ZodType<IssueCode> = z.strictObject({ code: topologyIssueCode });

export const topologyError: z.ZodType<TopologyError> = z.union([
  storedTopologyInvalid,
  z.strictObject({ code: z.literal("topology_not_owner") }),
  z.strictObject({ code: z.literal("topology_name_taken") }),
  z.strictObject({ code: z.literal("topology_start_unknown") }),
  z.strictObject({ code: z.literal("topology_version_conflict"), current: z.int().min(0) }),
  z.strictObject({ code: z.literal("topology_version_moved") }),
  z.strictObject({
    code: z.literal("topology_reapply_not_supported"),
    detail: z
      .discriminatedUnion("change", [
        // One member for both shapes of a key removed, since a discriminated
        // union takes one per value: no apply refuses a removal since #259,
        // and what held it is absent only from a refusal stored before #247.
        z.strictObject({
          change: z.literal("position_removed"),
          key: storedPositionKey,
          heldBy: z.enum(["session", "mail"]).exactOptional(),
        }),
        z.strictObject({ change: z.literal("position_role_changed"), key: storedPositionKey }),
        z.strictObject({ change: z.literal("position_added"), key: storedPositionKey, heldBy: z.literal("drain") }),
        z.strictObject({ change: z.literal("teams") }),
        z.strictObject({ change: z.literal("roles") }),
        z.strictObject({ change: z.literal("memberships") }),
      ])
      .exactOptional(),
  }),
  z.strictObject({ code: z.literal("topology_name_mismatch") }),
  z.strictObject({ code: z.literal("topology_plan_stale"), current: storedPlanHash }),
  z.strictObject({ code: z.literal("topology_terminate_not_removed"), key: storedPositionKey }),
  z.strictObject({ code: z.literal("topology_drain_limit_unused") }),
  z.strictObject({ code: z.literal("group_not_empty"), key: storedGroupKey }),
  z.strictObject({ code: z.literal("group_draining"), key: storedGroupKey }),
  z.strictObject({ code: z.literal("group_role_changed"), key: storedGroupKey }),
  z.strictObject({ code: z.literal("topology_too_large"), bytes: z.int().positive(), budget: z.int().positive() }),
]);

/**
 * Which keys an apply removes it terminates rather than leaves to drain:
 * `removed`, every key it removes, or the keys named, each of which it must
 * remove (#259, 24 Dec 2026).
 */
export type Termination = "removed" | readonly PositionKey[];

/**
 * Apply a topology document. `topology` is the topology being applied, which
 * names its stream; the document must name the same one. `baseVersion` is the
 * version the caller expects to replace: 0 when the topology has never been
 * applied. `document` is the file's parsed form, as normaliseTopology takes it.
 */
export type ApplyTopology = Command & {
  readonly topology: TopologyName;
  readonly baseVersion: number;
  readonly document: unknown;
  readonly appliedBy: Applier;
  /**
   * The hash a plan of this apply gave, which the apply must still have:
   * absent for an apply made without a plan, which the base version alone
   * guards.
   */
  readonly planHash?: PlanHash;
  /**
   * The position id of each key the document removes from the version
   * applied, in that version's order of keys, as the operation that applies
   * read them before the command (see {@link Topology.removedBy}): the
   * handler declares their streams, which it must do before the topology is
   * loaded. The decision refuses a command whose ids are not those the
   * loaded version gives.
   */
  readonly removing: readonly PositionId[];
  /**
   * The id of the latest earlier position of each key the document adds that
   * an earlier version held, in the document's order of keys, as the same
   * read named them (see {@link Topology.addedBackBy}), for the handler to
   * declare their streams. The decision refuses ids that differ from those
   * the loaded topology gives as `topology_version_moved`.
   */
  readonly addingBack: readonly PositionId[];
  /**
   * The keys removed whose sessions the apply ends at once, a drain with its
   * end, rather than leaves to drain: absent for none. A key named that the
   * document does not remove is `topology_terminate_not_removed`. A key named
   * whose position no session holds retires as it would unnamed, and is left
   * out of the event's `terminated`. Ending a session's position does not
   * stop the session's process: it is told, as a drained one is, when it
   * next calls.
   */
  readonly terminate?: Termination;
  /**
   * How long each drain the apply begins may run from the apply's time,
   * absent for no limit (25 Dec 2026, #297). An apply given one that drains
   * no key, since it removes none a session holds or terminates every one,
   * is refused as `topology_drain_limit_unused`.
   */
  readonly drainLimit?: Duration;
};

/**
 * What the topology is judged with besides itself: its role bindings, the
 * call's context, the position of each id the command names as removed,
 * loaded from its own stream, and, for a command that names a plan's hash,
 * the hash of its document on the topology's current version, or undefined
 * when the document has faults. The digest is asynchronous, so the handler
 * takes it and the decision stays a pure function.
 */
export type ApplyJudgement = {
  readonly joined?: readonly PositionIdEntry[];
  readonly bindings: RoleBindings;
  readonly context: CallContext;
  readonly removing: ReadonlyMap<PositionId, Position>;
  /** The position of each id the command names as added back, loaded from its own stream. */
  readonly addingBack: ReadonlyMap<PositionId, Position>;
  readonly currentHash?: PlanHash;
};

type Decision = Result<readonly TopologyAppliedV7[], TopologyError>;

export class Topology {
  static readonly streamKind: string = "topology";
  static readonly events: z.ZodType<EventBody<TopologyAppliedV7>> = topologyEvents;

  readonly state: TopologyState;

  private constructor(state: TopologyState) {
    this.state = state;
  }

  static stream(name: TopologyName): StreamRef {
    return { kind: Topology.streamKind, id: name };
  }

  static fromEvents(events: readonly StoredEvent<TopologyEvent>[]): Topology {
    return events.reduce((topology, event) => topology.#evolve(event), new Topology({ status: "not_applied" }));
  }

  /** The version applied last, or 0 when there is none. */
  get version(): number {
    switch (this.state.status) {
      case "not_applied":
        return 0;
      case "applied":
        return this.state.version;
      default:
        return unreachable(this.state);
    }
  }

  /** The version applied as `version`, or undefined for one it never applied. */
  at(version: number): TopologyAppliedV7Payload | undefined {
    switch (this.state.status) {
      case "not_applied":
        return undefined;
      case "applied": {
        const { status: _status, earlier, ...latest } = this.state;
        if (version === latest.version) return latest;
        return earlier[version - 1];
      }
      default:
        return unreachable(this.state);
    }
  }

  /**
   * Apply a version of this topology. Once the topology exists only one of
   * its owners or admins, whom `bindings` (its role bindings) name, may apply it; that
   * is judged first, so a person who holds neither role learns nothing of its
   * version or of what is wrong with their document. A first apply, which
   * creates the topology and binds its first owner, is open to a person the
   * host says may start it or gives no standing, as `admits` says.
   */
  apply(command: ApplyTopology, judgement: ApplyJudgement): Decision {
    const { context } = judgement;
    const judged = this.#judge(command, judgement, (addedBack) => drainHolds(addedBack, judgement.addingBack));
    if (!judged.ok) return judged;
    const { document, removed, terminating } = judged.value;
    const bound = boundKeys(removed, judgement.removing);
    // Only the sessions the apply cuts off: a key named whose position no
    // session holds retires as any such key does, so the log records it one
    // way, whether or not it was named (#259).
    const terminated = terminating.filter((key) => bound.has(key));
    const drains = removed.some(({ key }) => bound.has(key) && !terminated.includes(key));
    if (command.drainLimit !== undefined && !drains) return err({ code: "topology_drain_limit_unused" });
    const current = this.version;
    const before = this.at(current);
    const contents = checkedContents({
      version: current + 1,
      document,
      grants: grantSet(document),
      previous: before?.positions ?? [],
      previousGroups: before?.groups ?? [],
      joined: judgement.joined ?? [],
      terminated,
      person: command.appliedBy.id,
      limited: command.drainLimit !== undefined,
    });
    if (!contents.ok) return contents;
    // A key the version before holds keeps its id; only a new key gets one,
    // never one an earlier version gave, so a key that comes back after it
    // was retired is a new position, and its mail and log are not reached
    // under the retired one's id. Ids are taken in key order, so the ids an
    // apply makes follow from its document.
    const held = new Map(before?.positions.map((entry) => [entry.key, entry.id]));
    const given = contents.value.added.length > 0 ? this.#idsGiven() : new Set<PositionId>();
    for (const { id } of judgement.joined ?? []) given.add(id);
    const positions = document.positions.map(({ key }) => {
      const id = held.get(key);
      if (id !== undefined) return { key, id };
      const made = newPositionId(context);
      if (given.has(made)) throw new Error(`The call context gave ${made}, an id an earlier version or key holds`);
      given.add(made);
      return { key, id: made };
    });
    const payload: TopologyAppliedV7Payload = {
      ...contents.value,
      positions,
      ...(command.drainLimit === undefined ? {} : { drainEndsBy: addDuration(context.now, command.drainLimit) }),
    };
    // Read back as a load will read it, so an event the model could not load
    // is never appended: that would make every later load of the stream throw.
    const readBack = Topology.events.safeParse({ type: "TopologyApplied", v: 7, payload });
    if (!readBack.success) {
      throw new Error(`ApplyTopology decided an event its own schema refuses:\n${z.prettifyError(readBack.error)}`);
    }
    return ok([
      {
        type: "TopologyApplied",
        v: 7,
        stream: Topology.stream(command.topology),
        assertedBy: { kind: "control_plane" },
        occurredAt: context.now,
        commandId: command.commandId,
        payload,
      },
    ]);
  }

  /**
   * The keys the apply of `command` terminates, in the current version's
   * order of keys, as its plan hash covers them: each key it removes for
   * `removed`, the keys named for a list, and none when it names none; or the
   * refusal of a key named that its document does not remove. A document
   * that does not read removes nothing.
   */
  terminating(
    command: Pick<ApplyTopology, "document" | "terminate">,
    joined: readonly PositionIdEntry[] = [],
  ): Result<readonly PositionKey[], Extract<TopologyError, { code: "topology_terminate_not_removed" }>> {
    return resolveTermination(
      this.removedBy(command, joined).map(({ key }) => key),
      command.terminate,
    );
  }

  /**
   * Whether `applier` may apply this topology, judged alike for a command
   * and for a retry of one (#420, 26 Dec 2026), so a stored answer is given
   * back only where a new command would get past this check, and a stored
   * first apply's refusal reads as a new command's would. Once applied, only
   * an owner or admin may. Never applied, a person the host gave no standing may, as
   * before the host could say; one it says may start it may; and one it
   * says may not is refused as a person who is neither an owner nor an admin of a topology
   * that exists, so nobody learns whether it exists. Wherever a person who
   * may make workspaces is refused, they are told that the name is taken,
   * which they could learn by making one. A person the host cannot judge now
   * waits unless they may manage the topology, whether it exists or not, since a
   * wait for a name never applied beside a refusal for one that was would
   * tell them which it is.
   */
  admits(
    bindings: RoleBindings,
    applier: Applier,
  ): Result<
    void,
    Extract<TopologyError, { code: "topology_not_owner" | "topology_name_taken" | "topology_start_unknown" }>
  > {
    const refused = () =>
      err(
        applier.standing?.makesWorkspaces === "yes"
          ? ({ code: "topology_name_taken" } as const)
          : ({ code: "topology_not_owner" } as const),
      );
    const starts = applier.standing?.startsTopology ?? "yes";
    if (this.version > 0 && bindings.mayManage(applier.id)) return ok(undefined);
    if (starts === "unknown") return err({ code: "topology_start_unknown" });
    if (this.version > 0) return refused();
    switch (starts) {
      case "yes":
        return ok(undefined);
      case "no":
        return refused();
      default:
        return unreachable(starts);
    }
  }

  /**
   * The key and position id of each key of the current version that the
   * document of `command` removes, in the version's order of keys, for the
   * command to name in `removing`: none when the topology was never applied
   * or the document does not read, since the decision then refuses before it
   * looks at a removal. A command whose base is not current is refused before
   * that too, whatever it names.
   */
  removedBy(
    command: Pick<ApplyTopology, "document">,
    joined: readonly PositionIdEntry[] = [],
  ): readonly { readonly key: PositionKey; readonly id: PositionId }[] {
    const document = normaliseTopology(command.document);
    const before = this.at(this.version);
    if (!document.ok || before === undefined) return [];
    return removedFrom(before, document.value, joined);
  }

  /** Only the latest removal of each group can still have drains. A later
   * apply need not mention the removed group at all. */
  groupDrainsFor(document: GroupDocument): readonly { key: GroupKey; id: PositionId }[] {
    if (document.groups === undefined || this.state.status !== "applied") return [];
    const added = new Set(document.groups.map(({ key }) => key));
    for (const { key } of this.state.groups) added.delete(key);
    const drains: { key: GroupKey; id: PositionId }[] = [];
    if (added.size === 0) return [];
    for (const version of [this.state, ...[...this.state.earlier].reverse()]) {
      if (added.size === 0) break;
      for (const { key, drained } of version.groupsRetired) {
        if (added.delete(key)) for (const id of drained) drains.push({ key, id });
      }
    }
    return drains;
  }

  /**
   * The key and the id of the latest earlier position of each key the
   * document of `command` adds that an earlier version held, in the
   * document's order of keys, for the command to name in `addingBack`: none
   * when the topology was never applied or the document does not read.
   */
  addedBackBy(
    command: Pick<ApplyTopology, "document">,
  ): readonly { readonly key: PositionKey; readonly id: PositionId }[] {
    const document = normaliseTopology(command.document);
    if (!document.ok || this.state.status === "not_applied") return [];
    return this.#addedBackFrom(document.value);
  }

  /**
   * Each key of `document` the current version does not hold and an earlier
   * one did, with the id of its latest earlier position: the one in the
   * latest version's list of keys retired. Only that one can be draining. An
   * apply that adds a key back while its position drains is refused, so no
   * later position of the key is made while it drains; an earlier position
   * of the key gave way to a later one only after its own drain ended, or
   * with none.
   */
  #addedBackFrom(document: NormalisedTopology): readonly { readonly key: PositionKey; readonly id: PositionId }[] {
    if (this.state.status === "not_applied") return [];
    const { status: _status, earlier, ...latest } = this.state;
    const held = new Set(latest.positions.map(({ key }) => key));
    const newestFirst = [latest, ...[...earlier].reverse()];
    return document.positions.flatMap(({ key }) => {
      if (held.has(key)) return [];
      for (const version of newestFirst) {
        const found = version.retired.find((entry) => entry.key === key);
        if (found !== undefined) return [{ key, id: found.id }];
      }
      return [];
    });
  }

  /**
   * Every check an apply makes before it decides its event but one, in
   * order: the owner, the base, the document, its name, the bound on raising
   * the limits, the keys to
   * terminate, the ids the command names as removed and added back, the
   * plan's hash, then each change of the diff, the keys added back held as
   * `holdsOf` says. When all pass, the normalised document, the keys removed
   * with their ids, and the keys to terminate. The one left, that a limit
   * given puts an end on some drain, is `apply`'s own after these, since it
   * needs the sessions of the keys removed.
   */
  #judge(
    command: ApplyTopology,
    judgement: {
      readonly bindings: RoleBindings;
      readonly currentHash?: PlanHash;
      readonly joined?: readonly PositionIdEntry[];
      readonly addingBack: ReadonlyMap<PositionId, Position>;
    },
    holdsOf: (addedBack: readonly { readonly key: PositionKey; readonly id: PositionId }[]) => AddedBackHolds,
  ): Result<Judged, TopologyError> {
    const { bindings } = judgement;
    const current = this.version;
    const admitted = this.admits(bindings, command.appliedBy);
    if (!admitted.ok) {
      // The operation's look refuses an unknown start before the command, so
      // one met here was an owner's at the look, who was unbound before the
      // command: the look admitted a caller the topology no longer admits.
      // That is the topology moving under the look, and is refused as such,
      // stored, as an owner bound between is judged afresh; storing the wait
      // instead would give it back to every retry of the command for good.
      if (admitted.error.code === "topology_start_unknown") return err({ code: "topology_version_moved" });
      return admitted;
    }
    if (command.baseVersion !== current) return err({ code: "topology_version_conflict", current });
    const document = normaliseTopology(command.document);
    if (!document.ok) return document;
    if (document.value.topology !== command.topology) return err({ code: "topology_name_mismatch" });
    // The operation's look refuses a document that raises a limit the caller
    // may not raise, unstored, but judges it only for a caller admitted at a
    // current base. A document that reaches the decision raising one was
    // judged against another version or another set of owners: an apply or a
    // binding came between, so the look was overtaken, and the command is
    // refused as such, stored, as for ids that moved (#470).
    if (limitRaiseRefusal(document.value, command.appliedBy.standing?.raisesLimits) !== undefined) {
      return err({ code: "topology_version_moved" });
    }
    const before = this.at(current);
    const removed = before === undefined ? [] : removedFrom(before, document.value, judgement.joined ?? []);
    const terminating = resolveTermination(
      removed.map(({ key }) => key),
      command.terminate,
    );
    if (!terminating.ok) return terminating;
    // The operation named the ids from its own read of the topology, before
    // the command's transaction. They can differ after a join or departure, or if another apply came
    // between, so the set it read is not the one loaded now, though the
    // base names it: the command was looked at against another version, and
    // is refused as such. Not as a conflict, whose current would be the very
    // base the command sent.
    const named = command.removing;
    if (removed.length !== named.length || removed.some(({ id }, index) => named[index] !== id)) {
      return err({ code: "topology_version_moved" });
    }
    // The same read named the earlier positions of the keys added back, so
    // ids that differ from the loaded topology's mean the same.
    const addedBack = this.#addedBackFrom(document.value);
    const groupDrains = this.groupDrainsFor(document.value);
    const earlier = [...addedBack, ...groupDrains];
    const namedBack = command.addingBack;
    if (earlier.length !== namedBack.length || earlier.some(({ id }, index) => namedBack[index] !== id)) {
      return err({ code: "topology_version_moved" });
    }
    // After the ids: the hash covers whether a session holds each key
    // removed, which the handler reads from the positions the command names,
    // so it can be judged only once they are the loaded version's (#259).
    if (command.planHash !== undefined) {
      const { currentHash } = judgement;
      if (currentHash === undefined) throw new Error("ApplyTopology names a plan hash, and was judged with none");
      if (currentHash !== command.planHash) return err({ code: "topology_plan_stale", current: currentHash });
    }
    if (before !== undefined) {
      const changed = changedGroupRole(before, document.value, judgement.joined);
      if (changed !== undefined) return err(changed);
      for (const { key, id } of groupDrains) {
        const status = judgement.addingBack.get(id)?.state.status;
        if (status === "draining") return err({ code: "group_draining", key });
        if (status !== "retired") throw new Error(`Expected a draining or retired position ${id} of ${key}`);
      }
      const holds = holdsOf(addedBack);
      for (const change of topologyDiff(before.document, document.value)) {
        const detail = reapplyRefusal(change, holds);
        if (detail !== undefined) return err({ code: "topology_reapply_not_supported", detail });
      }
    }
    return ok({ document: document.value, removed, terminating: terminating.value });
  }

  /** Every position id a version of this topology gave, a key retired since included. */
  #idsGiven(): Set<PositionId> {
    if (this.state.status === "not_applied") return new Set();
    const { status: _status, earlier, ...latest } = this.state;
    const ids = new Set<PositionId>();
    for (const version of [...earlier, latest]) {
      for (const { id } of version.positions) ids.add(id);
      for (const entry of version.kept) if (typeof entry !== "string") ids.add(entry.id);
      for (const group of version.groupsRetired) {
        for (const id of group.drained) ids.add(id);
        for (const id of group.terminated) ids.add(id);
      }
    }
    return ids;
  }

  // A join may have opened a position since the previous apply. The
  // topology knows its group and role, but only the position stream knows
  // when it joined or left. An empty group removed is still a retirement.
  #checkGroups(payload: TopologyAppliedV7Payload, at: string, given: (id: PositionId) => boolean): void {
    const prior = this.state.status === "applied" ? (this.state.document.groups ?? []) : [];
    const current = new Map<string, string>(payload.document.groups?.map(({ key, role }) => [key, role]));
    const removed = prior.filter(({ key }) => !current.has(key));
    if (
      removed.length !== payload.groupsRetired.length ||
      removed.some(({ key }, index) => payload.groupsRetired[index]?.key !== key)
    ) {
      throw new Error(`TopologyApplied in ${at} must retire exactly the groups removed from the version before`);
    }
    // A join can first appear here, even at retirement. An id already
    // recorded must still belong to the same open position.
    const open = new Map<PositionId, PositionKey>();
    if (this.state.status === "applied") {
      for (const entry of this.state.kept) if (typeof entry !== "string") open.set(entry.id, entry.key);
    }
    for (const group of payload.groupsRetired) {
      for (const id of [...group.drained, ...group.terminated]) {
        if (!open.get(id)?.startsWith(`${group.key}.`) && given(id)) {
          throw new Error(`TopologyApplied in ${at} reuses ${id} when retiring ${group.key}`);
        }
      }
    }
    const previous = new Map<string, string>(prior.map(({ key, role }) => [key, role]));
    for (const entry of payload.kept) {
      if (typeof entry === "string") continue;
      if (open.get(entry.id) !== entry.key && given(entry.id)) {
        throw new Error(`TopologyApplied in ${at} reuses ${entry.id} when keeping ${entry.key}`);
      }
      const group = entry.key.slice(0, entry.key.indexOf("."));
      if (previous.get(group) !== current.get(group)) {
        throw new Error(
          `TopologyApplied in ${at} keeps ${entry.key} without its group under the same role in the version before`,
        );
      }
    }
  }

  // Never refuses an event: the decision above already did. An event that
  // cannot follow the state is a bug or corruption, so it throws.
  #evolve(event: StoredEvent<TopologyEvent>): Topology {
    switch (event.type) {
      case "TopologyApplied": {
        // A load already upcast the event. Callers of fromEvents can also
        // supply a released version 6 event directly.
        const payload = event.v === 6 ? upcastTopologyAppliedV6(event.payload) : event.payload;
        const at = `topology/${event.stream.id} at stream version ${event.streamVersion}`;
        if (payload.version !== this.version + 1) {
          throw new Error(`TopologyApplied version ${payload.version} cannot follow version ${this.version} in ${at}`);
        }
        const keys = payload.document.positions.map((position) => position.key);
        const covered =
          payload.positions.length === keys.length &&
          payload.positions.every((entry, index) => entry.key === keys[index]);
        if (!covered) throw new Error(`TopologyApplied in ${at} does not give one id per position key, in key order`);
        // A key kept is kept from the version before, under the id it had
        // there, so a first apply can keep none.
        const before = new Map(this.state.status === "applied" ? this.state.positions.map((e) => [e.key, e.id]) : []);
        const ids = new Map(payload.positions.map((entry) => [entry.key, entry.id]));
        // Repeating a carry can be checked against the preceding version alone.
        // Read the full id history at most once, only for a possibly new id.
        let history: ReadonlySet<PositionId> | undefined;
        const given = (id: PositionId): boolean => {
          history ??= this.#idsGiven();
          return history.has(id);
        };
        this.#checkGroups(payload, at, given);
        const strayKept = payload.kept.find((key) => typeof key === "string" && before.get(key) !== ids.get(key));
        if (strayKept !== undefined) {
          throw new Error(
            `TopologyApplied in ${at} keeps ${strayKept}, which the version before does not hold under the same id`,
          );
        }
        // A key added is new to the version before: one that version held is
        // kept under its id or retired, or its id would leave the event
        // unrecorded behind a new one, or the event would call it added.
        const strayAdded = payload.added.find((key) => before.has(key));
        if (strayAdded !== undefined) {
          throw new Error(`TopologyApplied in ${at} adds ${strayAdded}, which the version before holds`);
        }
        // A key retired is the version before's, under the id it had there,
        // in that version's order of keys, so a first apply can retire none.
        // The schema has already held it out of the new map.
        const retiredKeys = new Set(payload.retired.map((entry) => entry.key));
        const expected = [...before].filter(([key]) => retiredKeys.has(key));
        // The schema holds each key retired once, so `expected` is no longer
        // than `retired`, and a key it lacks leaves an index with no entry.
        const fromBefore = payload.retired.every(
          ({ key, id }, index) => expected[index]?.[0] === key && expected[index]?.[1] === id,
        );
        if (!fromBefore) {
          throw new Error(
            `TopologyApplied in ${at} retires keys that are not the version before's, under their ids, in its order`,
          );
        }
        // Every key of the version before is in the new map or retired, so no
        // key's id leaves the event unrecorded.
        const lost = [...before.keys()].find((key) => !ids.has(key) && !retiredKeys.has(key));
        if (lost !== undefined) {
          throw new Error(`TopologyApplied in ${at} drops ${lost}, which it neither keeps in its map nor retires`);
        }
        // A key added is a new position, under an id no earlier version gave,
        // so a key that comes back after it was retired never reaches the
        // retired position's log or mail.
        const reused = payload.added.find((key) => {
          const id = ids.get(key);
          return id !== undefined && given(id);
        });
        if (reused !== undefined) {
          throw new Error(`TopologyApplied in ${at} adds ${reused} under an id an earlier version gave`);
        }
        if (this.state.status === "not_applied") return new Topology({ status: "applied", ...payload, earlier: [] });
        const { status: _status, earlier, ...latest } = this.state;
        return new Topology({ status: "applied", ...payload, earlier: [...earlier, latest] });
      }
      default:
        return unreachable(event.type);
    }
  }
}

/**
 * Every change re-applying `after` over `before` makes, in one order: keys
 * added, in key order; then keys removed and keys kept with another role,
 * together in key order; then the teams, the memberships, the roles and the
 * send limits, each named once if it differs. The charter of a membership is made from the
 * grant set and the roles held in teams, and the grant set from the teams,
 * the roles and the roles held, so a document whose only changes are keys
 * added keeps every charter but for its version. Both documents are
 * normalised, so each part is in one order and compares as JSON text. Pure.
 */
export function topologyDiff(before: GroupDocument, after: GroupDocument): readonly TopologyChange[] {
  const roles = new Map(after.positions.map((position) => [position.key, position.role]));
  const held = new Set(before.positions.map((position) => position.key));
  const changes: TopologyChange[] = after.positions
    .filter(({ key }) => !held.has(key))
    .map(({ key }) => ({ change: "position_added", key }));
  // One pass in key order, so the first change that is not a key added is the
  // first removed or role-changed key, the detail a refused re-apply has named
  // since #179. Keys added come first, so a key added back while its earlier
  // position drains is named before any of them (#257).
  for (const { key, role } of before.positions) {
    const kept = roles.get(key);
    if (kept === undefined) changes.push({ change: "position_removed", key });
    else if (kept !== role) changes.push({ change: "position_role_changed", key });
  }
  if (JSON.stringify(before.teams) !== JSON.stringify(after.teams)) changes.push({ change: "teams" });
  // Memberships before roles: the roles list holds every role declared and
  // each built-in role a position holds or a grant names, so a role newly
  // held can change both, and a plan lists its membership first, the change
  // a refusal named before #207 took both; no refusal names either since.
  if (memberships(before) !== memberships(after)) changes.push({ change: "memberships" });
  if (JSON.stringify(before.roles) !== JSON.stringify(after.roles)) changes.push({ change: "roles" });
  const settings = limitSettingChanges(before, after);
  if (settings.length > 0) changes.push({ change: "limits", settings });
  return changes;
}

/**
 * Each limit whose own setting differs, at the top level and then at each
 * team either version sets limits in, by path, and in {@link LIMIT_NAMES}'
 * order within a place. A setting moved from a team to the top level, or the
 * reverse, differs at both places, as a send reads it otherwise; a change at
 * one place that moves what a team below it holds is listed at that place
 * alone, where the file changes.
 */
function limitSettingChanges(before: NormalisedTopology, after: NormalisedTopology): readonly LimitSettingChange[] {
  const teams = [...new Set([...(before.teamLimits ?? []), ...(after.teamLimits ?? [])].map(({ team }) => team))];
  const places: readonly LimitPlace[] = [
    { kind: "topology" },
    ...teams.sort(compareText).map((team): LimitPlace => ({ kind: "team", team })),
  ];
  return places.flatMap((place) =>
    LIMIT_NAMES.filter((limit) => ownSetting(before, place, limit) !== ownSetting(after, place, limit)).map(
      (limit) => ({
        place,
        limit,
        before: limitStanding(before, place, limit),
        after: limitStanding(after, place, limit),
      }),
    ),
  );
}

/**
 * The refusal a re-apply gives a change, or undefined when it takes it: a
 * change to a kept key's role is refused, and so is a key added back
 * whose earlier position drains, as held by `drain` (#257). Every key removed
 * is taken (#259, 24 Dec 2026): its position drains when a session holds it,
 * ends at once when terminated, and retires when none does, its mail going
 * back to its senders. `holds` says, for each key added back, whether its
 * earlier position drains. The one rule an apply refuses by, which a plan
 * reads to mark each change, so the two cannot disagree.
 */
export function reapplyRefusal(change: TopologyChange, holds: AddedBackHolds): RefusedChange | undefined {
  switch (change.change) {
    case "position_removed":
      return undefined;
    case "position_role_changed":
      return change;
    case "position_added":
      // A key no earlier version held is not in `holds`, and is taken.
      return holds.get(change.key) === "drain"
        ? { change: "position_added", key: change.key, heldBy: "drain" }
        : undefined;
    case "teams":
    case "memberships":
    case "roles":
    case "limits":
      return undefined;
    default:
      return unreachable(change);
  }
}

/** What holds each key added back, by `drains`, as a plan judges it: whether its earlier position drains. */
export function addedBackHolds(drains: ReadonlyMap<PositionKey, boolean>): AddedBackHolds {
  return new Map(
    [...drains].map(([key, draining]): [PositionKey, AddedBackHold] => [key, draining ? "drain" : "none"]),
  );
}

/**
 * The keys of `removed` that `terminate` names, in `removed`'s order, once
 * each, or the refusal of the first key it names that `removed` does not
 * hold.
 */
function resolveTermination(
  removed: readonly PositionKey[],
  terminate: Termination | undefined,
): Result<readonly PositionKey[], Extract<TopologyError, { code: "topology_terminate_not_removed" }>> {
  if (terminate === undefined) return ok([]);
  if (terminate === "removed") return ok(removed);
  const removing = new Set(removed);
  const stray = terminate.find((key) => !removing.has(key));
  if (stray !== undefined) return err({ code: "topology_terminate_not_removed", key: stray });
  const named = new Set(terminate);
  return ok(removed.filter((key) => named.has(key)));
}

/** What the apply's checks give once all pass. */
type Judged = {
  readonly document: GroupDocument;
  readonly removed: readonly { readonly key: PositionKey; readonly id: PositionId }[];
  readonly terminating: readonly PositionKey[];
};

/** Each key of `before` that `document` does not hold, with its id, in `before`'s order of keys. */
function removedFrom(
  before: TopologyAppliedV7Payload,
  document: GroupDocument,
  joined: readonly PositionIdEntry[],
): readonly PositionIdEntry[] {
  const kept = new Set(document.positions.map(({ key }) => key));
  const groups = new Set<string>(document.groups?.map(({ key }) => key));
  return [
    ...before.positions.filter(({ key }) => !kept.has(key)),
    ...joined.filter(({ key }) => !groups.has(key.slice(0, key.lastIndexOf(".")))),
  ];
}

/**
 * The keys removed whose position a session holds, from each position loaded
 * from its own stream. A position of a key the version applied holds that is
 * not there, or retired or draining already, which an earlier apply removed,
 * is a bug elsewhere, and throws.
 */
function boundKeys(
  removed: readonly { readonly key: PositionKey; readonly id: PositionId }[],
  positions: ReadonlyMap<PositionId, Position>,
): ReadonlySet<PositionKey> {
  const bound = new Set<PositionKey>();
  for (const { key, id } of removed) {
    const status = positions.get(id)?.state.status;
    switch (status) {
      case "bound":
        bound.add(key);
        break;
      case "created":
        break;
      // No version holds a draining position's key: it drains only for an
      // apply that no longer holds it, and a key added back while it drains is refused.
      case undefined:
      case "absent":
      case "draining":
      case "retired":
        throw new Error(`ApplyTopology removes ${key}, whose position ${id} is ${status ?? "not loaded"}`);
      default:
        return unreachable(status);
    }
  }
  return bound;
}

/** The roles held in each team, as one text: sorted, without repeats. */
function memberships(document: GroupDocument): string {
  const held = new Set(
    [...document.positions, ...(document.groups ?? [])].map(({ team, role }) => JSON.stringify([team, role])),
  );
  return JSON.stringify([...held].sort(compareText));
}

function newPositionId(context: CallContext): PositionId {
  const made = positionId(context.newId());
  if (!made.ok) throw new Error(`The call context gave a new id that does not parse: ${made.error.code}`);
  return made.value;
}

/**
 * The hold of each key added back, from its latest earlier position loaded
 * from its own stream: `drain` while it drains, since its session is still
 * bound, and `none` once it is retired, which a drain that ended leaves too,
 * so a drain that ends between the operation's read and the command lets the
 * apply through. Any other state is a bug elsewhere, since a key retired from
 * a version was either retired or left draining, and throws.
 */
function drainHolds(
  addedBack: readonly { readonly key: PositionKey; readonly id: PositionId }[],
  loaded: ReadonlyMap<PositionId, Position>,
): AddedBackHolds {
  return new Map(
    addedBack.map(({ key, id }): [PositionKey, AddedBackHold] => {
      const status = loaded.get(id)?.state.status;
      switch (status) {
        case "draining":
          return [key, "drain"];
        case "retired":
          return [key, "none"];
        case undefined:
          throw new Error(`ApplyTopology adds back ${key}, whose earlier position ${id} was not loaded`);
        case "absent":
        case "created":
        case "bound":
          throw new Error(`ApplyTopology adds back ${key}, whose earlier position ${id} is ${status}`);
        default:
          return unreachable(status);
      }
    }),
  );
}

/** Open positions keep their role as long as their group remains. */
export function changedGroupRole(
  before: TopologyAppliedV7Payload,
  after: GroupDocument,
  joined?: readonly PositionIdEntry[],
): Extract<TopologyError, { code: "group_role_changed" }> | undefined {
  const open = new Set(
    (joined ?? before.kept).flatMap((entry) => (typeof entry === "string" ? [] : [entry.key.split(".")[0]])),
  );
  const roles = new Map(after.groups?.map(({ key, role }) => [key, role]));
  for (const { key, role } of before.document.groups ?? []) {
    if (open.has(key) && roles.has(key) && roles.get(key) !== role) return { code: "group_role_changed", key };
  }
  return undefined;
}

/** A group survives a ceiling edit, but neither removal nor a different role, even if later undone. */
export function currentGroup(
  topology: Topology,
  key: GroupKey,
): (NonNullable<GroupDocument["groups"]>[number] & { readonly appliedIn: number }) | undefined {
  const group = topology.at(topology.version)?.document.groups?.find((each) => each.key === key);
  if (group === undefined) return undefined;
  let appliedIn = topology.version;
  while (
    appliedIn > 1 &&
    topology.at(appliedIn - 1)?.document.groups?.some((each) => each.key === key && each.role === group.role)
  )
    appliedIn--;
  return { ...group, appliedIn };
}
