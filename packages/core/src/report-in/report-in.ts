import { CredentialKey } from "../credential/credential.ts";
import {
  EnrolmentCode,
  type RedeemEnrolmentCode,
  type RedeemError,
  type RedeemRefusal,
  redeemRefusal,
} from "../enrolment-code/enrolment-code.ts";
import { bindSession } from "../enrolment-code/enrolment-code-policies.ts";
import { enrolmentCodeId } from "../enrolment-code-id/enrolment-code-id.ts";
import type { StoredEvent } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import { type Command, type Handler, handle } from "../handler/handler.ts";
import type { Host } from "../host/host.ts";
import { load, parseEvent } from "../model/model.ts";
import { Position } from "../position/position.ts";
import { signSessionToken } from "../position/session-token.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import type { Secret } from "../secret/secret.ts";
import type { PositionKey, RoleName, TeamPath } from "../topology-document/topology-names.ts";

// A session presents an enrolment code and comes to hold its position. The
// text is checked against the host's credential key first. The command then
// redeems the code through `handle`, and the code's policy binds the session
// to the position in the same transaction. The session token is computed
// from the stored binding afterwards, so it is never stored, and a retry
// computes the same token again.

/** What report-in needs of the host: its storage, and the secrets that hold the credential key. */
export type ReportInHost = Pick<Host, "storage" | "secrets">;

/** Report in with an enrolment code's text, as the session was given it. */
export type ReportIn = Command & { readonly code: Secret<string> };

export type ReportInError = RedeemError;

/** What a session that reported in learns: the position it now holds, and the token to act for it with. */
export type ReportedIn = {
  readonly position: PositionId;
  readonly key: PositionKey;
  readonly team: TeamPath;
  readonly role: RoleName;
  /** The generation of this session's binding, which its token carries. */
  readonly generation: number;
  /**
   * The session token: give it to the session that reported in, and nowhere
   * else. It works until the position's next binding.
   */
  readonly token: Secret<string>;
};

/** Thin: the code decides its redemption, and the policy has the position bind the session. */
const reportInHandler: Handler<RedeemEnrolmentCode, RedeemRefusal> = {
  name: "ReportIn",
  error: redeemRefusal,
  streams: (command) => ({
    reads: [EnrolmentCode.stream(command.code)],
    writes: [EnrolmentCode.stream(command.code)],
  }),
  async decide(models, command, context) {
    const { model: code } = await models.load(EnrolmentCode, command.code);
    return code.redeem(command, context);
  },
  policies: [bindSession],
};

/**
 * Redeems the presented enrolment code and binds the session to the code's
 * position, replacing any session bound before; returns the position and a
 * session token for the new binding. A text whose authentication code fails
 * under the host's key is `enrolment_code_invalid` before anything is
 * handled, so nothing is stored for it. A text that passes but names a code
 * never issued, which only a holder of the key could make, gets the same
 * error from the code itself, stored as the command's outcome like any
 * refusal; so do a code used and a code expired.
 *
 * A retry of the same command id with the same code returns the same answer,
 * token included, and appends nothing. If the position was bound again in
 * between, that token no longer works. A retry with another code throws: the
 * stored outcome, a refusal or a binding, belongs to the code first presented,
 * and is never given to a caller who presents a different one.
 *
 * Throws, storing nothing, when the host holds no usable credential key: see
 * {@link CredentialKey.fetch}.
 */
export async function reportIn(
  host: ReportInHost,
  call: { readonly command: ReportIn; readonly context: CallContext },
): Promise<Result<ReportedIn, ReportInError>> {
  const { command, context } = call;
  // Fetched first, so a host with no key never binds a session nobody could be given a token for.
  const credentialKey = await CredentialKey.fetch(host.secrets);
  const code = await credentialKey.verify({ kind: "enrolment_code", text: command.code, subject: enrolmentCodeId });
  if (!code.ok) return err({ code: "enrolment_code_invalid" });
  const handled = await handle(host.storage, {
    handler: reportInHandler,
    command: { commandId: command.commandId, code: code.value },
    context,
  });
  if (!handled.ok) {
    const { enrolmentCode, ...error } = handled.error;
    if (enrolmentCode !== code.value) throw presentedAnother(command, { stored: enrolmentCode, presented: code.value });
    return err(error);
  }
  const { position, generation, ...redeemed } = outcome(handled.value);
  if (redeemed.code !== code.value) throw presentedAnother(command, { stored: redeemed.code, presented: code.value });
  const { model } = await host.storage.transaction((tx) => load(tx, Position, position));
  // This binding, or a later one: either way the position was created and is bound.
  if (model.state.status !== "bound") {
    throw new Error(`Position ${position} is ${model.state.status} after a session was bound to it`);
  }
  const token = await signSessionToken(credentialKey, { position, generation });
  return ok({ position, key: model.state.key, team: model.state.team, role: model.state.role, generation, token });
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
  return { code: redeemed.stream.id, position: redeemed.payload.position, generation: bound.payload.generation };
}
