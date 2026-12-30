import { buildCharter, type CharterSource } from "../charter/charter.ts";
import type { RoleInTeam } from "../grant-set/grant-set.ts";
import { load } from "../model/model.ts";
import { Position } from "../position/position.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import { Topology } from "../topology/topology.ts";

// Whether a session is told its charter changed is read at each contact,
// never stored: the charter it was last given, against the one its position
// has now. A session that fetched the new charter, and one whose charter
// changed and changed back, is told nothing, with no event to retract.

/**
 * A membership's charter as a session was given it, and as the charter it
 * would be given now: for the same membership, or for `currentMembership`
 * when the charter compared is one a plan would give a position whose team
 * or role the plan changes.
 */
export type HeldCharter = {
  readonly given: CharterSource;
  readonly current: CharterSource;
  readonly membership: RoleInTeam;
  readonly currentMembership?: RoleInTeam;
};

/**
 * Whether the charter given says other words than the current one. Its text
 * names the version it was built from, so both are built at one version: a
 * version that moved under words that did not tells no one. The plan's list
 * of sessions holding an older charter comes from this function too.
 */
export function holdsOlderCharter(held: HeldCharter): boolean {
  const { given, current, membership } = held;
  return (
    buildCharter({ ...given, version: current.version }, membership).text !==
    buildCharter(current, held.currentMembership ?? membership).text
  );
}

/**
 * Whether `session` is to be told its charter changed: it is the session
 * bound to its position, and the charter it was last given (its binding's,
 * or a later handover's) says other words than its position's charter at the
 * version it is at. A session given no charter, as a binding recorded as
 * version 1 was, has nothing to compare and is not told.
 */
export async function charterChanged(
  tx: StorageTransaction,
  session: { readonly position: PositionId; readonly generation: number },
): Promise<boolean> {
  const older = await sessionHoldingOlder(tx, { position: session.position });
  return older?.generation === session.generation;
}

/**
 * The generation of the session bound to `position` when the charter it was
 * last given says other words than `current`, or by default than its
 * position's charter at the version it is at; none when no session is bound
 * or it says the same. The set told and a plan's list of sessions holding an
 * older charter both come from here, the plan's with the charter the
 * document planned would give.
 */
export async function sessionHoldingOlder(
  tx: StorageTransaction,
  asked: {
    readonly position: PositionId;
    /** A plan's charter, and the membership the plan gives the position, which a refused change can make another. */
    readonly current?: {
      readonly charter: CharterSource;
      readonly membership: RoleInTeam;
      readonly bindings: RoleBindings;
    };
  },
): Promise<{ readonly generation: number } | undefined> {
  const { model: position } = await load(tx, Position, asked.position);
  // A draining session still takes charters at its own version, as `handOverCharter` and `lastCharterVersion` treat
  // it, so it is told as a bound one is (issue #257).
  if (position.state.status !== "bound" && position.state.status !== "draining") return undefined;
  const last = position.lastCharterVersion();
  if (last === undefined) return undefined;
  const { model: topology } = await load(tx, Topology, position.state.topology);
  const given = topology.at(last);
  const current = asked.current?.charter ?? topology.at(position.state.topologyVersion);
  if (given === undefined || current === undefined) {
    throw new Error(
      `Topology ${position.state.topology} lacks a version position ${asked.position} was given or is at`,
    );
  }
  const membership = { team: position.state.team, role: position.state.role };
  const held = asked.current === undefined ? {} : { currentMembership: asked.current.membership };
  const bindings = asked.current?.bindings ?? (await load(tx, RoleBindings, position.state.topology)).model;
  const generation = position.state.session.generation;
  return holdsOlderCharter({
    given: { ...given, namesAdmins: bindings.namesAdminsAt(position.charterSequence(generation)) },
    current: { ...current, namesAdmins: bindings.firstAdminSequence !== undefined },
    membership,
    ...held,
  })
    ? { generation }
    : undefined;
}
