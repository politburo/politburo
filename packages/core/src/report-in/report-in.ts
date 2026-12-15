import { CredentialKey } from "../credential/credential.ts";
import {
  EnrolmentCode,
  type RedeemEnrolmentCode,
  type RedeemError,
  redeemError,
} from "../enrolment-code/enrolment-code.ts";
import { enrolmentCodeId } from "../enrolment-code-id/enrolment-code-id.ts";
import type { CallContext } from "../handler/call-context.ts";
import { type Command, type Handler, handle } from "../handler/handler.ts";
import type { Host } from "../host/host.ts";
import { parseEvent } from "../model/model.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import type { Secret } from "../secret/secret.ts";

// A session presents an enrolment code and comes to hold its position. The
// text is checked against the host's credential key first, then the command
// redeems the code through `handle`.

/** What report-in needs of the host: its storage, and the secrets that hold the credential key. */
export type ReportInHost = Pick<Host, "storage" | "secrets">;

/** Report in with an enrolment code's text, as the session was given it. */
export type ReportIn = Command & { readonly code: Secret<string> };

export type ReportInError = RedeemError;

/** What a session that reported in learns. */
export type ReportedIn = {
  /** The position the session now holds. */
  readonly position: PositionId;
};

/** Thin: the code decides its redemption. */
const reportInHandler: Handler<RedeemEnrolmentCode, RedeemError> = {
  name: "ReportIn",
  error: redeemError,
  streams: (command) => ({
    reads: [EnrolmentCode.stream(command.code)],
    writes: [EnrolmentCode.stream(command.code)],
  }),
  async decide(models, command, context) {
    const { model: code } = await models.load(EnrolmentCode, command.code);
    return code.redeem(command, context);
  },
};

/**
 * Redeems the presented enrolment code. A text that is not one this workspace
 * issued is `enrolment_code_invalid` before anything is handled, so nothing is
 * stored for it; a code used or expired is refused by the code itself.
 *
 * A retry of the same command id with the same code returns the same answer
 * and appends nothing. A retry with another code throws: the stored outcome
 * belongs to the code first presented, and is never given to a caller who
 * presents a different one.
 *
 * Throws, storing nothing, when the host holds no usable credential key: see
 * {@link CredentialKey.fetch}.
 */
export async function reportIn(
  host: ReportInHost,
  call: { readonly command: ReportIn; readonly context: CallContext },
): Promise<Result<ReportedIn, ReportInError>> {
  const { command, context } = call;
  const key = await CredentialKey.fetch(host.secrets);
  const code = await key.verify({ kind: "enrolment_code", text: command.code, subject: enrolmentCodeId });
  if (!code.ok) return err({ code: "enrolment_code_invalid" });
  const handled = await handle(host.storage, {
    handler: reportInHandler,
    command: { commandId: command.commandId, code: code.value },
    context,
  });
  if (!handled.ok) return handled;
  const [stored, ...rest] = handled.value;
  if (stored === undefined || rest.length > 0 || stored.stream.kind !== EnrolmentCode.streamKind) {
    throw new Error("ReportIn stored an outcome other than one EnrolmentCodeRedeemed");
  }
  const redeemed = parseEvent(EnrolmentCode, stored);
  if (redeemed.type !== "EnrolmentCodeRedeemed") {
    throw new Error(`ReportIn stored ${redeemed.type} where EnrolmentCodeRedeemed belongs`);
  }
  if (redeemed.stream.id !== code.value) {
    throw new Error(
      `Command id ${command.commandId} redeemed enrolment code ${redeemed.stream.id}, and was sent again with code ${code.value}`,
    );
  }
  return ok({ position: redeemed.payload.position });
}
