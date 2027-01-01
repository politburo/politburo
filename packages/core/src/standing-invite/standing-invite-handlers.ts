import { markBoundMail } from "../ask-lapse/ask-lapse.ts";
import { CredentialKey } from "../credential/credential.ts";
import { markReplacedSessionMail, returnUncollected } from "../delivery-return/delivery-return.ts";
import { markDue, returnsDueAt } from "../due/due.ts";
import type { StoredEvent } from "../event/event.ts";
import { indexGroupPositions, openPositions } from "../group-positions/group-positions.ts";
import type { CallContext } from "../handler/call-context.ts";
import { readOutcome } from "../handler/command-outcome.ts";
import { type Handler, handle, type ModelLoader } from "../handler/handler.ts";
import type { Host, PageHost } from "../host/host.ts";
import type { PersonSignIn } from "../identity/identity.ts";
import { lastHeardFrom } from "../last-heard/last-heard.ts";
import { load, parseEvent } from "../model/model.ts";
import { type CreatePosition, Position } from "../position/position.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import { drawName } from "../position-name/position-name.ts";
import { err, ok, type Result } from "../result/result.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import type { Secret } from "../secret/secret.ts";
import { type StandingInviteId, standingInviteId } from "../standing-invite-id/standing-invite-id.ts";
import type { Instant } from "../time/time.ts";
import { currentGroup, Topology } from "../topology/topology.ts";
import { groupPositionKey, type TopologyName } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import {
  coveredPositions,
  type IssueStandingInvite,
  type IssueStandingInviteAs,
  type IssueStandingInviteRefusal,
  issueStandingInviteRefusal,
  type JoinStandingInvite,
  type JoinStandingInviteError,
  type JoinStandingInviteRefusal,
  joinStandingInviteRefusal,
  type RevokeStandingInvite,
  type RevokeStandingInviteError,
  type RevokeStandingInviteRefusal,
  revokeStandingInviteRefusal,
  StandingInvite,
  type StandingInviteIssueError,
  type StandingSeat,
  standingInviteText,
} from "./standing-invite.ts";
import type { StandingInviteRedeemedPayload, StandingInviteTarget } from "./standing-invite-events.ts";
import { bindStandingSession, openStandingSeat, revokeReplacedInvite } from "./standing-invite-policies.ts";

// Issuing, revoking and joining are commands through `handle`. Issuing then
// computes the invite's text from what the command stored, under the host's
// credential key, as a role invite's is: the text is never part of the
// stored outcome, so a retry computes it again. Joining is given an invite
// whose text was checked already, by report-in, and the issuer's sign-in as
// the host's identity answered it, which is no storage and so is read before
// the command.

// Stream declarations are hints. Re-read open membership inside handle, and
// abort before any decision or stored outcome if another join changed it.
class ChangedSeats extends Error {
  readonly ids: readonly PositionId[];
  constructor(ids: readonly PositionId[]) {
    super("Standing group seats changed");
    this.ids = ids;
  }
}

async function withSeats<T>(
  initial: readonly PositionId[],
  run: (ids: readonly PositionId[]) => Promise<T>,
): Promise<T> {
  let ids = initial;
  for (let attempt = 0; ; attempt++) {
    try {
      return await run(ids);
    } catch (error) {
      if (!(error instanceof ChangedSeats) || attempt >= 3) throw error;
      ids = error.ids;
    }
  }
}

async function checkSeats(
  models: ModelLoader,
  invite: StandingInvite,
  chain: readonly StandingInvite[],
  declared: readonly PositionId[],
) {
  const state = invite.state;
  if (state.status !== "issued" || state.covers.kind !== "group") return undefined;
  const group = state.covers.group;
  const members = (await models.readIndex((tx) => openPositions(tx, state.topology))).filter((entry) =>
    entry.key.startsWith(`${group}.`),
  );
  const ids = members
    .filter(({ id }) =>
      [invite, ...chain].some((each) => each.state.status === "issued" && Object.hasOwn(each.state.lastJoins, id)),
    )
    .map((entry) => entry.id);
  if (ids.length !== declared.length || ids.some((id, i) => declared[i] !== id)) throw new ChangedSeats(ids);
  return members.length;
}

function initialSeats(invite: StandingInvite): readonly PositionId[] {
  if (invite.state.status !== "issued") return [];
  return invite.state.covers.kind === "group"
    ? Object.values(invite.state.lastJoins).flatMap((join) => (join ? [join.position] : []))
    : coveredPositions(invite.state.covers);
}

/** What issuing a standing invite needs of the host: its storage, and the secrets that hold the credential key. */
export type StandingInviteHost = Pick<Host, "storage" | "secrets">;

/** What revoking one needs of the host. */
export type StandingInviteRevokeHost = Pick<Host, "storage">;

/** What joining by one needs of the host: its storage, and its identity, which says whether the issuer still signs in. */
export type StandingInviteJoinHost = PageHost & Pick<Host, "identity" | "wake" | "notify">;

/** A standing invite as issued: its id, which names its stream, what it covers, its expiry, and its text. */
export type IssuedStandingInvite = {
  readonly id: StandingInviteId;
  readonly topology: TopologyName;
  readonly covers: StandingInviteTarget;
  readonly expiresAt: Instant;
  /** The invite's text: put it in an environment's settings, and nowhere else. */
  readonly text: Secret<string>;
};

/**
 * Thin: the role bindings and the applied topology of the topology the
 * command names are read for reference, and the invite decides. Both streams
 * are keyed by the topology's name, which the command carries. A replacement
 * reads the invite it replaces too, with that invite's chain and the
 * positions it covers, as the command names them from the read before it, so
 * the seats its chain holds are judged in the command's own transaction. The
 * invite it replaces is revoked by a policy in that transaction, as that
 * invite decides, so the decision writes the new invite's stream alone.
 */
const issueStandingInviteHandler: Handler<IssueStandingInviteAs, IssueStandingInviteRefusal> = {
  name: "IssueStandingInvite",
  error: issueStandingInviteRefusal,
  streams: (command) => {
    const replaced = command.replaces === undefined ? [] : [StandingInvite.stream(command.replaces)];
    const chain = (command.replacing?.chain ?? []).map((id) => StandingInvite.stream(id));
    const positions = (command.replacing?.positions ?? []).map((id) => Position.stream(id));
    return {
      reads: [
        RoleBindings.stream(command.topology),
        Topology.stream(command.topology),
        StandingInvite.stream(command.invite),
        ...replaced,
        ...chain,
        ...positions,
      ],
      writes: [StandingInvite.stream(command.invite)],
    };
  },
  async decide(models, command, context) {
    const { model: bindings } = await models.load(RoleBindings, command.topology);
    const { model: topology } = await models.load(Topology, command.topology);
    const { model: invite } = await models.load(StandingInvite, command.invite);
    if (command.replaces === undefined) return invite.issue(command, { bindings, topology }, context);
    const { model: old } = await models.load(StandingInvite, command.replaces);
    // One after another: calls on one storage transaction are never made together.
    const chain: StandingInvite[] = [];
    for (const id of command.replacing?.chain ?? []) chain.push((await models.load(StandingInvite, id)).model);
    await checkSeats(models, old, chain, command.replacing?.positions ?? []);
    const positions: Position[] = [];
    for (const id of command.replacing?.positions ?? []) positions.push((await models.load(Position, id)).model);
    return invite.issue(command, { bindings, topology, replaced: { invite: old, chain, positions } }, context);
  },
  policies: [revokeReplacedInvite],
  async judgeRetry(models, command) {
    // As for a role invite's retry (#408): one who may not manage the topology the retry names is refused, whoever
    // first sent it. An invite of another topology than the retry names is judged once the stored outcome is read.
    const { model: bindings } = await models.load(RoleBindings, command.topology);
    const issuer = command.issuedBy.id;
    return bindings.mayManage(issuer) ? ok(undefined) : err({ code: "standing_invite_not_owner", issuer });
  },
};

/**
 * Issues a standing invite. A retry of the same command id by the same
 * issuer returns the same invite, with the same text, or the same refusal,
 * and appends nothing, while the issuer may still manage the topology, as a role
 * invite's retry does: one who may not manage it is refused as
 * `standing_invite_not_owner`, a retry by another authorised person throws, and a retry
 * naming another topology is given the first invite only while the issuer
 * may also manage the invite's own topology.
 *
 * Every call takes a new id from the call context for the invite, and a
 * retry leaves it unused: the id returned is the stored stream's.
 *
 * Throws, storing nothing, when the host holds no usable credential key: see
 * {@link CredentialKey.fetch}.
 */
export async function issueStandingInvite(
  host: StandingInviteHost,
  call: { readonly command: IssueStandingInvite; readonly context: CallContext },
): Promise<Result<IssuedStandingInvite, StandingInviteIssueError>> {
  const { context } = call;
  // Fetched first, so a host with no key never stores an invite nobody could be given.
  const key = await CredentialKey.fetch(host.secrets);
  const invite = standingInviteId(context.newId());
  if (!invite.ok) throw new Error(`The call context gave a new id that does not parse: ${invite.error.code}`);
  const replaces = call.command.replaces;
  // What the replaced invite's issue recorded, which never changes, read first so the command can name those
  // streams; whether it was revoked or replaced meanwhile is judged inside the command.
  const replacing =
    replaces === undefined
      ? undefined
      : replacingReads(await host.storage.transaction(async (tx) => (await load(tx, StandingInvite, replaces)).model));
  const handled = await withSeats(replacing?.positions ?? [], (positions) =>
    handle(host.storage, {
      handler: issueStandingInviteHandler,
      command: {
        ...call.command,
        invite: invite.value,
        ...(replacing === undefined ? {} : { replacing: { ...replacing, positions } }),
      },
      context,
    }),
  );
  if (!handled.ok) {
    const { issuer, ...error } = handled.error;
    if (issuer !== call.command.issuedBy.id) throw handledForAnother(call.command.commandId, issuer, call.command);
    return err(error);
  }
  const [stored, revoked, ...rest] = handled.value;
  if (stored === undefined || rest.length > 0 || stored.stream.kind !== StandingInvite.streamKind) {
    throw new Error("IssueStandingInvite stored an outcome other than one StandingInviteIssued and its replacement");
  }
  // A replacement stores the revoke of the invite it replaces beside the issue; a retry naming another, or none
  // where the first named one, is a bug in the caller, which scopes its command id to what it asked.
  const replaced = revoked === undefined ? undefined : parseEvent(StandingInvite, revoked);
  if (
    replaced !== undefined &&
    (replaced.type !== "StandingInviteRevoked" || replaced.payload.replacedBy !== stored.stream.id)
  ) {
    throw new Error(
      "IssueStandingInvite stored beside its issue something other than the revoke of the invite it replaces",
    );
  }
  if (replaced?.stream.id !== replaces) {
    throw new Error(
      `Command id ${call.command.commandId} replaced ${replaced?.stream.id ?? "no invite"}, and was sent again replacing ${replaces ?? "none"}`,
    );
  }
  const event = parseEvent(StandingInvite, stored);
  if (event.type !== "StandingInviteIssued") {
    throw new Error(`IssueStandingInvite stored ${event.type} where StandingInviteIssued belongs`);
  }
  if (event.payload.issuedBy.id !== call.command.issuedBy.id) {
    throw handledForAnother(call.command.commandId, event.payload.issuedBy.id, call.command);
  }
  if (event.payload.topology !== call.command.topology) {
    const own = event.payload.topology;
    const { model: bindings } = await host.storage.transaction((tx) => load(tx, RoleBindings, own));
    if (!bindings.mayManage(call.command.issuedBy.id)) return err({ code: "standing_invite_not_owner" });
  }
  const id = standingInviteId(event.stream.id);
  if (!id.ok) throw new Error(`StandingInviteIssued is stored in a stream whose id does not parse: ${id.error.code}`);
  const { topology, covers, expiresAt } = event.payload;
  const text = await standingInviteText(key, id.value);
  return ok({ id: id.value, topology, covers, expiresAt, text });
}

/** What an issue that replaces `invite` names before it loads anything: the chain and positions its issue recorded, none for one never issued. */
function replacingReads(invite: StandingInvite): NonNullable<IssueStandingInviteAs["replacing"]> {
  switch (invite.state.status) {
    case "absent":
      return { chain: [], positions: [] };
    case "issued":
      return { chain: invite.state.replaces, positions: initialSeats(invite) };
    default:
      return unreachable(invite.state);
  }
}

/** A retry under a command id whose stored outcome was judged for another person. */
function handledForAnother(
  commandId: string,
  stored: string,
  command: { readonly issuedBy: { readonly id: string } } | { readonly revokedBy: { readonly id: string } },
): Error {
  const sent = "issuedBy" in command ? command.issuedBy.id : command.revokedBy.id;
  return new Error(`Command id ${commandId} was handled for ${stored}, and sent again by ${sent}`);
}

/**
 * Thin: the role bindings of the topology the command names are read, and
 * the invite decides, refusing one of another topology as never issued.
 */
const revokeStandingInviteHandler: Handler<RevokeStandingInvite, RevokeStandingInviteRefusal> = {
  name: "RevokeStandingInvite",
  error: revokeStandingInviteRefusal,
  streams: (command) => ({
    reads: [StandingInvite.stream(command.invite), RoleBindings.stream(command.topology)],
    writes: [StandingInvite.stream(command.invite)],
  }),
  async decide(models, command, context) {
    const { model: invite } = await models.load(StandingInvite, command.invite);
    const { model: bindings } = await models.load(RoleBindings, command.topology);
    return invite.revoke(command, bindings, context);
  },
  async judgeRetry(models, command) {
    // A revoke retried by one who may no longer manage the topology is refused, as an issue's retry is.
    const issuer = command.revokedBy.id;
    const { model: bindings } = await models.load(RoleBindings, command.topology);
    return bindings.mayManage(issuer)
      ? ok(undefined)
      : err({ code: "standing_invite_not_owner", invite: command.invite, issuer });
  },
};

/**
 * Revokes a standing invite of the command's topology for new joins, by an
 * owner or admin of that topology now; an invite of another is refused as
 * `standing_invite_invalid`, as one never issued is.
 * The sessions that joined by it stay. A retry of the same command id by the
 * same person returns the same answer while they may manage the topology; a retry
 * by another person, or for another invite, throws, since the stored outcome
 * was judged for the first.
 */
export async function revokeStandingInvite(
  host: StandingInviteRevokeHost,
  call: { readonly command: RevokeStandingInvite; readonly context: CallContext },
): Promise<Result<void, RevokeStandingInviteError>> {
  const { command, context } = call;
  const handled = await handle(host.storage, { handler: revokeStandingInviteHandler, command, context });
  if (!handled.ok) {
    const { invite, issuer, ...error } = handled.error;
    if (issuer !== command.revokedBy.id) throw handledForAnother(command.commandId, issuer, command);
    if (invite !== command.invite) throw joinedForAnother(command.commandId, invite, command.invite);
    return err(error);
  }
  const [stored, ...rest] = handled.value;
  if (stored === undefined || rest.length > 0) {
    throw new Error("RevokeStandingInvite stored an outcome other than one StandingInviteRevoked");
  }
  const event = parseEvent(StandingInvite, stored);
  if (event.type !== "StandingInviteRevoked") {
    throw new Error(`RevokeStandingInvite stored ${event.type} where StandingInviteRevoked belongs`);
  }
  if (event.stream.id !== command.invite) throw joinedForAnother(command.commandId, event.stream.id, command.invite);
  if (event.payload.revokedBy.id !== command.revokedBy.id) {
    throw handledForAnother(command.commandId, event.payload.revokedBy.id, command);
  }
  return ok(undefined);
}

/**
 * The join as handled: with the invite's topology, read first, absent for an
 * invite never issued, and the issuer's sign-in as identity answered it.
 */
type JoinStandingInviteIn = JoinStandingInvite & {
  readonly topology?: TopologyName;
  readonly issuer: PersonSignIn;
};

/**
 * Thin: the invite decides the seat from its positions as they stand, each
 * with its last contact, read in the command's own transaction so two joins
 * at once never both judge one seat silent, and from the topology and its
 * bindings; the policy has the position bind the session. Every position the
 * invite recorded is declared, since which one a join takes is known only
 * once they are loaded.
 */
function joinStandingInviteHandler(): Handler<JoinStandingInviteIn, JoinStandingInviteRefusal> {
  let groupJoin = false;
  let opening: { readonly creation: CreatePosition; readonly retire?: PositionId } | undefined;
  return {
    name: "JoinStandingInvite",
    error: joinStandingInviteRefusal,
    streams: (command) => {
      const positions = command.positions.map((position) => Position.stream(position));
      const chain = command.chain.map((id) => StandingInvite.stream(id));
      const topology =
        command.topology === undefined
          ? []
          : [RoleBindings.stream(command.topology), Topology.stream(command.topology)];
      return {
        reads: [StandingInvite.stream(command.invite), ...chain, ...topology, ...positions],
        writes: [StandingInvite.stream(command.invite), ...positions],
      };
    },
    async decide(models, command, context) {
      const { model: invite } = await models.load(StandingInvite, command.invite);
      const topologyName = command.topology;
      if (topologyName === undefined) {
        // Never issued: the invite refuses it before it would read the topology.
        return invite.join(
          command,
          {
            seats: [],
            chain: [],
            bindings: RoleBindings.fromEvents([]),
            issuer: command.issuer,
            topology: Topology.fromEvents([]),
          },
          context,
        );
      }
      const chain: StandingInvite[] = [];
      // One after another: calls on one storage transaction are never made together.
      for (const id of command.chain) chain.push((await models.load(StandingInvite, id)).model);
      const { model: bindings } = await models.load(RoleBindings, topologyName);
      const { model: topology } = await models.load(Topology, topologyName);
      const count = await checkSeats(models, invite, chain, command.positions);
      const seats: StandingSeat[] = [];
      // One after another: calls on one storage transaction are never made together.
      for (const id of command.positions) {
        const { model: position } = await models.load(Position, id);
        const heard = await models.readIndex((tx) => lastHeardFrom(tx, id));
        seats.push({ position, heard });
      }
      const reads = { seats, chain, bindings, issuer: command.issuer, topology };
      const state = invite.state;
      if (count === undefined || state.status !== "issued" || state.covers.kind !== "group")
        return invite.join(command, reads, context);
      groupJoin = true;
      const position = positionId(context.newId());
      if (!position.ok) throw new Error("Invalid new group position id");
      const name = await models.readIndex((tx) => drawName(tx, context));
      const joined = invite.join(
        command,
        { ...reads, opening: { count, position: position.value, named: name !== undefined } },
        context,
      );
      if (joined.ok && joined.value[0]?.payload.position === position.value) {
        const group = currentGroup(topology, state.covers.group);
        if (!group || !name) throw new Error("Group creation without group or name");
        opening = {
          creation: {
            commandId: command.commandId,
            position: position.value,
            topology: state.topology,
            topologyVersion: topology.version,
            key: groupPositionKey(group.key, name),
            team: group.team,
            role: group.role,
            origin: { kind: "join", group: group.key, name, credential: { kind: "standing_invite", id: state.id } },
          },
          ...(joined.retire ? { retire: joined.retire } : {}),
        };
      }
      return joined;
    },
    policies: [openStandingSeat(() => opening), bindStandingSession],
    // The mail the binding holds is marked in its own transaction, and a session a join replaced has its own mail
    // sent back, as for any binding that replaces another.
    writeIndexes: async (tx, { context, events }) => {
      await indexGroupPositions(tx, events);
      if (groupJoin) {
        const first = events[0];
        if (first?.type !== "StandingInviteRedeemed") throw new Error("Missing group redemption");
        const key = positionId(String(first.sequence));
        if (!key.ok) throw new Error("Invalid redemption sequence");
        await markDue(tx, { kind: "standing_join", position: key.value, at: context.now });
        if (opening?.retire)
          await markDue(tx, { kind: "returns", position: opening.retire, at: returnsDueAt(context.now) });
      }
      await markBoundMail(tx, { events, now: context.now });
      await markReplacedSessionMail(tx, { events, now: context.now });
    },
  };
}

/**
 * What a join gives: the position it took, the generation of the session
 * bound to it, and the topology version its binding records, from which
 * report-in builds the charter.
 */
export type JoinedStandingInvite = {
  readonly position: PositionId;
  readonly generation: number;
  readonly charterVersion: number;
};

/**
 * Joins by a standing invite whose text was checked already, and binds a
 * session to the seat the rules give. The invite is read first, in a
 * transaction of its own, for the positions its issue recorded and its
 * topology, so the command can name their streams before anything is loaded;
 * they are facts the issue recorded and never change. The issuer's sign-in is
 * asked of the host's identity then too, unless the command id has an outcome
 * stored or the invite is revoked or expired, where no answer is read: a
 * directory that does not answer throws, storing nothing, so the join is
 * tried again and no passing fault is stored as `standing_invite_issuer_gone`.
 *
 * A retry of the same command id for the same invite returns the seat the
 * first call got, and joins nothing again, only while the invite still
 * admits joins and that seat's session is the one the first call bound:
 * otherwise it is told why, as {@link StandingInvite.retryStands} judges,
 * and the next join is a new one. A retry for another invite throws: the
 * caller scopes its command id to the invite.
 */
export async function joinStandingInvite(
  host: StandingInviteJoinHost,
  call: {
    readonly command: Omit<JoinStandingInvite, "positions" | "chain" | "topology">;
    readonly context: CallContext;
  },
): Promise<Result<JoinedStandingInvite, JoinStandingInviteError>> {
  const { command, context } = call;
  const { model, earlier } = await host.storage.transaction(async (tx) => ({
    model: (await load(tx, StandingInvite, command.invite)).model,
    earlier: await readOutcome(tx, command.commandId),
  }));
  const read = joinReads(model, context);
  // A retry replays its first outcome, and the invite refuses a revoked or expired join before it reads the issuer,
  // so neither asks the directory. Every other join asks it, one whose issuer may no longer manage the topology included,
  // since the bindings that tell are read only inside the handler: that join throws while the directory is down.
  const issuer =
    read === undefined || read.refused || earlier !== undefined
      ? "never_held"
      : await host.identity.canSignIn(read.issuer);
  const groupJoin = model.state.status === "issued" && model.state.covers.kind === "group" && earlier === undefined;
  if (groupJoin) await host.wake.callAt(returnsDueAt(context.now));
  const handled = await withSeats(read?.positions ?? [], (positions) =>
    handle(host.storage, {
      handler: joinStandingInviteHandler(),
      command: {
        ...command,
        positions,
        chain: read?.chain ?? [],
        issuer,
        ...(read === undefined ? {} : { topology: read.topology }),
      },
      context,
    }),
  );
  if (!handled.ok) {
    const { invite, ...error } = handled.error;
    if (invite !== command.invite) throw joinedForAnother(command.commandId, invite, command.invite);
    return err(error);
  }
  const joined = joinOutcome(handled.value, model);
  if (groupJoin) await host.wake.callAt(context.now);
  if (joined.invite !== command.invite) throw joinedForAnother(command.commandId, joined.invite, command.invite);
  // A join was stored, so the invite was issued, which nothing undoes: the read before the command saw it.
  if (read === undefined)
    throw new Error(`Invite ${command.invite} was joined under ${command.commandId}, and read as never issued`);
  // A retry returns the stored outcome without deciding again, so whether its seat is still the join's is judged
  // now. For the first call it is, unless another join took the seat between the two transactions, which is told
  // so as a retry would be.
  const stands = await host.storage.transaction(async (tx) => {
    const { model: invite } = await load(tx, StandingInvite, command.invite);
    const { model: position } = await load(tx, Position, joined.redeemed.position);
    if (invite.state.status === "issued" && invite.state.covers.kind === "group") {
      const { covers, topology, replaces, id } = invite.state;
      // Origin survives later bindings, applies and retirement. Leave current
      // possession to retryStands so a valid but displaced join still lapses.
      const checkSeat = ({ state }: Position) => {
        if (
          state.status === "absent" ||
          state.topology !== topology ||
          state.role !== covers.role ||
          state.origin.kind !== "join" ||
          state.origin.group !== covers.group ||
          state.origin.credential.kind !== "standing_invite" ||
          (state.origin.credential.id !== id && !replaces.includes(state.origin.credential.id))
        )
          throw new Error("JoinStandingInvite stored a position outside its group or chain");
      };
      checkSeat(position);
      if (joined.retired !== undefined) {
        // Retirement is terminal. The fold checks the generation and version
        // against the binding immediately before the retirement, not today's topology.
        const { model: old } = await load(tx, Position, joined.retired);
        checkSeat(old);
        if (
          old.state.status !== "retired" ||
          old.state.retiredBy !== "session_end" ||
          old.state.sessionEndedBy !== "replaced"
        )
          throw new Error("JoinStandingInvite stored a replacement without retiring its predecessor");
      }
    }
    // The retry names the topology the join was judged in, the invite's own, as report-in names none.
    return invite.retryStands({ topology: read.topology, joined: joined.redeemed, position }, context);
  });
  if (joined.retired) {
    const old = positionId(joined.retired);
    if (!old.ok) throw new Error("Invalid retired position");
    await host.notify.mailWaiting(old.value);
    await returnUncollected(host, { position: old.value, context });
  }
  if (!stands.ok) {
    const { invite: _invite, ...error } = stands.error;
    return err(error);
  }
  const { position, generation } = joined.redeemed;
  return ok({ position, generation, charterVersion: joined.charterVersion });
}

/** What a join reads of its invite before the command: none for one never issued. */
function joinReads(
  invite: StandingInvite,
  context: CallContext,
):
  | {
      readonly positions: readonly PositionId[];
      readonly chain: readonly StandingInviteId[];
      readonly topology: TopologyName;
      readonly issuer: string;
      /** Whether the invite is revoked or expired, so a join is refused before its issuer is judged. */
      readonly refused: boolean;
    }
  | undefined {
  switch (invite.state.status) {
    case "absent":
      return undefined;
    case "issued":
      return {
        positions: initialSeats(invite),
        chain: invite.state.replaces,
        topology: invite.state.topology,
        issuer: invite.state.issuedBy.id,
        refused: invite.state.revoked !== undefined || context.now >= invite.state.expiresAt,
      };
    default:
      return unreachable(invite.state);
  }
}

/** A retry under a command id whose stored outcome belongs to another invite: a bug in the caller. */
function joinedForAnother(commandId: string, stored: string, sent: StandingInviteId): Error {
  return new Error(`Command id ${commandId} was handled for invite ${stored}, and sent again for ${sent}`);
}

/** A redemption and binding, with a creation and possibly a retirement between them for a new group position. */
function joinOutcome(
  stored: readonly StoredEvent[],
  invite: StandingInvite,
): {
  readonly invite: string;
  readonly redeemed: StandingInviteRedeemedPayload;
  readonly retired?: string;
  readonly charterVersion: number;
} {
  const redeemedEvent = stored[0];
  const boundEvent = stored.at(-1);
  if (redeemedEvent === undefined || boundEvent === undefined || stored.length < 2 || stored.length > 4) {
    throw new Error(`JoinStandingInvite stored ${stored.length} events where a join and a binding belong`);
  }
  const redeemed = parseEvent(StandingInvite, redeemedEvent);
  if (redeemed.type !== "StandingInviteRedeemed") {
    throw new Error(`JoinStandingInvite stored ${redeemed.type} where StandingInviteRedeemed belongs`);
  }
  if (
    redeemed.stream.kind !== StandingInvite.streamKind ||
    stored.slice(1).some((event) => event.stream.kind !== Position.streamKind || event.commandId !== redeemed.commandId)
  )
    throw new Error("JoinStandingInvite stored events from another stream kind or command");
  const bound = parseEvent(Position, boundEvent);
  if (
    bound.type !== "SessionBound" ||
    bound.stream.id !== redeemed.payload.position ||
    bound.payload.generation !== redeemed.payload.generation ||
    bound.payload.boundBy.kind !== "standing_invite" ||
    bound.payload.boundBy.id !== redeemed.stream.id
  ) {
    throw new Error("JoinStandingInvite stored a binding other than the one its join took");
  }
  const { charterVersion } = bound.payload;
  if (charterVersion === undefined)
    throw new Error("JoinStandingInvite stored a binding that records no charter version");
  const state = invite.state;
  const creation = stored.length > 2 ? stored.at(-2) : undefined;
  if (creation !== undefined) {
    const created = parseEvent(Position, creation);
    if (
      state.status !== "issued" ||
      state.covers.kind !== "group" ||
      created.type !== "PositionCreated" ||
      created.stream.id !== bound.stream.id ||
      created.payload.origin.kind !== "join" ||
      created.payload.origin.credential.kind !== "standing_invite" ||
      created.payload.origin.credential.id !== redeemed.stream.id ||
      created.payload.origin.group !== state.covers.group ||
      created.payload.role !== state.covers.role ||
      created.payload.topology !== state.topology ||
      created.payload.topologyVersion !== charterVersion ||
      bound.payload.generation !== 1
    )
      throw new Error("JoinStandingInvite stored a creation that disagrees with its invite or binding");
    const retirement = stored.length === 4 ? stored[1] : undefined;
    if (retirement !== undefined) {
      const retired = parseEvent(Position, retirement);
      if (
        retired.type !== "PositionRetired" ||
        retired.v !== 2 ||
        retired.payload.ended.by !== "replaced" ||
        retired.stream.id === bound.stream.id ||
        retired.payload.topologyVersion !== charterVersion
      )
        throw new Error("JoinStandingInvite stored an invalid replacement retirement");
      return { invite: redeemed.stream.id, redeemed: redeemed.payload, charterVersion, retired: retired.stream.id };
    }
  } else if (state.status === "issued" && state.covers.kind === "group" && redeemed.payload.replaced === undefined) {
    throw new Error("JoinStandingInvite stored a new group binding without a creation");
  }
  return { invite: redeemed.stream.id, redeemed: redeemed.payload, charterVersion };
}
