import type { StoredEvent } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import { type Command, type Handler, handle } from "../handler/handler.ts";
import type { Host } from "../host/host.ts";
import { load, parseEvent } from "../model/model.ts";
import { Position } from "../position/position.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import { type RoleInviteId, roleInviteId } from "../role-invite-id/role-invite-id.ts";
import type { Instant } from "../time/time.ts";
import { Topology } from "../topology/topology.ts";
import type { RoleName, TeamPath, TopologyName } from "../topology-document/topology-names.ts";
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

// Issuing and redeeming are commands through `handle`. Neither needs a host
// part beyond storage until the invite has a text, which is step 4's.

/** What issuing and redeeming an invite need of the host. */
export type RoleInviteHost = Pick<Host, "storage">;

/** An invite as issued: its id, which names its stream, and what it invites to. */
export type IssuedRoleInvite = {
  readonly id: RoleInviteId;
  readonly topology: TopologyName;
  readonly team: TeamPath;
  readonly role: RoleName;
  readonly uses: number;
  readonly expiresAt: Instant;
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
};

/**
 * Issues a role invite. A retry of the same command id by the same issuer
 * returns the same invite, or the same refusal, and appends nothing. A retry
 * by another issuer throws: command ids are not secret, and the stored
 * outcome belongs to the person it was judged for, as an enrolment code's
 * does.
 *
 * Every call takes a new id from the call context for the invite, and a
 * retry leaves it unused: the id returned is the stored stream's.
 */
export async function issueRoleInvite(
  host: RoleInviteHost,
  call: { readonly command: IssueRoleInvite; readonly context: CallContext },
): Promise<Result<IssuedRoleInvite, RoleInviteIssueError>> {
  const { context } = call;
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
  const id = roleInviteId(event.stream.id);
  if (!id.ok) throw new Error(`RoleInviteIssued is stored in a stream whose id does not parse: ${id.error.code}`);
  const { topology, team, role, uses, expiresAt } = event.payload;
  return ok({ id: id.value, topology, team, role, uses, expiresAt });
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
const redeemRoleInviteHandler: Handler<RedeemRoleInvite, RedeemRoleInviteRefusal> = {
  name: "RedeemRoleInvite",
  error: redeemRoleInviteRefusal,
  streams: (command) => {
    const positions = command.positions.map((position) => Position.stream(position));
    return {
      reads: [RoleInvite.stream(command.invite), ...positions],
      writes: [RoleInvite.stream(command.invite), ...positions],
    };
  },
  async decide(models, command, context) {
    const { model: invite } = await models.load(RoleInvite, command.invite);
    const positions: Position[] = [];
    // One after another: calls on one storage transaction are never made together.
    for (const position of command.positions) positions.push((await models.load(Position, position)).model);
    return invite.redeem(command, positions, context);
  },
  policies: [bindInvitedSession],
};

/** What a redemption gives: the position it took and the generation of the session bound to it. */
export type RedeemedRoleInvite = { readonly position: PositionId; readonly generation: number };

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
  host: RoleInviteHost,
  call: { readonly command: Command & { readonly invite: RoleInviteId }; readonly context: CallContext },
): Promise<Result<RedeemedRoleInvite, RedeemRoleInviteError>> {
  const { command, context } = call;
  const { model } = await host.storage.transaction((tx) => load(tx, RoleInvite, command.invite));
  const positions = invitedPositions(model);
  const handled = await handle(host.storage, {
    handler: redeemRoleInviteHandler,
    command: { commandId: command.commandId, invite: command.invite, positions },
    context,
  });
  if (!handled.ok) {
    const { invite, ...error } = handled.error;
    if (invite !== command.invite) throw redeemedForAnother(command, invite);
    return err(error);
  }
  const redeemed = redemption(handled.value);
  if (redeemed.invite !== command.invite) throw redeemedForAnother(command, redeemed.invite);
  return ok({ position: redeemed.position, generation: redeemed.generation });
}

function invitedPositions(invite: RoleInvite): readonly PositionId[] {
  switch (invite.state.status) {
    case "absent":
      return [];
    case "issued":
      return invite.state.positions;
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

/** What a redemption's stored outcome records: the invite's redemption, then the binding its policy made. Anything else is a bug. */
function redemption(stored: readonly StoredEvent[]): {
  readonly invite: string;
  readonly position: PositionId;
  readonly generation: number;
} {
  const [redeemedEvent, boundEvent, ...rest] = stored;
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
  return { invite: redeemed.stream.id, position: redeemed.payload.position, generation: bound.payload.generation };
}
