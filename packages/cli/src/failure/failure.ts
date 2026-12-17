import { unreachable } from "@politburo/core";
import type { CallResult } from "../client/client.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import type { Io } from "../io/io.ts";
import { refusalSentence } from "../refusal/refusal.ts";

// How a command ends when it did not do its work: a line on standard error
// for a person, or one JSON object there with `--json`, and the exit code
// for the kind of ending. Nothing written here holds a secret: a usage
// message never repeats an argument, and a call's result holds no credential
// and no request body.

/** The ways a call ends other than with an answer. */
export type CallFailure = Exclude<CallResult<unknown>, { readonly kind: "ok" }>;

/** Writes a usage error and gives its exit code. */
export function failUsage(io: Io, given: { readonly json: boolean; readonly message: string }): ExitCode {
  const { json, message } = given;
  io.stderr(json ? `${JSON.stringify({ error: { code: "usage", message } })}\n` : `politburo: ${message}\n`);
  return EXIT.usage;
}

/**
 * Writes how a call failed and gives its exit code. A refusal or a stop is
 * written as its code, then, for a person, the sentence the table of
 * refusals has for it, or the code alone for one it lacks.
 */
export function failCall(io: Io, given: { readonly json: boolean; readonly failure: CallFailure }): ExitCode {
  const { json, failure } = given;
  switch (failure.kind) {
    case "refused": {
      const fields = Object.keys(failure.fields).length === 0 ? "" : ` ${JSON.stringify(failure.fields)}`;
      io.stderr(
        json
          ? `${JSON.stringify({ error: { ...failure.fields, code: failure.code } })}\n`
          : `politburo: refused: ${failure.code}${fields}\n${sentenceLine(failure.code)}`,
      );
      return EXIT.refused;
    }
    case "stop":
      io.stderr(
        json
          ? `${JSON.stringify({ error: { code: failure.code, stop: true } })}\n`
          : `politburo: this session must stop (${failure.code}): a later session holds its position.\n${sentenceLine(failure.code)}`,
      );
      return EXIT.stop;
    case "fault":
    case "network":
      io.stderr(
        json
          ? `${JSON.stringify({ error: failure.kind === "fault" ? { code: "fault", status: failure.status, reason: failure.reason } : { code: "network", reason: failure.reason } })}\n`
          : `politburo: ${failure.kind === "fault" ? "the server failed: " : ""}${failure.reason}. Running the command again is safe.\n`,
      );
      return EXIT.fault;
    default:
      return unreachable(failure);
  }
}

function sentenceLine(code: string): string {
  const sentence = refusalSentence(code);
  return sentence === undefined ? "" : `${sentence}\n`;
}
