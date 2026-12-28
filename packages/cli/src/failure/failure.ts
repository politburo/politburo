import { unreachable } from "@politburo/core";
import type { CallResult } from "../client/client.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import type { PrintingIo } from "../io/io.ts";
import { type Caller, inCommandForm, nextAtLine, refusalSentence } from "../refusal/refusal.ts";
import { visibleJson } from "../visible/visible.ts";

// How a command ends when it did not do its work: a line on standard error
// for a person, or one JSON object there with `--json`, and the exit code
// for the kind of ending. Nothing written here holds a secret: a usage
// message never repeats an argument, and a call's result holds no credential
// and no request body.

/** The ways a call ends other than with an answer. */
export type CallFailure = Exclude<CallResult<unknown>, { readonly kind: "ok" }>;

/**
 * When a call that failed ended, by the command's clock, and how long it had
 * run, both in milliseconds. A line about the call that is given them starts
 * with that time, so it can be matched against a host's log, and says how long
 * the call ran, so a drop after a fixed time shows.
 */
export type CallTiming = { readonly at: number; readonly ran: number };

/**
 * How a line on standard error starts: `politburo: `, or, about a call that
 * failed, the time it ended in UTC to the second and then how long it had run
 * in whole seconds, both cut, not rounded.
 */
export function lineStart(timing?: CallTiming): string {
  if (timing === undefined) return "politburo: ";
  return `${utcSecond(timing.at)} politburo: after ${wholeSeconds(timing.ran)} s, `;
}

/** The same as {@link lineStart} for a JSON object, whose keys come first in it: `at` and `ranSeconds`. */
export function timingFields(
  timing?: CallTiming,
): { readonly at: string; readonly ranSeconds: number } | Record<string, never> {
  if (timing === undefined) return {};
  return { at: utcSecond(timing.at), ranSeconds: wholeSeconds(timing.ran) };
}

/** A time in ISO 8601 in UTC, to the second: what a host's log can be searched for. */
function utcSecond(at: number): string {
  return `${new Date(at).toISOString().slice(0, 19)}Z`;
}

function wholeSeconds(milliseconds: number): number {
  return Math.floor(milliseconds / 1_000);
}

/**
 * Writes a usage error and gives its exit code. The message is printed as
 * given, never put through `inCommandForm`: a usage error may name a file,
 * whose path may hold the word politburo, so the caller names each command in
 * the CLI's form before a path goes in (#373).
 */
export function failUsage(io: PrintingIo, given: { readonly json: boolean; readonly message: string }): ExitCode {
  const { json, message } = given;
  io.stderr(json ? `${JSON.stringify({ error: { code: "usage", message } })}\n` : `politburo: ${message}\n`);
  return EXIT.usage;
}

/**
 * Whether running a command again after a fault or a network failure is
 * safe: `safe` when a re-run changes nothing twice, as for a read or a call
 * whose id is the same on every run; `may_repeat` for a send, whose new
 * command id on a re-run makes it a new message if the first was stored;
 * `fresh_apply` for `apply --fresh`, whose new command id on a re-run is
 * refused as a version conflict, not answered as the first, if the first was
 * applied.
 */
export type Rerun = "safe" | "may_repeat" | "fresh_apply" | "new_join";

/**
 * Writes how a call failed and gives its exit code. A refusal or a stop is
 * written as its code, then, for a reader, the sentence the table of
 * refusals has for it said to the caller, or the code alone for one it
 * lacks. A stop tells a session to stop working as its position; a person
 * has no position to stop holding, so a stop answered to a person's call is
 * written as the refusal it is, with a person's sentence that says to report it.
 */
export function failCall(
  io: PrintingIo,
  given: {
    readonly json: boolean;
    readonly failure: CallFailure;
    readonly rerun?: Rerun;
    /**
     * For a command whose re-run is safe only under the same command id, as
     * `person add`'s is, since without one a re-run makes a new id and so a
     * second person: the id, which the JSON error carries, and the sentence
     * that tells a reader to run again with it, said in place of the rerun's.
     * The sentence is printed as given, never put through `inCommandForm`: it
     * names the command in `io.cli`'s form already, and a workspace or a name
     * it quotes may hold `politburo ` before a word, which would be rewritten
     * into a command that does not run (second review of PR #469).
     */
    readonly sameId?: { readonly commandId: string; readonly sentence: string };
    /** Who called, which no default chooses, so a command that forgets it does not compile. */
    readonly caller: Caller;
    /** When the call ended and how long it ran, for a command that says so, as `listen` does. */
    readonly timing?: CallTiming;
    /** The command's own words for a code its route means otherwise, read before the tables. */
    readonly sentences?: Readonly<Record<string, string>>;
    /**
     * Set when the call followed output already printed, as `read --ack`'s ack
     * follows the message: the JSON error says so, so it reads as no failed fetch.
     */
    readonly printed?: true;
  },
): ExitCode {
  const { json, rerun = "safe", caller } = given;
  const start = lineStart(given.timing);
  const timed = timingFields(given.timing);
  const printed = given.printed === true ? { printed: true } : {};
  const sameIdField = given.sameId === undefined ? {} : { commandId: given.sameId.commandId };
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
          ? `${visibleJson({ ...timed, error: { ...failure.fields, code: failure.code, ...printed } })}\n`
          : `${start}refused: ${failure.code}${fields}\n${nextAtLine(failure.fields, io.now())}${inCommandForm(sentenceLine(failure.code, caller, given.sentences), io.cli)}`,
      );
      return EXIT.refused;
    }
    case "stop":
      io.stderr(
        json
          ? `${JSON.stringify({ ...timed, error: { code: failure.code, stop: true, ...printed } })}\n`
          : `${start}this session must stop (${failure.code}): ${inCommandForm(stopSentence(failure.code, given.sentences), io.cli)}\n`,
      );
      return EXIT.stop;
    case "fault":
    case "network": {
      const storedNothing = failure.kind === "fault" && failure.storedNothing === true;
      // A fault that stored nothing is safe to run again under any id.
      const rerunSentence =
        storedNothing || given.sameId === undefined
          ? inCommandForm(RERUN[storedNothing ? "safe" : rerun], io.cli)
          : given.sameId.sentence;
      io.stderr(
        json
          ? `${JSON.stringify({ ...timed, error: { ...(failure.kind === "fault" ? { code: "fault", status: failure.status, reason: failure.reason } : { code: "network", reason: failure.reason }), ...sameIdField, ...printed } })}\n`
          : `${start}${failure.kind === "fault" ? "the server failed: " : ""}${failure.reason}. ${rerunSentence}${failure.kind === "fault" && caller === "person" ? ` ${FAULT_POINTER}` : ""}\n`,
      );
      return EXIT.fault;
    }
    default:
      return unreachable(failure);
  }
}

/**
 * The sentence a person's fault line ends with, as the host's fault line
 * does: a person is likely the one who runs the deployment, and a platform
 * that refuses every call at a limit is answered as a fault the CLI cannot
 * tell from any other, so it points to the README's section on what to
 * check (24 Dec 2026, #222). A session's lines leave it out, and `listen`
 * says it in a line of its own once every call has failed for a while.
 */
export const FAULT_POINTER =
  "If every call fails like this, see 'When every call fails' in Politburo's README: https://github.com/politburo/politburo#when-every-call-fails";

const RERUN: Readonly<Record<Rerun, string>> = {
  safe: "Running the command again is safe.",
  new_join:
    "The join may have taken a seat: with no conversation id from the harness this home keeps no command id, so running politburo join --standing again is a new join, which may take another seat: the first stays bound, and counts toward the invite's seats, until a later join takes it, so waiting does not free it. Check with an owner of the topology, whom politburo positions --as-person shows which positions are held, before running it again.",
  may_repeat:
    "The message may have been stored: running send again sends it under a new command id, so check with the recipient first.",
  fresh_apply:
    "The apply may have been applied: running apply --fresh again is a new command, refused as a version conflict if the first was applied. Such a conflict can mean the first was applied, or that another apply moved the version: run politburo plan, which says 'No change.' when this file is applied already, and apply again only if it lists a change, since applying the same file at the version shown applies it again. After a first apply, plan is refused as topology_plan_not_owner while the topology is still not applied, since it plans only over an applied one: a first apply needs no plan, so run apply --fresh again.",
};

// A stop's sentence: the command's own where it has one, as report-in has for
// a workspace closed, whose code it did not redeem, else the table's, else
// the stop's oldest meaning.
function stopSentence(code: string, own: Readonly<Record<string, string>> = {}): string {
  const sentence = Object.hasOwn(own, code) ? own[code] : refusalSentence(code);
  return sentence ?? "A later session holds its position.";
}

function sentenceLine(code: string, caller: Caller, own: Readonly<Record<string, string>> = {}): string {
  // Own keys only, as the tables are read.
  const sentence = Object.hasOwn(own, code) ? own[code] : refusalSentence(code, caller);
  return sentence === undefined ? "" : `${sentence}\n`;
}
