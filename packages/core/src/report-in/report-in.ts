import { markBoundMail } from "../ask-lapse/ask-lapse.ts";
import { buildCharter, type Charter } from "../charter/charter.ts";
import { CredentialKey } from "../credential/credential.ts";
import { markReplacedSessionMail } from "../delivery-return/delivery-return.ts";
import {
  EnrolmentCode,
  type RedeemEnrolmentCode,
  type RedeemError,
  type RedeemRefusal,
  redeemRefusal,
} from "../enrolment-code/enrolment-code.ts";
import { bindSession } from "../enrolment-code/enrolment-code-policies.ts";
import { type EnrolmentCodeId, enrolmentCodeId } from "../enrolment-code-id/enrolment-code-id.ts";
import type { StoredEvent } from "../event/event.ts";
import type { RoleInTeam } from "../grant-set/grant-set.ts";
import type { CallContext } from "../handler/call-context.ts";
import { type Command, type Handler, handle } from "../handler/handler.ts";
import type { Host, PageHost } from "../host/host.ts";
import { handOverWaiting, type ReturnsRead, type WaitingMail } from "../mailbox/mailbox.ts";
import { type MailboxToken, signMailboxToken } from "../mailbox-token/mailbox-token.ts";
import { load, parseEvent } from "../model/model.ts";
import { Position } from "../position/position.ts";
import type { SessionPositionRetired, SessionReplaced } from "../position/session-token.ts";
import { signSessionToken } from "../position/session-token.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import type { RedeemRoleInviteError } from "../role-invite/role-invite.ts";
import { redeemRoleInvite } from "../role-invite/role-invite-handlers.ts";
import { type RoleInviteId, roleInviteId } from "../role-invite-id/role-invite-id.ts";
import type { Secret } from "../secret/secret.ts";
import { type JoinStandingInviteError, readStandingInviteText } from "../standing-invite/standing-invite.ts";
import type { StandingJoinHarness } from "../standing-invite/standing-invite-events.ts";
import { joinStandingInvite } from "../standing-invite/standing-invite-handlers.ts";
import type { StandingInviteId } from "../standing-invite-id/standing-invite-id.ts";
import { Topology } from "../topology/topology.ts";
import type { PositionKey, RoleName, TeamPath } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// A session presents an enrolment code and comes to hold its position. The
// text is checked against the host's credential key first. The command then
// redeems the code through `handle`, and the code's policy binds the session
// to the position in the same transaction. The session token and the charter
// are computed from the stored binding afterwards, so neither is stored, and
// a retry computes the same ones again. The mailbox token is computed the
// same way, from the call's time. Last, the position's open mail is
// handed over by the route `report_in`, each delivery by a command of its
// own, after the report-in's command has committed.
//
// A session may present a role invite's text instead, which several sessions
// share. Its redemption takes the first of the invite's positions with no
// session bound, and the rest is as for a code.

/** What report-in needs of the host: its storage, and the secrets that hold the credential key. */
export type ReportInHost = PageHost & Pick<Host, "secrets">;

/** Report in with an enrolment code's text, as the session was given it. */
export type ReportIn = Command & { readonly code: Secret<string> };

/** Report in with a role invite's text, as the session was given it. */
export type ReportInWithRoleInvite = Command & { readonly invite: Secret<string> };

/**
 * Report in with a standing invite's text, as the environment holds it, with
 * the harness's own id for the conversation where the CLI found one, and the
 * session the CLI keeps from an earlier join where it keeps one (#490).
 */
export type ReportInWithStandingInvite = Command & {
  readonly invite: Secret<string>;
  readonly harness?: StandingJoinHarness;
  readonly kept?: { readonly position: PositionId; readonly generation: number };
};

/**
 * A report-in's own refusals, and the stop for one run again once its
 * position's drain ended: the stored outcome is the binding it made, but no
 * session works as a retired position, so it is told what its tokens would
 * tell it (#258), `session_position_retired` for the position's last session
 * and `session_replaced` for one a later binding replaced before the drain
 * ended.
 */
export type ReportInError =
  | RedeemError
  | RedeemRoleInviteError
  | JoinStandingInviteError
  | SessionReplaced
  | SessionPositionRetired;

/** The credential a report-in's text is, told by which kind it checks as under the host's key. */
export type PresentedCredential =
  | { readonly kind: "enrolment_code"; readonly id: EnrolmentCodeId }
  | { readonly kind: "role_invite"; readonly id: RoleInviteId }
  | { readonly kind: "standing_invite"; readonly id: StandingInviteId };

/**
 * Which credential `text` is: an enrolment code, a role invite or a standing
 * invite, with its id, or nothing when it checks as none. The kinds are
 * signed apart, so a text checks as one at most. Stores nothing.
 *
 * Throws when the host holds no usable credential key: see
 * {@link CredentialKey.fetch}.
 */
export async function presentedCredential(
  host: Pick<Host, "secrets">,
  text: Secret<string>,
): Promise<PresentedCredential | undefined> {
  const credentialKey = await CredentialKey.fetch(host.secrets);
  const code = await credentialKey.verify({ kind: "enrolment_code", text, subject: enrolmentCodeId });
  if (code.ok) return { kind: "enrolment_code", id: code.value };
  const invite = await credentialKey.verify({ kind: "role_invite", text, subject: roleInviteId });
  if (invite.ok) return { kind: "role_invite", id: invite.value };
  const standing = await readStandingInviteText(credentialKey, text);
  if (standing.ok) return { kind: "standing_invite", id: standing.value };
  return undefined;
}

/** What a session that reported in learns: the position it now holds, its charter, and the token to act for it with. */
export type ReportedIn = {
  readonly position: PositionId;
  readonly key: PositionKey;
  readonly team: TeamPath;
  readonly role: RoleName;
  /** The generation of this session's binding, which its token carries. */
  readonly generation: number;
  /**
   * One charter per membership of the position, each built from the version
   * of the topology last handed over to its binding: the one the binding
   * records, or a later `CharterHandedOver`'s on a retry. A position has one membership, so
   * this holds one charter; it holds none only for a retry of a report-in
   * whose binding was recorded before charters were given, which records no
   * charter version.
   */
  readonly charters: readonly Charter[];
  /**
   * The session token: give it to the session that reported in, and nowhere
   * else. It works until the position's next binding.
   */
  readonly token: Secret<string>;
  /**
   * The token the session's listener receives with, valid for an hour from
   * the call. It works for receive alone, and until the position's next
   * binding.
   */
  readonly mailboxToken: MailboxToken;
  /** The position's open mail, handed over to this session: see {@link handOverWaiting}. */
  readonly mail: WaitingMail;
};

/**
 * Thin: the code decides its redemption from its position as it stands, and
 * the policy has the position bind the session. The position is read for
 * reference, so a code whose position was retired is refused by the code.
 */
const reportInHandler: Handler<RedeemEnrolmentCode, RedeemRefusal> = {
  name: "ReportIn",
  error: redeemRefusal,
  streams: (command) => ({
    reads: [
      EnrolmentCode.stream(command.code),
      ...(command.position === undefined ? [] : [Position.stream(command.position)]),
    ],
    writes: [EnrolmentCode.stream(command.code)],
  }),
  async decide(models, command, context) {
    const { model: code } = await models.load(EnrolmentCode, command.code);
    const position = command.position === undefined ? undefined : (await models.load(Position, command.position)).model;
    return code.redeem(command, { position }, context);
  },
  policies: [bindSession],
  // The mail the binding holds is marked in its own transaction, not only at the contact after it.
  writeIndexes: async (tx, { context, events }) => {
    await markBoundMail(tx, { events, now: context.now });
    await markReplacedSessionMail(tx, { events, now: context.now });
  },
};

/**
 * Redeems the presented enrolment code and binds the session to the code's
 * position, replacing any session bound before; returns the position, its
 * charter, built from the applied topology at the version the binding
 * records, and a session token for the new binding. A text whose authentication code fails
 * under the host's key is `enrolment_code_invalid` before anything is
 * handled, so nothing is stored for it. A text that passes but names a code
 * never issued, which only a holder of the key could make, gets the same
 * error from the code itself, stored as the command's outcome like any
 * refusal; so do a code used, a code whose position an apply retired and a
 * code expired.
 *
 * The code's position is read first, in a transaction of its own, so the
 * command can name its stream before anything is loaded: it is a fact the
 * issue recorded and never changes, so reading it apart from the command
 * decides nothing, as a role invite's positions are read.
 *
 * Then the position's open mail is handed over to the session by the
 * route `report_in`, first page only, and returned with whether more waits;
 * with `returns` given, the mailbox's returns are listed beside it, as
 * {@link handOverWaiting} says.
 *
 * A retry of the same command id with the same code returns the same binding
 * and session token, and redeems and binds nothing again, unless the
 * position has since retired at its drain's end: then it is told to stop,
 * as its tokens would tell it. Its charter is the
 * one last handed over to that binding: the first one, unless the session
 * fetched another since, at a later version. If the
 * position was bound again in between, that token no longer works. The
 * mailbox token is computed from the retry's time, and the mail is what is
 * open at the retry, handed over with new ids only where the first call did not
 * give it (#417): a handover is
 * not a replayed command, and what is open may have moved. A retry with another code throws: the
 * stored outcome, a refusal or a binding, belongs to the code first presented,
 * and is never given to a caller who presents a different one.
 *
 * Throws, storing nothing, when the host holds no usable credential key: see
 * {@link CredentialKey.fetch}.
 */
export async function reportIn(
  host: ReportInHost,
  call: { readonly command: ReportIn; readonly context: CallContext; readonly returns: ReturnsRead },
): Promise<Result<ReportedIn, ReportInError>> {
  const { command, context } = call;
  // Fetched first, so a host with no key never binds a session nobody could be given a token for.
  const credentialKey = await CredentialKey.fetch(host.secrets);
  const code = await credentialKey.verify({ kind: "enrolment_code", text: command.code, subject: enrolmentCodeId });
  if (!code.ok) return err({ code: "enrolment_code_invalid" });
  const { model: issued } = await host.storage.transaction((tx) => load(tx, EnrolmentCode, code.value));
  const issuedPosition = issuedFor(issued);
  const handled = await handle(host.storage, {
    handler: reportInHandler,
    command: {
      commandId: command.commandId,
      code: code.value,
      ...(issuedPosition === undefined ? {} : { position: issuedPosition }),
    },
    context,
  });
  if (!handled.ok) {
    const { enrolmentCode, ...error } = handled.error;
    if (enrolmentCode !== code.value) throw presentedAnother(command, { stored: enrolmentCode, presented: code.value });
    return err(error);
  }
  const { position, generation, charterVersion, ...redeemed } = outcome(handled.value);
  if (redeemed.code !== code.value) throw presentedAnother(command, { stored: redeemed.code, presented: code.value });
  return sessionFor(host, {
    credentialKey,
    binding: { position, generation, charterVersion },
    context,
    returns: call.returns,
  });
}

/** The position a code was issued for, absent for a code never issued. */
function issuedFor(code: EnrolmentCode): PositionId | undefined {
  switch (code.state.status) {
    case "absent":
      return undefined;
    case "issued":
    case "redeemed":
      return code.state.position;
    default:
      return unreachable(code.state);
  }
}

/**
 * Redeems the presented role invite, which binds a session to the first of
 * the invite's positions with no session bound now, and returns what
 * {@link reportIn} returns. A text whose authentication code fails under the
 * host's key as a role invite is `role_invite_invalid` before anything is
 * handled; the invite's own refusals are stored as the command's outcome.
 *
 * Several sessions present one invite, so the command id is what tells
 * their report-ins apart: a retry of the same command id returns the same
 * position and session token, and redeems nothing again, unless the position
 * has since retired at its drain's end, as {@link reportIn} says, while another
 * command id is another redemption. A caller that knows both the invite and
 * another session's command id would be given that session's answer, so a
 * client keeps its command id as it keeps its token, and makes it at random.
 *
 * Throws, storing nothing, when the host holds no usable credential key: see
 * {@link CredentialKey.fetch}.
 */
export async function reportInWithRoleInvite(
  host: ReportInHost,
  call: { readonly command: ReportInWithRoleInvite; readonly context: CallContext; readonly returns: ReturnsRead },
): Promise<Result<ReportedIn, ReportInError>> {
  const { command, context } = call;
  const credentialKey = await CredentialKey.fetch(host.secrets);
  const invite = await credentialKey.verify({ kind: "role_invite", text: command.invite, subject: roleInviteId });
  if (!invite.ok) return err({ code: "role_invite_invalid" });
  const redeemed = await redeemRoleInvite(host, {
    command: { commandId: command.commandId, invite: invite.value },
    context,
  });
  if (!redeemed.ok) return redeemed;
  return sessionFor(host, { credentialKey, binding: redeemed.value, context, returns: call.returns });
}

/**
 * Joins by the presented standing invite, which binds a session to the seat
 * its rules give, and returns what {@link reportIn} returns. A text that does
 * not read as a standing invite under the host's key is
 * `standing_invite_invalid` before anything is handled; the invite's own
 * refusals are stored as the command's outcome, but for a refusal of a
 * retry whose seat has since gone, which is judged anew each time, as
 * {@link joinStandingInvite} says.
 *
 * Many sessions present one invite, so the command id tells their joins
 * apart, as for a role invite: a client keeps its command id as it keeps its
 * token, and makes it at random.
 *
 * Throws, storing nothing, when the host holds no usable credential key, or
 * when the host's identity cannot tell whether the invite's issuer still
 * signs in.
 */
export async function reportInWithStandingInvite(
  host: ReportInHost & Pick<Host, "identity" | "wake" | "notify">,
  call: {
    readonly command: ReportInWithStandingInvite;
    readonly context: CallContext;
    readonly returns: ReturnsRead;
  },
): Promise<Result<ReportedIn, ReportInError>> {
  const { command, context } = call;
  const credentialKey = await CredentialKey.fetch(host.secrets);
  const invite = await readStandingInviteText(credentialKey, command.invite);
  if (!invite.ok) return err({ code: "standing_invite_invalid" });
  const joined = await joinStandingInvite(host, {
    command: {
      commandId: command.commandId,
      invite: invite.value,
      ...(command.harness === undefined ? {} : { harness: command.harness }),
      ...(command.kept === undefined ? {} : { kept: command.kept }),
    },
    context,
  });
  if (!joined.ok) return joined;
  return sessionFor(host, { credentialKey, binding: joined.value, context, returns: call.returns });
}

/**
 * What a session just bound learns: its position as it stands, its charter
 * at the version last handed over to the binding while it is the position's
 * (the binding's own version until a `CharterHandedOver`), its tokens, computed from the binding
 * and the call's time, and the position's open mail, handed over.
 */
async function sessionFor(
  host: ReportInHost,
  {
    credentialKey,
    binding,
    context,
    returns,
  }: {
    readonly credentialKey: CredentialKey;
    readonly binding: {
      readonly position: PositionId;
      readonly generation: number;
      readonly charterVersion: number | undefined;
    };
    readonly context: CallContext;
    readonly returns: ReturnsRead;
  },
): Promise<Result<ReportedIn, SessionReplaced | SessionPositionRetired>> {
  const { position, generation, charterVersion } = binding;
  const read = await host.storage.transaction(async (tx) => {
    const { model } = await load(tx, Position, position);
    // This binding, or a later one: either way the position was created and is bound, or bound and draining, which
    // keeps all a bound one holds, as a report-in retried after a drain finds it (issue #257), or retired once its
    // drain ended, when no session works as it and the retry is told so as its tokens would tell it (#258): the last
    // session that it is retired, and one a later binding replaced before the drain ended that it was replaced.
    if (model.state.status === "retired") {
      return model.standing(generation) === "replaced" ? ("replaced" as const) : ("retired" as const);
    }
    if (model.state.status !== "bound" && model.state.status !== "draining") {
      throw new Error(`Position ${position} is ${model.state.status} after a session was bound to it`);
    }
    // While this binding is the position's, a retry gives the charter last
    // handed over to it, so the session holds the charter the position names
    // (22 Dec 2026, #204); a replaced binding's token no longer works, and it
    // keeps the version it recorded.
    const current = model.state.session.generation === generation;
    const { model: bindings } = await load(tx, RoleBindings, model.state.topology);
    return {
      state: model.state,
      topology: (await load(tx, Topology, model.state.topology)).model,
      version: current ? model.lastCharterVersion() : charterVersion,
      namesAdmins: bindings.namesAdminsAt(model.charterSequence(generation)),
    };
  });
  if (read === "retired") return err({ code: "session_position_retired" });
  if (read === "replaced") return err({ code: "session_replaced" });
  const { state, topology, version } = read;
  const membership = { team: state.team, role: state.role };
  const charters = version === undefined ? [] : [charterAt(topology, membership, version, read.namesAdmins)];
  const token = await signSessionToken(credentialKey, { position, generation });
  const mailboxToken = await signMailboxToken(credentialKey, { session: { position, generation }, now: context.now });
  const mail = await handOverWaiting(host, {
    request: { topology: state.topology, caller: { kind: "position", position, generation } },
    context,
    returns,
  });
  return ok({
    position,
    key: state.key,
    team: state.team,
    role: state.role,
    generation,
    charters,
    token,
    mailboxToken,
    mail,
  });
}

/**
 * The charter at a version handed over to the binding, built from that
 * version of the topology, which keeps every version it applied: a report-in
 * retried after another version applied gets back the charter last handed
 * over, not the latest. A
 * version the topology never applied is a bug: it throws.
 */
function charterAt(topology: Topology, membership: RoleInTeam, version: number, namesAdmins: boolean): Charter {
  if (topology.state.status !== "applied") {
    throw new Error(`A session was bound to a position of a topology never applied, at charter version ${version}`);
  }
  const applied = topology.at(version);
  if (applied === undefined) {
    throw new Error(
      `Topology ${topology.state.document.topology} never applied version ${version}, which was handed over to the binding as its charter version`,
    );
  }
  return buildCharter({ ...applied, namesAdmins }, membership);
}

/** A retry under a command id whose stored outcome belongs to another code: a bug in the caller. */
function presentedAnother(command: ReportIn, codes: { readonly stored: string; readonly presented: string }): Error {
  return new Error(
    `Command id ${command.commandId} was handled for enrolment code ${codes.stored}, and sent again with code ${codes.presented}`,
  );
}

/**
 * What a report-in's stored outcome records: the code it redeemed, then the
 * position its policy bound and the generation. Anything else is a bug.
 */
function outcome(stored: readonly StoredEvent[]): {
  readonly code: string;
  readonly position: PositionId;
  readonly generation: number;
  readonly charterVersion: number | undefined;
} {
  const [first, second, ...rest] = stored;
  if (
    first?.stream.kind !== EnrolmentCode.streamKind ||
    second?.stream.kind !== Position.streamKind ||
    rest.length > 0
  ) {
    throw new Error("ReportIn stored an outcome other than one EnrolmentCodeRedeemed and one SessionBound");
  }
  const redeemed = parseEvent(EnrolmentCode, first);
  const bound = parseEvent(Position, second);
  if (redeemed.type !== "EnrolmentCodeRedeemed" || bound.type !== "SessionBound") {
    throw new Error(`ReportIn stored ${redeemed.type} and ${bound.type}, not EnrolmentCodeRedeemed and SessionBound`);
  }
  if (bound.stream.id !== redeemed.payload.position) {
    throw new Error(`ReportIn bound position ${bound.stream.id} for a code issued for ${redeemed.payload.position}`);
  }
  return {
    code: redeemed.stream.id,
    position: redeemed.payload.position,
    generation: bound.payload.generation,
    charterVersion: bound.payload.charterVersion,
  };
}
