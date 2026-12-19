import { unreachable } from "@politburo/core";
import type { CallResult } from "../client/client.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import type { Io } from "../io/io.ts";
import { type Caller, refusalSentence } from "../refusal/refusal.ts";
import { visibleJson } from "../visible/visible.ts";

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
 * Whether running a command again after a fault or a network failure is
 * safe: `safe` when a re-run changes nothing twice, as for a read or a call
 * whose id is the same on every run; `may_repeat` for a send, whose new
 * command id on a re-run makes it a new message if the first was stored.
 */
export type Rerun = "safe" | "may_repeat";

/**
 * Writes how a call failed and gives its exit code. A refusal or a stop is
 * written as its code, then, for a reader, the sentence the table of
 * refusals has for it said to the caller, or the code alone for one it
 * lacks. A stop tells a session to stop working as its position; a person
 * has no position to stop holding, so a stop answered to a person's call is
 * written as the refusal it is, with a person's sentence that says to report it.
 */
export function failCall(
  io: Io,
  given: {
    readonly json: boolean;
    readonly failure: CallFailure;
    readonly rerun?: Rerun;
    /** Who called, which no default chooses, so a command that forgets it does not compile. */
    readonly caller: Caller;
  },
): ExitCode {
  const { json, rerun = "safe", caller } = given;
  const failure: CallFailure =
    given.failure.kind === "stop" && caller === "person"
      ? { kind: "refused", status: 401, code: given.failure.code, fields: {} }
      : given.failure;
  switch (failure.kind) {
    case "refused": {
      // The fields are the server's own text, which may hold DEL or a C1
      // control that JSON.stringify leaves as it is.
      const fields = Object.keys(failure.fields).length === 0 ? "" : ` ${visibleJson(failure.fields)}`;
      io.stderr(
        json
          ? `${visibleJson({ error: { ...failure.fields, code: failure.code } })}\n`
          : `politburo: refused: ${failure.code}${fields}\n${sentenceLine(failure.code, caller)}`,
      );
      return EXIT.refused;
    }
    case "stop":
      io.stderr(
        json
          ? `${JSON.stringify({ error: { code: failure.code, stop: true } })}\n`
          : `politburo: this session must stop (${failure.code}): ${refusalSentence(failure.code) ?? "A later session holds its position."}\n`,
      );
      return EXIT.stop;
    case "fault":
    case "network":
      io.stderr(
        json
          ? `${JSON.stringify({ error: failure.kind === "fault" ? { code: "fault", status: failure.status, reason: failure.reason } : { code: "network", reason: failure.reason } })}\n`
          : `politburo: ${failure.kind === "fault" ? "the server failed: " : ""}${failure.reason}. ${RERUN[rerun]}\n`,
      );
      return EXIT.fault;
    default:
      return unreachable(failure);
  }
}

const RERUN: Readonly<Record<Rerun, string>> = {
  safe: "Running the command again is safe.",
  may_repeat:
    "The message may have been stored: running send again sends it under a new command id, so check with the recipient first.",
};

function sentenceLine(code: string, caller: Caller): string {
  const sentence = refusalSentence(code, caller);
  return sentence === undefined ? "" : `${sentence}\n`;
}
