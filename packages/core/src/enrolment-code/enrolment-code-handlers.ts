import { CredentialKey } from "../credential/credential.ts";
import { type EnrolmentCodeId, enrolmentCodeId } from "../enrolment-code-id/enrolment-code-id.ts";
import type { CallContext } from "../handler/call-context.ts";
import { type Handler, handle } from "../handler/handler.ts";
import type { Host } from "../host/host.ts";
import { load, parseEvent } from "../model/model.ts";
import { Position } from "../position/position.ts";
import { err, ok, type Result } from "../result/result.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import type { Secret } from "../secret/secret.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import {
  EnrolmentCode,
  type EnrolmentCodeError,
  type EnrolmentCodeInvalid,
  type IssuedEnrolmentCode,
  type IssueEnrolmentCode,
  type IssueEnrolmentCodeAs,
  type IssueRefusal,
  issueRefusal,
} from "./enrolment-code.ts";

// Issuing is a command through `handle`, then the code's text, computed from
// what the command stored. The text is never part of the stored outcome, so
// a retry computes it again from the same stored event.

/** What issuing and checking a code need of the host: its storage, and the secrets that hold the credential key. */
export type EnrolmentHost = Pick<Host, "storage" | "secrets">;

/**
 * Thin: the position and the role bindings of the topology the command names
 * are read for reference, and the code decides. The bindings stream is keyed
 * by the topology's name, which the command carries, since the streams are
 * declared before the position is loaded.
 */
const issueEnrolmentCodeHandler: Handler<IssueEnrolmentCodeAs, IssueRefusal> = {
  name: "IssueEnrolmentCode",
  error: issueRefusal,
  streams: (command) => ({
    reads: [
      Position.stream(command.position),
      RoleBindings.stream(command.topology),
      EnrolmentCode.stream(command.code),
    ],
    writes: [EnrolmentCode.stream(command.code)],
  }),
  async decide(models, command, context) {
    const { model: position } = await models.load(Position, command.position);
    const { model: bindings } = await models.load(RoleBindings, command.topology);
    const { model: code } = await models.load(EnrolmentCode, command.code);
    return code.issue(command, { position, bindings }, context);
  },
};

/**
 * Issues an enrolment code and returns it with its text. A retry of the same
 * command id by the same issuer returns the same code and text, or the same
 * refusal, whatever else the retry carries, and appends nothing. A retry by
 * another issuer throws: command ids are not secret, and the stored outcome,
 * a code's text or a refusal, belongs to the person it was judged for, so a
 * person who is not an owner never gets an owner's code by reusing their
 * command id.
 *
 * Every call takes a new id from the call context for the code, and a retry
 * leaves it unused: which id the code has is known only once `handle` has
 * read the stored outcome.
 *
 * Throws, storing nothing, when the host holds no usable credential key: see
 * {@link CredentialKey.fetch}.
 */
export async function issueEnrolmentCode(
  host: EnrolmentHost,
  call: { readonly command: IssueEnrolmentCode; readonly context: CallContext },
): Promise<Result<IssuedEnrolmentCode, EnrolmentCodeError>> {
  const { context } = call;
  // Fetched first, so a host with no key never stores a code nobody could be given.
  const key = await CredentialKey.fetch(host.secrets);
  const code = enrolmentCodeId(context.newId());
  if (!code.ok) throw new Error(`The call context gave a new id that does not parse: ${code.error.code}`);
  const handled = await handle(host.storage, {
    handler: issueEnrolmentCodeHandler,
    command: { ...call.command, code: code.value },
    context,
  });
  if (!handled.ok) {
    const { issuer, ...error } = handled.error;
    if (issuer !== call.command.issuedBy.id) throw issuedForAnother(call.command, issuer);
    return err(error);
  }
  const [stored, ...rest] = handled.value;
  if (stored === undefined || rest.length > 0 || stored.stream.kind !== EnrolmentCode.streamKind) {
    throw new Error("IssueEnrolmentCode stored an outcome other than one EnrolmentCodeIssued");
  }
  const event = parseEvent(EnrolmentCode, stored);
  if (event.type !== "EnrolmentCodeIssued") {
    throw new Error(`IssueEnrolmentCode stored ${event.type} where EnrolmentCodeIssued belongs`);
  }
  if (event.payload.issuedBy.id !== call.command.issuedBy.id) {
    throw issuedForAnother(call.command, event.payload.issuedBy.id);
  }
  // The id is the stored stream's, which a retry reads back, not the one made above.
  const id = enrolmentCodeId(event.stream.id);
  if (!id.ok) throw new Error(`EnrolmentCodeIssued is stored in a stream whose id does not parse: ${id.error.code}`);
  const text: Secret<string> = await key.sign("enrolment_code", id.value);
  return ok({ id: id.value, position: event.payload.position, expiresAt: event.payload.expiresAt, text });
}

/** A retry under a command id whose stored outcome was judged for another issuer: a bug in the caller, or an attempt to reuse an owner's command. */
function issuedForAnother(command: IssueEnrolmentCode, stored: string): Error {
  return new Error(
    `Command id ${command.commandId} was handled for issuer ${stored}, and sent again by ${command.issuedBy.id}`,
  );
}

/**
 * The id of the enrolment code a presented text names, when the text is one
 * this workspace issued: its authentication code is right under the host's
 * credential key, and the code's stream holds its issue. Anything else is
 * `enrolment_code_invalid`, the same for every way it can be wrong.
 *
 * Says nothing of expiry or use; redeeming the code judges those against the
 * call's time. Throws when the host holds no usable credential key, as
 * {@link issueEnrolmentCode} does: a set-up fault is not a wrong code.
 */
export async function checkEnrolmentCode(
  host: EnrolmentHost,
  presented: Secret<string>,
): Promise<Result<EnrolmentCodeId, EnrolmentCodeInvalid>> {
  const key = await CredentialKey.fetch(host.secrets);
  const verified = await key.verify({ kind: "enrolment_code", text: presented, subject: enrolmentCodeId });
  if (!verified.ok) return err({ code: "enrolment_code_invalid" });
  const { model } = await host.storage.transaction((tx) => load(tx, EnrolmentCode, verified.value));
  switch (model.state.status) {
    case "absent":
      return err({ code: "enrolment_code_invalid" });
    case "issued":
    case "redeemed":
      return ok(verified.value);
    default:
      return unreachable(model.state);
  }
}
