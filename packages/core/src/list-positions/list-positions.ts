import { buildCharter, type Charter } from "../charter/charter.ts";
import { lastEvent } from "../event-store/event-store.ts";
import { type RoleInTeam, reachesByPath, sameRoleInTeam } from "../grant-set/grant-set.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { Host } from "../host/host.ts";
import type { Caller } from "../identity/identity.ts";
import { readRetiredMail, readUnread } from "../inbox/inbox.ts";
import { type LastHeard, lastHeardFrom, listeningOf, presenceOf } from "../last-heard/last-heard.ts";
import { load, parseEvent } from "../model/model.ts";
import { Position } from "../position/position.ts";
import type { SessionCaller, SessionPositionRetired } from "../position/session-token.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { POSITION_LIST_PAGE_MAX, type PositionListEntry, readPositionList } from "../position-list/position-list.ts";
import { err, ok, type Result } from "../result/result.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import { readDeliveriesInDay } from "../send-counts/send-counts.ts";
import type { SessionLink } from "../session-link/session-link.ts";
import type { StandingInviteId } from "../standing-invite-id/standing-invite-id.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import type { Instant } from "../time/time.ts";
import { Topology } from "../topology/topology.ts";
import { type ListedGroup, listedGroups, type NormalisedTopology } from "../topology-document/topology-document.ts";
import type { PositionKey, RoleName, TeamPath, TopologyName } from "../topology-document/topology-names.ts";
import { attendanceOf, lapseStands } from "../unattended/unattended.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// Listing a topology's positions, for an owner, an admin or a session of the
// topology: the position list, joined at read time with when each was last
// heard from, and whether each is present. An owner or admin is given every position;
// a session is given its own and those its charter says it may direct or
// message, each saying which. A read, not a command: it takes no command id,
// appends nothing and stores no outcome.

/** List `topology`'s positions after the cursor `after`, 0 the first time, for `caller`. */
export type ListPositions = {
  readonly topology: TopologyName;
  readonly caller: Extract<Caller, { readonly kind: "person" }> | SessionCaller;
  readonly after: number;
};

/**
 * How a session may address a position it is given: `self` its own;
 * `direct` one its charter says it may direct, a `direct` grant of its
 * membership reaching the position's; `message` one it may message and not
 * direct. A `direct` position may be sent a directive; whether it may also be
 * informed is its charter's `message` list, since neither grant implies the
 * other.
 */
export type Addressing = "self" | "direct" | "message";

/** One position as an owner or admin sees it, and as a session sees it with how it may address it. */
export type ListedPosition = {
  readonly id: PositionId;
  readonly key: PositionKey;
  readonly team: TeamPath;
  readonly role: RoleName;
  /** The generation of the position's current binding; absent while no session is bound. */
  readonly generation?: number;
  /** When the position began to drain; absent while it does not (see `PositionDrainApplied`). */
  readonly drainingSince?: Instant;
  /** The last instant of its drain, where the apply gave the drain a limit; absent otherwise (#297). */
  readonly drainEndsBy?: Instant;
  /**
   * For a position whose drain ended, the version it retired in; absent for one not retired. Given to an owner or admin
   * alone, until a later position of its topology and key has a row (see `readPositionList`).
   */
  readonly retiredIn?: number;
  /**
   * The time kept of the current binding's session's last contact; absent when it has made none. A contact
   * moves it only by `CONTACT_GRANULARITY` or more, unless it is a receive that moves the ask kept or it gives a
   * link other than the one kept, either of which moves it by any amount forward (see `recordContact`), so the
   * session may have been heard from up to a minute later.
   */
  readonly lastHeardAt?: Instant;
  /** Whether the time kept is within `PRESENCE_WINDOW` and a `CONTACT_GRANULARITY` more of the call's time (see `presenceOf`). */
  readonly present: boolean;
  /** How the session that asked may address the position; absent for an owner or admin. */
  readonly addressing?: Addressing;
  /** Whether the position's mail is being read, for an owner or admin; absent for a session (see {@link MailWatch}). */
  readonly mail?: MailWatch;
  /**
   * The web address the current binding's session gave, for an owner or admin, so they can go to a session whose
   * mail waits; absent for a session, for a position no session is bound to, and when the session bound now gave
   * none, though an earlier one did (see `recordContact`).
   */
  readonly link?: SessionLink;
  /**
   * How many deliveries the position made to positions in the last 24 hours, as its day's limit counts them,
   * for an owner or admin; absent for a session. Three positions with the same count and nothing to show for it are
   * a slow ring, which no limit ends (#381, step 4; see `readDeliveriesInDay`).
   */
  readonly sentInDay?: number;
  /**
   * The standing invite the current binding's session joined by, for an owner or admin; absent for a session, and
   * for a binding made by any other credential (#490).
   */
  readonly joinedBy?: StandingInviteId;
};

/**
 * What an owner or admin is shown of a position's mail, beside its presence: how
 * many deliveries wait with no receipt ack from the session now bound and
 * since when the oldest has, when
 * the current binding's session last asked for mail, and whether it still
 * does. A session is heard from by every call it makes, a heartbeat included,
 * so a session working on with its listener gone reads as present while its
 * mail waits; whether it asks is what shows it (issue #256). Computed when
 * asked, never stored.
 */
export type MailWatch = {
  /**
   * How many deliveries wait with no receipt ack from the session now bound,
   * handed over or not: one an earlier session acked counts only before retirement.
   */
  readonly unread: number;
  /** On retirement, how many receipts stay unfinished and will never go back to the sender. */
  readonly takenUnfinished?: number;
  /** When the oldest of them was created; absent when none waits. */
  readonly oldestUnreadAt?: Instant;
  readonly earliestCollectBy?: Instant;
  /** The time kept of the current binding's last ask for mail; absent when it has asked for none. */
  readonly lastAskedAt?: Instant;
  /** Whether the binding asked for mail within `PRESENCE_WINDOW` and an `ASK_GRANULARITY` more (see `listeningOf`). */
  readonly listening: boolean;
  /**
   * Whether mail has waited unread longer than the unread mail's gap, `PRESENCE_WINDOW` and a `CONTACT_GRANULARITY` more,
   * while no listener asks: what an owner should look at, as `attendanceOf` judges it. A position no session holds
   * is marked as well, and so is one whose binding's lapse still stands, as `lapseStands` judges it, whatever it
   * read since, so the list calls unattended every position a telling names (#14, step 2, change 4).
   */
  readonly unattended: boolean;
};

/**
 * One page of a topology's positions, the cursor to list from next, and
 * whether more follow. For a session, `more` says whether more positions it is
 * given follow, not whether the topology holds more.
 */
export type PositionList = {
  readonly groups?: readonly ListedGroup[];
  readonly positions: readonly ListedPosition[];
  readonly next: number;
  readonly more: boolean;
};

export type PositionListError =
  /**
   * The person is neither an owner nor an admin of the topology, or the topology was never
   * applied, so it has no owner: one code for both, so a person learns
   * nothing of a topology they do not own, not even whether it exists.
   */
  | { readonly code: "position_list_not_owner" }
  /**
   * The session's position is not a position of the topology the call
   * names. Judged from the position alone, so a session learns nothing of
   * another topology, not even whether it exists.
   */
  | { readonly code: "position_list_session_unknown" }
  /** The generation the session token proved is no longer the position's current binding: a later session holds it. */
  | { readonly code: "session_replaced" }
  | SessionPositionRetired;

/**
 * How the session `viewer` holds, through its position and the charter of
 * its membership, may address the position `entry`: its own, one it may
 * direct, one it may only message, or `undefined` for one it is not given.
 * The charter's lists come from the one reach rule the authority check uses,
 * so a session is given exactly the positions it may send to. Pure.
 */
export function addressingOf(
  viewer: { readonly position: PositionId; readonly charter: Charter },
  entry: Pick<PositionListEntry, "position" | "team" | "role">,
): Addressing | undefined {
  if (entry.position === viewer.position) return "self";
  const target = { team: entry.team, role: entry.role };
  if (viewer.charter.mayDirect.some((each) => sameRoleInTeam(each, target))) return "direct";
  if (viewer.charter.mayMessage.some((each) => sameRoleInTeam(each, target))) return "message";
  return undefined;
}

/**
 * How the session `viewer` holds, through a draining position and the
 * charter of its membership at the version the position last held, may
 * address the position `entry`: `message` for a supervisor of its position
 * there that it may message, and `undefined` for every other position, its
 * own included. A draining session sends only an inform, and only to a
 * supervisor (see `Message.send`), so its list gives the positions it may
 * hand its work over to and nothing else. Decided from the charter's lists,
 * `directedBy` for a supervisor and `mayMessage` for an inform, the one reach
 * rule the authority check uses. Pure.
 */
export function drainingAddressingOf(
  viewer: { readonly position: PositionId; readonly charter: Charter },
  entry: Pick<PositionListEntry, "position" | "team" | "role">,
): "message" | undefined {
  if (entry.position === viewer.position) return undefined;
  const target = { team: entry.team, role: entry.role };
  const supervises = viewer.charter.directedBy.some((each) => sameRoleInTeam(each, target));
  const informs = viewer.charter.mayMessage.some((each) => sameRoleInTeam(each, target));
  return supervises && informs ? "message" : undefined;
}

/**
 * How a session that does not drain may address the draining position
 * `entry`, as a send to a draining position is judged: only a supervisor of
 * the position at the version it last held sends to it, one that still
 * supervises it at the topology's current version (see `supervisesDrained`
 * in the message model). `last` is the viewer's charter at the version the
 * position last held, where its team and role are held; at the current
 * version, which no longer holds its key and may hold no other position of
 * its team and role, they are read by path from the document's grants, as if
 * they still stood (see `reachesByPath`). A supervisor may send it a
 * directive, which needs no grant beyond the `direct` grant at both versions,
 * so such a position is `direct`, as {@link addressingOf} names a position
 * that may be directed whether or not it may also be informed; every other
 * position is not given. Pure.
 */
function drainedAddressingOf(
  viewer: {
    readonly membership: RoleInTeam;
    readonly last: Charter;
    readonly current: Pick<NormalisedTopology, "roles">;
  },
  entry: Pick<PositionListEntry, "team" | "role">,
): "direct" | undefined {
  const target = { team: entry.team, role: entry.role };
  const supervisedThen = viewer.last.mayDirect.some((each) => sameRoleInTeam(each, target));
  const supervisedNow = reachesByPath(viewer.current, { kind: "direct", holder: viewer.membership, target });
  return supervisedThen && supervisedNow ? "direct" : undefined;
}

/**
 * A page of `topology`'s positions, at most {@link POSITION_LIST_PAGE_MAX},
 * in the order their apply created them, each with its binding's generation,
 * when that binding's session was last heard from and whether it is present
 * at the call's time (see `presenceOf`), and, for a position an apply
 * drained, when its drain was recorded.
 *
 * The caller is judged first. A person, from the topology's role bindings,
 * as issuing a code judges its issuer: one who holds neither role is
 * `position_list_not_owner` and learns nothing of the positions, and an owner or admin
 * is given every position. A session, from its position: one of another
 * topology is `position_list_session_unknown`, one whose position was
 * retired since its token was checked is `session_position_retired`, and one
 * a later binding replaced since then is `session_replaced`, whether or not
 * its position has since retired: only the last session of a drain that
 * ended is told it retired. A position
 * retired with no session is in no one's list, and one whose drain ended is
 * in the list for an owner or admin alone, with the version it retired in, until a later position
 * of its topology and key has a row. A session is
 * given its own position and each its charter says it may direct or message
 * (see {@link addressingOf}), each with how. A draining session, whose
 * position an apply no longer holds, is judged at the version its position
 * last held, and given only the supervisors there that it may inform, each as
 * `message`, and not its own (see {@link drainingAddressingOf}); the owners,
 * whom it may inform too, are no position and in no session's list. A
 * supervisor there that drains too is given only if the draining session
 * directed it at the version that supervisor last held, as the send judges
 * two draining positions. A draining position in the list of a session that
 * does not drain is given as the send to it judges it: only to a session
 * that directed it at the version it last held and directs its role at the
 * current one, and then as `direct` (see {@link drainedAddressingOf}). The
 * others are passed over, and the page holds the next positions it is given, so a session paging to the
 * end is given each exactly once. `next` is the cursor of the last position
 * given, or `after` when none is, and `more` says whether a position it is
 * given follows.
 *
 * The caller's standing, the list and every last contact are read in one
 * transaction, so the generation each contact is compared with is the
 * binding's as it stands in that same reading. Appends nothing and stores no
 * outcome.
 *
 * Throws when `after` is not an integer of zero or more that a number holds
 * exactly: the boundary parses it first. Throws when a session's topology
 * was never applied, or is at another version than its position. A position
 * exists only through an apply of its topology, which records the topology in
 * the same transaction, so a session whose topology was never applied is always
 * a bug. A position moves to a later version only by a `PositionVersionApplied`
 * in the apply's own transaction, which a re-apply records for every position
 * it keeps, so a kept position left behind meets the version's throw, and is
 * a bug. A draining position also stays at the version it last held, and is
 * read at that version, which its topology keeps; a retired one stays at its
 * old version too, but is answered before the topology's version is read.
 */
export function listPositions(
  host: Pick<Host, "storage">,
  call: { readonly request: ListPositions; readonly context: CallContext },
): Promise<Result<PositionList, PositionListError>> {
  const { topology, caller, after } = call.request;
  const { now } = call.context;
  return host.storage.transaction(async (tx) => {
    const chooser = await chooserFor(tx, { topology, caller });
    if (!chooser.ok) return chooser;
    const page = await chosenPage(tx, { topology, after, choose: chooser.value });
    const positions: ListedPosition[] = [];
    // One after another: calls on one storage transaction are never made together.
    for (const { entry, addressing } of page.chosen) {
      const { generation } = entry;
      // A position whose drain ended holds no binding, and the contact kept is its last session's, which says
      // nothing of it now: it is read as never heard from, not present and not listening, with any mail still
      // waiting there shown to its owner.
      const heard = entry.retiredIn === undefined ? await lastHeardFrom(tx, entry.position) : undefined;
      const presence = presenceOf({ generation, heard, now });
      const mail = caller.kind === "person" ? await mailWatchOf(tx, { entry, heard, now }) : undefined;
      // The link kept is the generation's heard from, which may be a binding a later one replaced before its
      // session called: an owner is shown only the session bound now's.
      const link =
        caller.kind === "person" && heard !== undefined && heard.generation === generation ? heard.link : undefined;
      // Counted by position, whatever session sent: a session that takes a position over is held to what the
      // last one sent, and an owner is shown that.
      const sentInDay =
        caller.kind === "person" ? await readDeliveriesInDay(tx, { sender: entry.position, at: now }) : undefined;
      positions.push({
        id: entry.position,
        key: entry.key,
        team: entry.team,
        role: entry.role,
        ...(generation === undefined ? {} : { generation }),
        ...(entry.drainingSince === undefined ? {} : { drainingSince: entry.drainingSince }),
        ...(entry.drainEndsBy === undefined ? {} : { drainEndsBy: entry.drainEndsBy }),
        ...(entry.retiredIn === undefined ? {} : { retiredIn: entry.retiredIn }),
        ...presence,
        ...(addressing === undefined ? {} : { addressing }),
        ...(mail === undefined ? {} : { mail }),
        ...(link === undefined ? {} : { link }),
        ...(sentInDay === undefined ? {} : { sentInDay }),
        ...(caller.kind !== "person" || entry.joinedBy === undefined ? {} : { joinedBy: entry.joinedBy }),
      });
    }
    // Groups do not consume position cursors. Give the whole list once,
    // on the first page for an owner or admin, even if it has no positions.
    if (caller.kind === "person" && after === 0) {
      // Every apply carries its complete document, including empty groups.
      const latest = await lastEvent(tx, Topology.stream(topology));
      const groups = latest === undefined ? [] : listedGroups(parseEvent(Topology, latest).payload.document);
      if (groups.length > 0) return ok({ groups, positions, next: page.next, more: page.more });
    }
    return ok({ positions, next: page.next, more: page.more });
  });
}

/**
 * What an owner or admin is shown of `position`'s mail at `now`, for a position whose
 * current binding is `generation`, whose binding's recorded lapse is `lapse`
 * and whose last contact is `heard`, marked unattended as {@link attendanceOf}
 * judges it, which wake's alarm shares, or while the lapse stands, as
 * {@link lapseStands} judges it for the telling.
 */
async function mailWatchOf(
  tx: StorageTransaction,
  seen: {
    readonly entry: PositionListEntry;
    readonly heard: LastHeard | undefined;
    readonly now: Instant;
  },
): Promise<MailWatch> {
  const { entry, heard, now } = seen;
  const { position, generation, lapse } = entry;
  // Only a joined member has a dot in its parsed position key.
  const { unread, ...retained } =
    entry.retiredIn === undefined
      ? { unread: await readUnread(tx, { position, now, generation }) }
      : await readRetiredMail(tx, { position, now, origin: entry.key.includes(".") ? "group" : "numbered" });
  const listening = listeningOf({ generation, heard, now });
  // The list keeps only the current binding's lapse: a new binding or a retirement clears it.
  const lapsed = lapseStands({ lapse, lastAskedAt: listening.lastAskedAt });
  const unattended = lapsed || attendanceOf({ unread, listening, now }).kind === "unattended";
  if (unread.kind === "none") return { unread: 0, ...retained, ...listening, unattended };
  return {
    ...retained,
    unread: unread.count,
    oldestUnreadAt: unread.oldestAt,
    ...(unread.earliestCollectBy === undefined ? {} : { earliestCollectBy: unread.earliestCollectBy }),
    ...listening,
    unattended,
  };
}

/** Whether a position is given to the caller, and with what addressing: `given` with none for an owner or admin. */
type Choice = { readonly kind: "given"; readonly addressing?: Addressing } | { readonly kind: "passed_over" };

type Chooser = (entry: PositionListEntry) => Choice;

/** How the caller is given positions, once judged: every one for an owner or admin, the reached ones for a session. */
async function chooserFor(
  tx: StorageTransaction,
  judged: { readonly topology: TopologyName; readonly caller: ListPositions["caller"] },
): Promise<Result<Chooser, PositionListError>> {
  const { topology, caller } = judged;
  switch (caller.kind) {
    case "person": {
      const { model: bindings } = await load(tx, RoleBindings, topology);
      if (!bindings.mayManage(caller.id)) return err({ code: "position_list_not_owner" });
      return ok(() => ({ kind: "given" }));
    }
    case "position": {
      const { model: position } = await load(tx, Position, caller.position);
      const { state } = position;
      if (state.status === "absent") return err({ code: "position_list_session_unknown" });
      // Before the topology, so a session whose position was retired or replaced is told to stop whatever topology
      // it names. A retired position holds no session, and the last one of a drain that ended is told so by its own
      // code, where the generation's check would say a later session holds it; one a later binding replaced before
      // the drain ended is told it was replaced, as its token's check would tell it (#258).
      if (state.status === "retired") {
        return err({
          code: position.standing(caller.generation) === "replaced" ? "session_replaced" : "session_position_retired",
        });
      }
      // A draining position admits the session its drain narrowed, which is then given its supervisors alone.
      if (!position.admits(caller.generation)) return err({ code: "session_replaced" });
      if (state.topology !== topology) return err({ code: "position_list_session_unknown" });
      const { model: applied } = await load(tx, Topology, topology);
      if (applied.state.status !== "applied") {
        throw new Error(`Position ${caller.position} is of topology ${topology}, which was never applied`);
      }
      const membership = { team: state.team, role: state.role };
      // The charter of the session's membership at the version a draining position last held, its own or a row's,
      // built once a version for the call, since a page may read past many draining rows at one version.
      const charters = new Map<number, Charter>();
      const charterAt = (version: number, drained: PositionId): Charter => {
        const kept = charters.get(version);
        if (kept !== undefined) return kept;
        const at = applied.at(version);
        if (at === undefined) {
          throw new Error(
            `Position ${drained} drains at version ${version} of topology ${topology}, which never applied it`,
          );
        }
        const built = buildCharter(at, membership);
        charters.set(version, built);
        return built;
      };
      if (state.status === "draining") {
        const viewer = { position: caller.position, charter: charterAt(state.topologyVersion, caller.position) };
        return ok((entry) => {
          if (entry.retiredIn !== undefined) return { kind: "passed_over" };
          const addressing = drainingAddressingOf(viewer, entry);
          if (addressing === undefined) return { kind: "passed_over" };
          // A draining row is sent to only by a supervisor of it at the version it last held, which a draining
          // session is judged at alone, as the send judges two draining positions (see `supervisesAt`).
          const supervisesRow =
            entry.drainingSince === undefined ||
            charterAt(entry.topologyVersion, entry.position).mayDirect.some((each) => sameRoleInTeam(each, entry));
          return supervisesRow ? { kind: "given", addressing } : { kind: "passed_over" };
        });
      }
      if (applied.state.version !== state.topologyVersion) {
        throw new Error(
          `Topology ${topology} is at version ${applied.state.version}, but position ${caller.position} is at version ${state.topologyVersion}`,
        );
      }
      const viewer = { position: caller.position, charter: buildCharter(applied.state, membership) };
      const current = applied.state.document;
      return ok((entry) => {
        // A retired position takes no mail, so a session, which is given only what it may send to, passes it over.
        if (entry.retiredIn !== undefined) return { kind: "passed_over" };
        const addressing =
          entry.drainingSince === undefined
            ? addressingOf(viewer, entry)
            : drainedAddressingOf(
                { membership, last: charterAt(entry.topologyVersion, entry.position), current },
                entry,
              );
        return addressing === undefined ? { kind: "passed_over" } : { kind: "given", addressing };
      });
    }
    default:
      return unreachable(caller);
  }
}

/**
 * The next positions after `after` that `choose` gives, at most
 * {@link POSITION_LIST_PAGE_MAX}, reading the list a page at a time until the
 * page is full and one more is found, or the list ends. `next` is the cursor
 * of the last position given, or `after` when none is, as the list's own
 * pages say it, so a caller learns nothing of the positions passed over, not
 * even that any follow; `more` says whether one more was found.
 */
async function chosenPage(
  tx: StorageTransaction,
  read: { readonly topology: TopologyName; readonly after: number; readonly choose: Chooser },
): Promise<{
  readonly chosen: readonly { readonly entry: PositionListEntry; readonly addressing?: Addressing }[];
  readonly next: number;
  readonly more: boolean;
}> {
  const { topology, choose } = read;
  const chosen: { readonly entry: PositionListEntry; readonly addressing?: Addressing }[] = [];
  const next = (): number => chosen.at(-1)?.entry.cursor ?? read.after;
  for (let at = read.after; ; ) {
    const page = await readPositionList(tx, { topology, after: at, limit: POSITION_LIST_PAGE_MAX });
    for (const entry of page.entries) {
      const choice = choose(entry);
      if (choice.kind === "given") {
        if (chosen.length === POSITION_LIST_PAGE_MAX) return { chosen, next: next(), more: true };
        chosen.push(choice.addressing === undefined ? { entry } : { entry, addressing: choice.addressing });
      }
    }
    if (!page.more) return { chosen, next: next(), more: false };
    at = page.next;
  }
}
