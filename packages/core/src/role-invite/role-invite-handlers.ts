import { markBoundMail } from "../ask-lapse/ask-lapse.ts";
import { CredentialKey } from "../credential/credential.ts";
import { markReplacedSessionMail } from "../delivery-return/delivery-return.ts";
import type { StoredEvent } from "../event/event.ts";
import { groupCount, indexGroupPositions } from "../group-positions/group-positions.ts";
import type { CallContext } from "../handler/call-context.ts";
import { type Command, type Handler, handle } from "../handler/handler.ts";
import type { Host } from "../host/host.ts";
import { load, parseEvent } from "../model/model.ts";
import { Position } from "../position/position.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import { drawName } from "../position-name/position-name.ts";
import { err, ok, type Result } from "../result/result.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import { type RoleInviteId, roleInviteId } from "../role-invite-id/role-invite-id.ts";
import type { Secret } from "../secret/secret.ts";
import type { Instant } from "../time/time.ts";
import { Topology } from "../topology/topology.ts";
import type { GroupKey, RoleName, TeamPath, TopologyName } from "../topology-document/topology-names.ts";
import { groupPositionKey } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import {
  type IssueRoleInvite,
  type IssueRoleInviteAs,
  type IssueRoleInviteRefusal,
  issueRoleInviteRefusal,
  type RedeemRoleInvite,
  type RedeemRoleInviteError,
  type RedeemRoleInviteRefusal,
  RoleInvite,
  type RoleInviteIssueError,
  redeemRoleInviteRefusal,
} from "./role-invite.ts";
import { bindInvitedSession } from "./role-invite-policies.ts";

// Issuing and redeeming are commands through `handle`. Issuing then computes
// the invite's text from what the command stored, under the host's
// credential key, as an enrolment code's is: the text is never part of the
// stored outcome, so a retry computes it again. Redeeming is given an invite
// whose text was checked already, by report-in.

/** What issuing an invite needs of the host: its storage, and the secrets that hold the credential key. */
export type RoleInviteHost = Pick<Host, "storage" | "secrets">;

/** What redeeming an invite needs of the host. */
export type RoleInviteRedeemHost = Pick<Host, "storage">;

/** An invite as issued: its id, which names its stream, what it invites to, and its text. */
export type IssuedRoleInvite = {
  readonly id: RoleInviteId;
  readonly topology: TopologyName;
  readonly group?: GroupKey;
  readonly team: TeamPath;
  readonly role: RoleName;
  readonly uses: number;
  readonly expiresAt: Instant;
  /** The invite's text: give it to the sessions that are to join, and nowhere else. */
  readonly text: Secret<string>;
};

/**
 * Thin: the role bindings and the applied topology of the topology the
 * command names are read for reference, and the invite decides. Both streams
 * are keyed by the topology's name, which the command carries.
 */
const issueRoleInviteHandler: Handler<IssueRoleInviteAs, IssueRoleInviteRefusal> = {
  name: "IssueRoleInvite",
  error: issueRoleInviteRefusal,
  streams: (command) => ({
    reads: [
      RoleBindings.stream(command.topology),
      Topology.stream(command.topology),
      RoleInvite.stream(command.invite),
    ],
    writes: [RoleInvite.stream(command.invite)],
  }),
  async decide(models, command, context) {
    const { model: bindings } = await models.load(RoleBindings, command.topology);
    const { model: topology } = await models.load(Topology, command.topology);
    const { model: invite } = await models.load(RoleInvite, command.invite);
    return invite.issue(command, { bindings, topology }, context);
  },
  async judgeRetry(models, command) {
    // No check of `earlier` here, as for an enrolment code's retry: replay already refuses an outcome another
    // handler stored, and every outcome this handler stores begins with `RoleInviteIssued`.
    const { model: bindings } = await models.load(RoleBindings, command.topology);
    const issuer = command.issuedBy.id;
    // An invite of another topology than the retry names is judged by `issueRoleInvite` once the stored outcome is
    // read, since this handler reads only the streams the retry names.
    return bindings.mayManage(issuer) ? ok(undefined) : err({ code: "role_invite_not_owner", issuer });
  },
};

/**
 * Issues a role invite. A retry of the same command id by the same issuer
 * returns the same invite, or the same refusal, and appends nothing, while
 * the issuer may still manage the topology. A retry by one who may not manage it is
 * refused as `role_invite_not_owner`, whoever first sent it (#408), and a
 * retry by another authorised person throws: command ids are not secret, and the stored
 * outcome belongs to the person it was judged for, as an enrolment code's
 * does. A retry naming another topology is given the first invite while the
 * issuer may also manage the invite's own topology, and refused as
 * `role_invite_not_owner` when they no longer do; `issue-code` prints no
 * invite it did not ask for.
 *
 * Every call takes a new id from the call context for the invite, and a
 * retry leaves it unused: the id returned is the stored stream's.
 *
 * Throws, storing nothing, when the host holds no usable credential key: see
 * {@link CredentialKey.fetch}.
 */
export async function issueRoleInvite(
  host: RoleInviteHost,
  call: { readonly command: IssueRoleInvite; readonly context: CallContext },
): Promise<Result<IssuedRoleInvite, RoleInviteIssueError>> {
  const { context } = call;
  // Fetched first, so a host with no key never stores an invite nobody could be given.
  const key = await CredentialKey.fetch(host.secrets);
  const invite = roleInviteId(context.newId());
  if (!invite.ok) throw new Error(`The call context gave a new id that does not parse: ${invite.error.code}`);
  const handled = await handle(host.storage, {
    handler: issueRoleInviteHandler,
    command: { ...call.command, invite: invite.value },
    context,
  });
  if (!handled.ok) {
    const { issuer, ...error } = handled.error;
    if (issuer !== call.command.issuedBy.id) throw issuedForAnother(call.command, issuer);
    return err(error);
  }
  const [stored, ...rest] = handled.value;
  if (stored === undefined || rest.length > 0 || stored.stream.kind !== RoleInvite.streamKind) {
    throw new Error("IssueRoleInvite stored an outcome other than one RoleInviteIssued");
  }
  const event = parseEvent(RoleInvite, stored);
  if (event.type !== "RoleInviteIssued") {
    throw new Error(`IssueRoleInvite stored ${event.type} where RoleInviteIssued belongs`);
  }
  if (event.payload.issuedBy.id !== call.command.issuedBy.id) {
    throw issuedForAnother(call.command, event.payload.issuedBy.id);
  }
  // A command id given again for another topology is the caller's, and `issue-code` prints no invite it did not ask
  // for. The issuer may manage the topology the retry names, which `judgeRetry` checked; the invite goes back only while
  // they may also manage its original topology, and one who lost it is refused as a new command of theirs there would be (#408).
  if (event.payload.topology !== call.command.topology) {
    const stored = event.payload.topology;
    const { model: bindings } = await host.storage.transaction((tx) => load(tx, RoleBindings, stored));
    if (!bindings.mayManage(call.command.issuedBy.id)) return err({ code: "role_invite_not_owner" });
  }
  const id = roleInviteId(event.stream.id);
  if (!id.ok) throw new Error(`RoleInviteIssued is stored in a stream whose id does not parse: ${id.error.code}`);
  const { topology, team, role, uses, expiresAt } = event.payload;
  const text = await key.sign("role_invite", id.value);
  return ok({
    id: id.value,
    topology,
    team,
    role,
    uses,
    expiresAt,
    text,
    ...(event.payload.target.kind === "group" ? { group: event.payload.target.group } : {}),
  });
}

/** A retry under a command id whose stored outcome was judged for another issuer. */
function issuedForAnother(command: IssueRoleInvite, stored: string): Error {
  return new Error(
    `Command id ${command.commandId} was handled for issuer ${stored}, and sent again by ${command.issuedBy.id}`,
  );
}

/**
 * Thin: the invite decides which of its positions the redemption takes, from
 * those positions as they stand, and the policy has the position bind the
 * session. Every position the invite recorded is declared, since which one is
 * free is known only once they are loaded.
 */
const redeemRoleInviteHandler: Handler<
  RedeemRoleInvite & { readonly opening?: { readonly position: PositionId; readonly topology: TopologyName } },
  RedeemRoleInviteRefusal
> = {
  name: "RedeemRoleInvite",
  error: redeemRoleInviteRefusal,
  streams: (command) => {
    const positions = command.positions.map((position) => Position.stream(position));
    if (command.opening) positions.push(Position.stream(command.opening.position));
    return {
      reads: [
        RoleInvite.stream(command.invite),
        ...positions,
        ...(command.opening ? [Topology.stream(command.opening.topology)] : []),
      ],
      writes: [RoleInvite.stream(command.invite), ...positions],
    };
  },
  async decide(models, command, context) {
    const { model: invite } = await models.load(RoleInvite, command.invite);
    // Only the issue's immutable address was read outside this transaction.
    // Judge the live membership here. The binding policy sees the creation
    // because handle appends the whole decision before following its events.
    if (command.opening) {
      const { position } = command.opening;
      const state = invite.state;
      if (state.status !== "issued" || state.target.kind !== "group" || state.topology !== command.opening.topology)
        throw new Error("A group redemption names another invite");
      const { group } = state.target;
      const { model: topology } = await models.load(Topology, state.topology);
      const count = await models.readIndex((tx) => groupCount(tx, state.topology, group));
      const name = await models.readIndex((tx) => drawName(tx, context));
      const redeemed = invite.redeem(command, [], context, { topology, count, position, name });
      if (!redeemed.ok) return redeemed;
      if (name === undefined) throw new Error("A join took a position without a name");
      const { model: fresh } = await models.load(Position, position);
      const created = fresh.create(
        {
          commandId: command.commandId,
          position,
          topology: state.topology,
          topologyVersion: topology.version,
          key: groupPositionKey(group, name),
          team: state.team,
          role: state.role,
          origin: { kind: "join", group, name, credential: { kind: "role_invite", id: command.invite } },
        },
        context,
      );
      if (!created.ok) throw new Error(`Could not create a fresh group position: ${created.error.code}`);
      return ok([...redeemed.value, ...created.value]);
    }
    const positions: Position[] = [];
    // One after another: calls on one storage transaction are never made together.
    for (const position of command.positions) positions.push((await models.load(Position, position)).model);
    return invite.redeem(command, positions, context);
  },
  policies: [bindInvitedSession],
  // The mail the binding holds is marked in its own transaction, not only at the contact after it.
  writeIndexes: async (tx, { context, events }) => {
    await indexGroupPositions(tx, events);
    await markBoundMail(tx, { events, now: context.now });
    // Finds nothing today: an invite binds only a position no session has held.
    await markReplacedSessionMail(tx, { events, now: context.now });
  },
};

/**
 * What a redemption gives: the position it took, the generation of the
 * session bound to it, and the topology version its binding records, from
 * which report-in builds the charter.
 */
export type RedeemedRoleInvite = {
  readonly position: PositionId;
  readonly generation: number;
  readonly charterVersion: number;
};

/**
 * Redeems the invite and binds a session to the first of its positions with
 * no session bound now. The invite's positions are read first, in a
 * transaction of their own, so the command can name their streams before
 * anything is loaded; they are a fact the issue recorded and never change,
 * so reading them apart from the command decides nothing. Redemptions are
 * handled one at a time in the workspace's storage, so two never take the
 * same position.
 *
 * A retry of the same command id for the same invite returns the position
 * and generation of the first call, and redeems and binds nothing again. A
 * retry for another invite throws: the stored outcome belongs to the invite
 * first presented.
 */
export async function redeemRoleInvite(
  host: RoleInviteRedeemHost,
  call: { readonly command: Command & { readonly invite: RoleInviteId }; readonly context: CallContext },
): Promise<Result<RedeemedRoleInvite, RedeemRoleInviteError>> {
  return redeemAtGate(host, call, "closed");
}

/** The production entry above stays closed until #586. No request field controls the gate. */
export async function redeemAtGate(
  host: RoleInviteRedeemHost,
  call: { readonly command: Command & { readonly invite: RoleInviteId }; readonly context: CallContext },
  gate: "closed" | "open",
): Promise<Result<RedeemedRoleInvite, RedeemRoleInviteError>> {
  const { command, context } = call;
  const { model } = await host.storage.transaction((tx) => load(tx, RoleInvite, command.invite));
  const positions = invitedPositions(model);
  let opening: { readonly position: PositionId; readonly topology: TopologyName } | undefined;
  if (gate === "open" && model.state.status === "issued" && model.state.target.kind === "group") {
    const position = positionId(context.newId());
    if (!position.ok) throw new Error("Invalid new group position id");
    opening = { position: position.value, topology: model.state.topology };
  }
  const handled = await handle(host.storage, {
    handler: redeemRoleInviteHandler,
    command: {
      commandId: command.commandId,
      invite: command.invite,
      positions,
      ...(opening === undefined ? {} : { opening }),
    },
    context,
  });
  if (!handled.ok) {
    const { invite, ...error } = handled.error;
    if (invite !== command.invite) throw redeemedForAnother(command, invite);
    return err(error);
  }
  const redeemed = redemption(handled.value);
  if (redeemed.invite !== command.invite) throw redeemedForAnother(command, redeemed.invite);
  const { position, generation, charterVersion } = redeemed;
  return ok({ position, generation, charterVersion });
}

function invitedPositions(invite: RoleInvite): readonly PositionId[] {
  switch (invite.state.status) {
    case "absent":
      return [];
    case "issued":
      return invite.state.target.kind === "positions" ? invite.state.target.positions : [];
    default:
      return unreachable(invite.state);
  }
}

/** A retry under a command id whose stored outcome belongs to another invite: a bug in the caller. */
function redeemedForAnother(command: Command & { readonly invite: RoleInviteId }, stored: string): Error {
  return new Error(
    `Command id ${command.commandId} was handled for invite ${stored}, and sent again for ${command.invite}`,
  );
}

/** A redemption, the creation for a group join, then the binding its policy made. */
function redemption(stored: readonly StoredEvent[]): {
  readonly invite: string;
  readonly position: PositionId;
  readonly generation: number;
  readonly charterVersion: number;
} {
  // A rollback to the closed gate must replay a group join already committed.
  const [redeemedEvent, boundEvent, ...rest] = stored.length === 3 ? [stored[0], stored[2]] : stored;
  if (redeemedEvent === undefined || boundEvent === undefined || rest.length > 0) {
    throw new Error(`RedeemRoleInvite stored ${stored.length} events where a redemption and a binding belong`);
  }
  const redeemed = parseEvent(RoleInvite, redeemedEvent);
  if (redeemed.type !== "RoleInviteRedeemed") {
    throw new Error(`RedeemRoleInvite stored ${redeemed.type} where RoleInviteRedeemed belongs`);
  }
  const bound = parseEvent(Position, boundEvent);
  if (bound.type !== "SessionBound" || bound.stream.id !== redeemed.payload.position) {
    throw new Error("RedeemRoleInvite stored a binding of another position than the one its redemption took");
  }
  if (stored.length === 3) {
    const middle = stored[1];
    if (middle === undefined) throw new Error("Missing group creation");
    const created = parseEvent(Position, middle);
    if (
      created.type !== "PositionCreated" ||
      created.stream.id !== bound.stream.id ||
      created.payload.origin.kind !== "join" ||
      created.payload.origin.credential.kind !== "role_invite" ||
      created.payload.origin.credential.id !== redeemed.stream.id ||
      bound.payload.generation !== 1 ||
      bound.payload.boundBy.kind !== "role_invite" ||
      bound.payload.boundBy.id !== redeemed.stream.id ||
      bound.payload.charterVersion !== created.payload.topologyVersion
    )
      throw new Error("RedeemRoleInvite stored a creation that disagrees with its redemption or binding");
  }
  // Every binding since charters were given records its version, and invites came after them.
  const { generation, charterVersion } = bound.payload;
  if (charterVersion === undefined)
    throw new Error("RedeemRoleInvite stored a binding that records no charter version");
  return { invite: redeemed.stream.id, position: redeemed.payload.position, generation, charterVersion };
}
