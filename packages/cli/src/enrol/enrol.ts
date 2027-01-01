import { randomBytes } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  listedReturnsAnswer,
  type ReportedInAnswer,
  receivedAnswer,
  reportedInAnswer,
  Secret,
  type TopologyName,
  visibleJson,
  visibleLine,
} from "@politburo/core";
import type { z } from "zod";
import { type Options, parseOptions, SERVER_OPTIONS } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import { ENV, type Server, serverFrom, sessionLinkUnread, stateHome } from "../configuration/configuration.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failCall, failUsage } from "../failure/failure.ts";
import { listenerHere } from "../hook/hook.ts";
import {
  atWorkParagraph,
  ownListenerLine,
  POSITION_RETIRED,
  positionName,
  sessionCommand,
} from "../hook/standing-instructions.ts";
import { type PrintingIo, utf8Text } from "../io/io.ts";
import { noticeLine, returnedLine } from "../notice/notice.ts";
import { printAnswer } from "../output/output.ts";
import { REPORT_IN_SENTENCES } from "../refusal/refusal.ts";
import { dropBindingClaim, keepBindingClaim, readBinding, renewBindingClaim } from "../state/kept-binding.ts";
import { CHARTER_FORMAT, charterKeepingFix, charterText, keepCharters } from "../state/kept-charter.ts";
import { isFileSystemError, keepStopTold, readStop, stopFile } from "../state/kept-heartbeat.ts";
import {
  type KeptBeside,
  keepRetirements,
  keptByCode,
  type PendingRetirements,
  type ReportInCommand,
  type ReportInKeeping,
} from "../state/kept-report-in.ts";
import { keepRetirementsForHooks, pruneRetirements } from "../state/kept-retirement.ts";
import { isClaimWaitEnded, keepingFix } from "../state/kept-standing.ts";
import {
  errorCode,
  readStateAt,
  type SessionState,
  STATE_FORMAT,
  sessionStateFrom,
  stateFile,
  workspaceFolder,
  writeState,
} from "../state/state.ts";

const OPTIONS = { ...SERVER_OPTIONS, "take-from-session-at-work": { type: "boolean" } } as const;

/** The options the command parses, which its help is made from. */
export const ENROL_OPTIONS: Options = OPTIONS;

// `politburo enrol`: redeems an enrolment code at report-in and keeps what
// the session needs for every later command, and its charters beside it. The code comes from the
// environment or standard input, never an argument, which other processes
// can read. A second enrol for the same position replaces its state.

/**
 * Report-in's answer with every return up to `upTo` listed. Report-in lists
 * the first page of returns alone, so a return past that page and before the
 * cursor kept is one the listener never prints and inbox, from that cursor,
 * never lists. `upTo` is the later of report-in's `next` and the cursor kept:
 * a session given back keeps its listener's cursor, which may be past returns
 * report-in's `next` is not, and past `upTo` the listener gives them. Enrol
 * reads on with `list_returns`, a read that hands nothing over. A server
 * older than that route refuses it as `route_unknown`, and enrol then reads
 * on by receiving, which hands over every delivery it meets, those acked as
 * done long since included, as it did before #259's part 3c. A call that
 * fails leaves `moreReturns` true, and the lines then name `inbox --all`,
 * which reads them whatever joined this session; a stop it meets is given back, for the caller to keep and end
 * with.
 */
async function withEveryReturn(
  io: PrintingIo,
  given: { readonly server: Server; readonly answer: SessionAnswer; readonly upTo: number },
): Promise<
  { readonly kind: "read"; readonly answer: SessionAnswer } | { readonly kind: "stop"; readonly code: string }
> {
  const { server, answer, upTo } = given;
  const { mail } = answer;
  const topology = answer.charters[0]?.topology;
  if (mail.returns === undefined || !mail.moreReturns || topology === undefined) return { kind: "read", answer };
  const returns = [...mail.returns];
  const credential = { kind: "bearer", token: answer.token } as const;
  const unread = (): { readonly kind: "read"; readonly answer: SessionAnswer } => ({
    kind: "read",
    answer: { ...answer, mail: { ...mail, returns } },
  });
  let after = returns.at(-1)?.cursor ?? 0;
  while (after < upTo) {
    const listed = await callRetrying(
      { server, operation: "list_returns", body: { topology, after }, credential, answer: listedReturnsAnswer },
      io.sleep,
    );
    if (listed.kind === "refused" && listed.code === "route_unknown") break;
    if (listed.kind === "stop") return { kind: "stop", code: listed.code };
    if (listed.kind !== "ok") return unread();
    returns.push(...listed.value.returns.filter((returned) => returned.cursor <= upTo));
    if (!listed.value.more)
      return { kind: "read", answer: { ...answer, mail: { ...mail, returns, moreReturns: false } } };
    // A page that says more follow but leaves the cursor where it was would be asked for again for ever.
    if (listed.value.next <= after) return unread();
    after = listed.value.next;
  }
  // Read on by receiving, for a server that has no list of returns.
  while (after < upTo) {
    const result = await callRetrying(
      { server, operation: "receive", body: { topology, after }, credential, answer: receivedAnswer },
      io.sleep,
    );
    if (result.kind === "stop") return { kind: "stop", code: result.code };
    if (result.kind !== "ok") return unread();
    returns.push(...(result.value.returns ?? []).filter((returned) => returned.cursor <= upTo));
    // A page with nothing in it leaves the cursor where it was.
    if (result.value.next <= after) break;
    after = result.value.next;
  }
  return { kind: "read", answer: { ...answer, mail: { ...mail, returns, moreReturns: false } } };
}

/** Report-in's answer with both tokens wrapped as they are read, so nothing after can print one by mistake. */
export type SessionAnswer = Omit<ReportedInAnswer, "token" | "mailboxToken"> & {
  readonly token: Secret<string>;
  readonly mailboxToken: { readonly text: Secret<string>; readonly validUntil: number };
};

const sessionAnswer: z.ZodType<SessionAnswer, unknown> = reportedInAnswer.transform(
  ({ token, mailboxToken, ...rest }): SessionAnswer => ({
    ...rest,
    token: new Secret(token),
    mailboxToken: { text: new Secret(mailboxToken.text), validUntil: mailboxToken.validUntil },
  }),
);

export async function enrol(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptions(args, OPTIONS);
  // `--json` is read from the arguments as given, so even a usage error is written as JSON when asked.
  const json = options.ok ? options.value.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const server = serverFrom({ env: io.env, url: options.value.url, workspace: options.value.workspace });
  if (!server.ok) return failUsage(io, { json, message: server.error.message });

  const missing = `No enrolment code: set ${ENV.enrolmentCode} or give the code on standard input.`;
  const given = io.env[ENV.enrolmentCode];
  // A terminal would wait, without a word, for an end of input a person rarely thinks to type.
  if ((given === undefined || given === "") && io.stdinIsTerminal) return failUsage(io, { json, message: missing });
  // Text that is not UTF-8 cannot be a code, and is read as none.
  const text = given === undefined || given === "" ? (utf8Text(await io.stdin()) ?? "") : given;
  const code = new Secret(text.trim());
  if (code.reveal() === "") return failUsage(io, { json, message: missing });

  const redeemed = await redeem(io, {
    server: server.value,
    credential: { code },
    json,
    take: options.value["take-from-session-at-work"] === true,
  });
  if (redeemed.kind === "ended") return redeemed.exit;
  const read = await readEveryReturn(io, { enrolled: redeemed, json });
  if (read.kind === "ended") return read.exit;
  const { answer } = read;
  const { state, home, file, claim } = redeemed;
  // In the command's output, so the tool-use hook after the agent's own call finds it: with --json, as
  // JSON on standard error beside any warning, since standard output holds the answer alone.
  let output = "";
  if (redeemed.ownListener !== undefined) {
    const settings =
      options.value.url !== undefined || options.value.workspace !== undefined
        ? `Before running join --again, set ${ENV.url} and ${ENV.workspace} to the server and workspace used for this enrolment. `
        : "";
    const advice = settings + ownListenerLine(io.cli, state.position, redeemed.ownListener);
    if (json) io.stderr(`${JSON.stringify({ ownListener: redeemed.ownListener, advice })}\n`);
    else output = `${advice}\n`;
  }
  if (claim !== undefined) {
    if (json) io.stderr(`${JSON.stringify({ bindingClaim: claim })}\n`);
    else output = `${claimLine(claim, { cli: io.cli, position: state.position })}\n`;
  }
  output += json
    ? `${visibleJson(withoutTokens(answer))}\n`
    : describe(io.cli, { answer, state, file, otherCharter: redeemed.otherCharter });
  // Not `join --again`, which prints no binding claim, and finds no server
  // where enrol was given its own by --url and --workspace, since enrol keeps
  // no record of where it reported in. The code's command id is kept, so enrol
  // run again with it gives this session back without a claim if its listener still runs.
  const recovery = redeemed.ownListener === undefined ? ", which gives this session back with a new binding claim" : "";
  const printed = await printAnswer(io, {
    text: output,
    json,
    taken: {
      said: `the session reported in as position ${positionName(state)}, and its state was kept: run ${io.cli} enrol again with the same code and options to print what it says${recovery}.`,
      fields: { position: state.position },
    },
  });
  // The claim's line went with the lost answer, so nothing can bind with it,
  // and kept it would start the CLI on every tool call until it lapsed. With
  // --json it went to standard error, which may still have been read.
  if (printed !== EXIT.ok && claim !== undefined && !json) await dropClaim(home, state, claim);
  return printed;
}

/** Takes away a claim no hook can bind with; one that cannot be taken away lapses on its own. */
export async function dropClaim(home: string, state: SessionState, claim: string): Promise<void> {
  await dropBindingClaim(home, state, claim).catch((dropped: unknown) => {
    if (!isFileSystemError(dropped)) throw dropped;
  });
}

/** How a report-in ended: the session enrolled and kept, or the exit code a failure already told. */
export type Redeemed = Enrolled | { readonly kind: "ended"; readonly exit: ExitCode };

/** A session reported in and kept, with report-in's answer as it came: its first page of returns alone. */
export type Enrolled = {
  /** Report-in returned an answer that did not replace a later kept charter. */
  readonly otherCharter: boolean;
  readonly kind: "enrolled";
  readonly server: Server;
  readonly answer: SessionAnswer;
  readonly state: SessionState;
  readonly home: string;
  readonly file: string;
  /** Whether this home had reported in with this credential before, so the answer is that report-in's session again. */
  readonly earlier: boolean;
  /** The claim that lets the tool-use hook bind the state to the session that ran the command, when it was kept. */
  readonly claim?: string;
  readonly ownListener?: number;
};

/**
 * Reads the returns past report-in's first page, as `withEveryReturn` says,
 * once `enrol` or `join` has kept every file of its own, the state, the
 * charters and the binding claim kept by `redeem` and the record of where it
 * joined, so a session cut off in the read holds all it would hold without
 * it. A stop met there is kept and told, and the claim, whose line is then
 * never printed, taken away; a session link the report-in could not send is
 * told only once the read is past, so a stop met in it is told alone.
 */
export async function readEveryReturn(
  io: PrintingIo,
  given: { readonly enrolled: Enrolled; readonly json: boolean },
): Promise<
  { readonly kind: "read"; readonly answer: SessionAnswer } | { readonly kind: "ended"; readonly exit: ExitCode }
> {
  const { enrolled, json } = given;
  const { server, answer, state, home, claim } = enrolled;
  const read = await withEveryReturn(io, { server, answer, upTo: Math.max(answer.mail.next, state.cursor) });
  if (read.kind === "read") {
    // The read counts against the claim's lifetime, so a long one would print a claim already lapsed: it is kept
    // again from now. One that cannot be kept again lapses at its first time, as it would have without this.
    if (claim !== undefined) {
      await renewBindingClaim({ home, session: state, claim, now: io.now() }).catch((error: unknown) => {
        if (!isFileSystemError(error)) throw error;
      });
    }
    // Told after the report-in's stop, its state and the read's stop are past, so a run they end writes only its
    // ending (a record or a print that fails later still ends with 4 after it); named through `io.cli`, since a
    // session that joined from an invite runs the CLI through npx, where `politburo` is no command; and never told
    // to unset it, since a cloud session would then send the very address a person set `none` to withhold.
    if (sessionLinkUnread(io.env)) {
      io.stderr(
        json
          ? `${JSON.stringify({ warning: { code: "session_link_not_sent" } })}\n`
          : `politburo: ${ENV.sessionLink} is not an address the server takes (${io.cli} --help gives the rule), so the report-in carried none. If none was meant, nothing need change.\n`,
      );
    }
    return read;
  }
  await keepStopTold(io, { home, session: state, code: read.code, json });
  if (claim !== undefined) await dropClaim(home, state, claim);
  return { kind: "ended", exit: failCall(io, { json, failure: { kind: "stop", code: read.code }, caller: "session" }) };
}

/**
 * The line that prints a binding claim in a command's plain output. It says
 * what is still to happen, not what has: the claim binds nothing by itself,
 * and only the kit's tool-use hook after the command binds the session, which
 * runs only where the folder the session runs in has the kit's hooks. `status`
 * says whether the position is bound to a session, not which (22 Dec 2026, #227).
 */
export function claimLine(claim: string, given: { readonly cli: string; readonly position: string }): string {
  return `Politburo: binding claim ${claim}, for the kit's tool-use hook: this position is bound to this session only once that hook has run after this command, and a harness runs the hooks of the folder the session runs in, not of the repository it works on. \`${sessionCommand(given.cli, "status", given.position)}\` says whether it is bound to a session.`;
}

/**
 * Takes away the state of a position this credential's report-in kept before
 * the server said it retired, and every file kept beside it, once a report-in
 * sent again after that retired replay kept a new session. No session can
 * hold a retired position again, and the new state beside it would leave the
 * tool-use line's shell test finding several, so the CLI would start after
 * every tool call, and the old stop would be told to the new session's hooks.
 * The server's answer, kept with the report-in's id, says it retired for a
 * position kept there, and the stop kept beside the state for one a later
 * report-in finds told retired, so the other files beside the state go first,
 * then the stop, then the state. A run cut short leaves what the next run
 * takes away. A code or invite keeps the entire pending list before
 * moving its position on, so a replay can finish every clean-up on that list.
 * Every other state told retired is found by its
 * stop alone, since the id has moved to the new session by the time those are
 * cleared, so it is finished by any next run unless the run ends between taking
 * the stop and taking the state, which leaves a state no later run finds that
 * way. The stand-in for an earlier CLI's id is the exception: it names each
 * such state in the pending list before clearing it, so the id finishes a run cut
 * short there too. A file that cannot be taken away is said,
 * as a stop not removed is, and the answer is false, so the next run tries
 * again.
 */
async function dropRetired(
  io: PrintingIo,
  now: number,
  given: {
    readonly home: string;
    readonly server: Server;
    readonly position: string;
    readonly json: boolean;
  },
): Promise<boolean> {
  const { home, server, position, json } = given;
  const kept = await readStateAt(home, { workspace: server.workspace, position });
  if (!kept.ok) {
    if (kept.error.code === "state_absent") return true;
    // The stop may already be gone. Keep the pending id until the state can be checked.
    const file = stateFile(home, { workspace: server.workspace, position });
    io.stderr(
      json
        ? `${JSON.stringify({ warning: { code: "retired_not_removed", reason: "state_unreadable", file } })}\n`
        : `politburo: the retired state at ${file} could not be read. Restore the file and retry with the same code or invite.\n`,
    );
    return false;
  }
  // A state of another server is another workspace's session, which this answer says nothing of.
  if (kept.value.server !== server.base) return true;
  const folder = workspaceFolder(home, server.workspace);
  const file = stateFile(home, kept.value);
  try {
    const unreadable = await keepRetirementsForHooks(home, kept.value, now);
    if (unreadable !== undefined) {
      io.stderr(
        json
          ? `${JSON.stringify({ warning: { code: "retired_not_removed", reason: "binding_unreadable", file: unreadable } })}\n`
          : `politburo: the retired session's binding record at ${unreadable} could not be read. Repair it and retry with the same code or invite.\n`,
      );
      return false;
    }
    const stop = stopFile(home, kept.value);
    // Every file kept beside a state is named after its position and a dot, which no position id holds.
    for (const beside of await readdir(folder)) {
      if (beside.startsWith(`${position}.`) && ![basename(file), basename(stop)].includes(beside)) {
        await rm(join(folder, beside), { force: true });
      }
    }
    await rm(stop, { force: true });
    await rm(file, { force: true });
    return true;
  } catch (error) {
    if (!isFileSystemError(error)) throw error;
    io.stderr(
      json
        ? `${JSON.stringify({ warning: { code: "retired_not_removed", reason: errorCode(error) } })}\n`
        : `politburo: a retired session's state could not be removed from ${file} (${errorCode(error)}). Remove it and its stop, or every tool call starts the CLI.\n`,
    );
    return false;
  }
}

/**
 * The positions of this server's states in the workspace told their position
 * retired, found by the stop kept beside each, whether a session holds them
 * or not. These also stand in for the position a report-in id kept by a
 * CLI before #258, which kept none beside it, may have held.
 */
async function toldRetired(home: string, server: Server): Promise<readonly string[]> {
  const found: string[] = [];
  // In order of name, so a clean-up cut short goes the same way each run.
  for (const name of (await readdir(workspaceFolder(home, server.workspace))).sort()) {
    // A file of another kind kept here does not read as a state, so it is passed over.
    const kept = await readStateAt(home, { workspace: server.workspace, position: name.replace(/\.json$/, "") });
    // A state of another server is passed over by the clean-up, which reads it again.
    if (kept.ok && (await readStop(home, kept.value))?.code === POSITION_RETIRED) found.push(kept.value.position);
  }
  return found;
}

/**
 * Keeps a position beside the report-in's id after the session is kept, or
 * says it could not: the session stands either way, but a position not kept
 * is not cleared here once it retires. Answers whether it went on: where the
 * keeping holds another run's id since, `keepAnswered` leaves it with what is
 * beside it, which this run would write over (second review).
 */
async function keepingReportIn(
  io: PrintingIo,
  given: {
    readonly home: string;
    readonly json: boolean;
    readonly keeping: ReportInKeeping;
    readonly commandId: string;
    readonly kept: Exclude<KeptBeside, { readonly position?: never }>;
  },
): Promise<boolean> {
  const { home, json, keeping, commandId, kept } = given;
  try {
    await keeping.keepAnswered(commandId, kept);
    return true;
  } catch (error) {
    if (!isFileSystemError(error) && !isClaimWaitEnded(error)) throw error;
    io.stderr(
      json
        ? `${JSON.stringify({ warning: { code: "report_in_position_not_kept", reason: errorCode(error) } })}\n`
        : `politburo: the position could not be kept beside the report-in's command id in ${home} (${errorCode(error)}), so once it retires its state is not taken away here: remove it then.\n`,
    );
    return false;
  }
}

/**
 * Forgets a refused report-in's id, or says it could not and goes on, so the
 * refusal is still told: a run again from this home then gets it once more.
 */
async function forgettingReportIn(
  io: PrintingIo,
  given: { readonly home: string; readonly json: boolean; readonly keeping: ReportInKeeping },
): Promise<void> {
  const { home, json, keeping } = given;
  try {
    await keeping.forget();
  } catch (error) {
    if (!isFileSystemError(error) && !isClaimWaitEnded(error)) throw error;
    io.stderr(
      json
        ? `${JSON.stringify({ warning: { code: "report_in_refusal_kept", reason: errorCode(error) } })}\n`
        : `politburo: the refused report-in's command id could not be taken away in ${home} (${errorCode(error)}), so a run again from this home is refused the same way.\n`,
    );
  }
}

/** Changes the report-in's id kept, or says it could not and ends: the id left would replay what it was changed for. */
async function changingReportIn(
  io: PrintingIo,
  given: {
    readonly home: string;
    readonly json: boolean;
    readonly sameAgain: string;
    readonly change: () => Promise<void>;
  },
): Promise<Redeemed | undefined> {
  const { home, json, sameAgain, change } = given;
  try {
    await change();
    return undefined;
  } catch (error) {
    const reason = errorCode(error);
    io.stderr(
      json
        ? `${JSON.stringify({ error: { code: "state_not_kept", reason } })}\n`
        : `politburo: the report-in's command id could not be changed in ${home} (${reason}), so the same answer would come back. ${keepingFix(error)} and ${sameAgain}.\n`,
    );
    return ended(EXIT.fault);
  }
}

// The session an earlier report-in with this credential kept is told its
// position retired, as its own call would have told it, so the hooks say so
// for as long as its state is kept: for good when a code, used once, is
// refused under the new id, and until `dropRetired` takes it away when a
// report-in keeps another. An owner's end of a drain reaches a session that
// made no call after it only this way. The clean-up of the position beside the
// id reads the server's answer kept with the id, not the stop; the clean-up of
// other states told retired finds them by this stop alone, so it goes just
// before the state. The stand-in for an earlier CLI's id is the exception: it
// names each such state in the pending list before clearing it, so the id
// finishes a run cut short there too.
async function tellRetired(
  io: PrintingIo,
  given: { readonly home: string; readonly server: Server; readonly position: string; readonly json: boolean },
): Promise<void> {
  const { home, server, position, json } = given;
  // The position was read from a file in the home; one that is not an id
  // names no state, since a state's own position, which this reads it by, is one.
  const kept = await readStateAt(home, { workspace: server.workspace, position });
  if (!kept.ok || kept.value.server !== server.base) return;
  await keepStopTold(io, { home, session: kept.value, code: POSITION_RETIRED, json });
}

function ended(exit: ExitCode): Redeemed {
  return { kind: "ended", exit };
}

/**
 * Reports in with a code and keeps the session's state and charters, as
 * `enrol` and `join` both do: a failure is told on standard error, in JSON
 * when asked. `topology`, when given, is the one the session must be in,
 * as an invite names it. `again` names the command to run again, in the
 * line said when the state could not be kept. The report-in goes under the
 * command id kept for its credential in the home, forgotten when the server
 * refuses and replaced when it gives back a session whose position retired.
 */
export async function redeem(
  io: PrintingIo,
  given: {
    readonly server: Server;
    /** The credential, a code or an invite's, keyed by its id: or, for a standing invite, how its id is kept. */
    readonly credential: { readonly code: Secret<string> } | { readonly keeping: ReportInKeeping };
    readonly json: boolean;
    readonly topology?: TopologyName;
    readonly again?: "enrol" | "join";
    /**
     * How the command is run again, where `again`'s "with the same code" or
     * "invite" does not fit, and whether that gives the same session back:
     * a standing join gives none to repeat, and keeps no command id where the
     * harness gives no id.
     */
    readonly rerun?: { readonly words: string; readonly session: "given_back" | "not_promised" };
    readonly take?: boolean;
    /** The command's own words for a refusal, read before report-in's. */
    readonly sentences?: Readonly<Record<string, string>>;
    /**
     * A refusal that says the session the report-in sent is the caller's own
     * and current, so it bound nothing: the run ends with what `goOn` does
     * with that session, and no refusal is told.
     */
    readonly own?: { readonly code: string; readonly goOn: () => Promise<ExitCode> };
    /**
     * What the caller keeps beside the state, run once the state is kept and
     * before the run can end at the paragraph or keep a claim, so a run that
     * ends at either has kept it; false ends the run with a fault it told.
     */
    readonly keepBeside?: (kept: { readonly state: SessionState; readonly home: string }) => Promise<boolean>;
  },
): Promise<Redeemed> {
  const started = io.now();
  const { server, json, topology: expected, again = "enrol", take = false } = given;
  const home = stateHome({ env: io.env, home: io.home });
  const reportIn =
    "keeping" in given.credential
      ? given.credential.keeping
      : keptByCode(home, { server, code: given.credential.code });
  const sameAgain = given.rerun?.words ?? `run ${again} again with the same ${again === "enrol" ? "code" : "invite"}`;
  const sameBack = given.rerun?.session === "not_promised" ? "" : ": it gives the same session back";
  let command: ReportInCommand;
  try {
    command = await reportIn.commandId(io.newCommandId());
  } catch (error) {
    const reason = errorCode(error);
    io.stderr(
      json
        ? `${JSON.stringify({ error: { code: "state_not_kept", reason } })}\n`
        : `politburo: the report-in's command id could not be kept in ${home} (${reason}), so nothing was sent. ${keepingFix(error)} and ${sameAgain}.\n`,
    );
    return ended(EXIT.fault);
  }
  const sendReportIn = async (commandId: string) =>
    await callRetrying(
      {
        server,
        operation: "report_in",
        body: reportIn.body(commandId),
        credential: { kind: "none" },
        answer: sessionAnswer,
      },
      io.sleep,
    );
  let result = await sendReportIn(command.commandId);
  // A session whose position is retired, by a hand-over, an owner's end of
  // its drain or its limit running out, is given back to every report-in under the id that kept it, so
  // a role invite would never take the position its topology now has for the
  // role. Such a replay is sent once more under a new id, kept first with the
  // mark that it follows a retired one, which a role invite answers with a
  // position of its own and a code, redeemed already, with a refusal
  // (23 Dec 2026, #258).
  if (result.kind === "stop" && result.code === POSITION_RETIRED) {
    const retired = command.position;
    if (retired !== undefined) await tellRetired(io, { home, server, position: retired, json });
    // Another run that replayed the same retired session may have kept its new id first: this run then sends that one.
    let made = io.newCommandId();
    const changed = await changingReportIn(io, {
      home,
      json,
      sameAgain,
      change: async () => {
        made = await reportIn.keep(
          made,
          retired === undefined ? { afterRetired: true } : { afterRetired: true, position: retired },
        );
      },
    });
    if (changed !== undefined) return changed;
    // The retired position stays beside the new id, so a run whose answer is lost leaves the next its state to clear.
    command =
      retired === undefined
        ? { commandId: made, earlier: false, afterRetired: true }
        : { commandId: made, earlier: false, afterRetired: true, position: retired };
    result = await sendReportIn(made);
  }
  // An enrolment code is used once, so sent after a retired replay it can
  // only be refused as used, which would tell the person to ask for a new
  // code for a position no code can take: the retired session's stop is what
  // they are told, on this run and on each after it, since the id kept with
  // its mark replays the same refusal.
  if (result.kind === "refused" && result.code === "enrolment_code_used" && command.afterRetired === true) {
    return ended(failCall(io, { json, failure: { kind: "stop", code: POSITION_RETIRED }, caller: "session" }));
  }
  // A refusal is stored under the id, and would come back to every later
  // report-in with this credential from this home; any other ending keeps
  // it, so a re-run, even after a success, gets the same session back.
  if (result.kind === "refused") await forgettingReportIn(io, { home, json, keeping: reportIn });
  if (result.kind === "refused" && given.own !== undefined && result.code === given.own.code)
    return ended(await given.own.goOn());
  if (result.kind !== "ok") {
    const sentences = { ...REPORT_IN_SENTENCES, ...given.sentences };
    // A standing join without a harness id keeps no command id, so a run again is a new join, not the same one.
    const rerun = given.rerun?.session === "not_promised" ? { rerun: "new_join" as const } : {};
    return ended(failCall(io, { json, failure: result, caller: "session", sentences, ...rerun }));
  }
  // The returns past report-in's first page are read by the command once it has kept its own files, by
  // `readEveryReturn`, so a session cut off while they are read still holds all it would hold without them.
  const answer = result.value;

  // Each membership has its charter, naming the topology; report-in gives one today.
  const topology = answer.charters[0]?.topology;
  const state =
    topology === undefined
      ? undefined
      : sessionStateFrom({
          format: STATE_FORMAT,
          server: server.base,
          workspace: server.workspace,
          topology,
          position: answer.position,
          key: answer.key,
          team: answer.team,
          role: answer.role,
          generation: answer.generation,
          sessionToken: answer.token,
          mailboxToken: answer.mailboxToken,
          cursor: answer.mail.next,
        });
  if (state === undefined || !state.ok) {
    return ended(
      failCall(io, {
        json,
        failure: {
          kind: "fault",
          status: 200,
          reason: "the server's answer to report-in names no topology or position this CLI can keep",
        },
        caller: "session",
      }),
    );
  }
  // An invite names its topology: a session it did not name is none of its.
  if (expected !== undefined && state.value.topology !== expected) {
    return ended(
      failCall(io, {
        json,
        failure: {
          kind: "fault",
          status: 200,
          reason: "the server's answer to report-in names another topology than the invite",
        },
        caller: "session",
      }),
    );
  }
  // A code already redeemed gives its own session back, so an old code run
  // again would put a replaced session's tokens over the current one's.
  const {
    now: kept,
    later: laterCharter,
    standing,
    failure,
  } = await keepCharters({
    home,
    incoming: {
      format: CHARTER_FORMAT,
      server: state.value.server,
      workspace: state.value.workspace,
      position: state.value.position,
      generation: state.value.generation,
      charters: answer.charters.map(({ topology: named, version, text }) => ({ topology: named, version, text })),
    },
    source: "report-in",
    claiming: io,
  });
  const later =
    laterCharter ||
    (kept.ok && kept.value.server === state.value.server && kept.value.generation > state.value.generation);
  if (later) {
    // The state may be this replaced session's own, as when a later enrol kept
    // its charters and then failed to keep its state: the hooks read the stop.
    await keepStopTold(io, { home, session: state.value, code: "session_replaced", json });
    return ended(failCall(io, { json, failure: { kind: "stop", code: "session_replaced" }, caller: "session" }));
  }
  // The same session given back, as when enrol runs again to keep its charter:
  // the cursor its listener kept stays: report-in's cursor is past the mail
  // open now, which enrol prints, but the listener's may be before
  // mail it has not yet printed, and moving it on would skip those notices.
  const same = kept.ok && kept.value.server === state.value.server && kept.value.generation === state.value.generation;
  const keeping = same ? { ...state.value, cursor: kept.value.cursor } : state.value;
  const clearsTold = command.afterRetired === true && (command.position === undefined || command.clearsTold === true);
  const named = command.position === undefined || command.position === keeping.position ? [] : [command.position];
  let earlier: readonly string[];
  let pending: PendingRetirements | undefined;
  let file: string;
  try {
    // The charters first: state written without them would leave a session
    // whose charter command prints nothing, while charters written without
    // the state are a later generation's, which no session prints.
    if (failure !== undefined) throw failure;
    // A pre-#258 id named no position. A legacy clearsTold entry names
    // just one whose stop may already be gone, leaving the others to find by stop.
    earlier = clearsTold
      ? [...new Set([...named, ...(await toldRetired(home, server))])].filter((each) => each !== keeping.position)
      : named;
    if ("code" in given.credential) {
      const list = await keepRetirements(home, {
        server,
        code: given.credential.code,
        earlier,
        current: keeping.position,
      });
      if (list !== undefined && "unreadable" in list) {
        const file = list.unreadable;
        io.stderr(
          json
            ? `${JSON.stringify({ error: { code: "state_not_kept", reason: "retirements_unreadable", file } })}\n`
            : `politburo: the session reported in, but the list of retired positions at ${file} could not be read. Repair that file, leave report-in.json in place and ${sameAgain}${sameBack}.\n`,
        );
        return ended(EXIT.fault);
      }
      pending = list;
      if (pending !== undefined && command.position !== keeping.position) {
        // Record the new position before its state. If it retires before
        // cleanup finishes, its replay must name it too (#299).
        await reportIn.keepAnswered(command.commandId, { position: keeping.position });
      }
    }
    file = await writeState(home, keeping);
  } catch (error) {
    const reason = errorCode(error);
    io.stderr(
      json
        ? `${JSON.stringify({ error: { code: "state_not_kept", reason } })}\n`
        : `politburo: the session reported in, but its state could not be kept in ${home} (${reason}). ${charterKeepingFix(error)} and ${sameAgain}${sameBack}.\n`,
    );
    return ended(EXIT.fault);
  }
  // A stop kept for an earlier session is none for this one, but the tool-use
  // line's shell test sees only that one is there, and would start the CLI
  // after every tool call for as long as it stayed. The state is kept by now,
  // so a stop that cannot be removed is told apart from a state not kept.
  const stop = stopFile(home, keeping);
  try {
    if ((await readStop(home, keeping)) === undefined) await rm(stop, { force: true });
  } catch (error) {
    if (!isFileSystemError(error)) throw error;
    io.stderr(
      json
        ? `${JSON.stringify({ warning: { code: "stop_not_removed", reason: errorCode(error) } })}\n`
        : `politburo: an earlier session's stop could not be removed from ${stop} (${errorCode(error)}). Remove it, or every tool call starts the CLI.\n`,
    );
  }
  // A code's pending list survives until every state is gone. Standing
  // joins keep naming one position at a time in their own file.
  let cleared = true;
  for (const position of pending?.positions ?? earlier) {
    if (pending === undefined && command.position !== position) {
      const kept = await keepingReportIn(io, {
        home,
        json,
        keeping: reportIn,
        commandId: command.commandId,
        kept: clearsTold ? { afterRetired: true, position, clearsTold: true } : { afterRetired: true, position },
      });
      if (!kept) {
        cleared = false;
        break;
      }
    }
    if (!(await dropRetired(io, started, { home, server, position, json }))) {
      cleared = false;
      break;
    }
  }
  // The position beside the id, so a later retired answer is tied to this state.
  if (cleared && pending === undefined && command.position !== keeping.position) {
    await keepingReportIn(io, {
      home,
      json,
      keeping: reportIn,
      commandId: command.commandId,
      kept: { position: keeping.position },
    });
  }
  if (cleared && pending !== undefined) {
    try {
      await rm(pending.file, { force: true });
    } catch (error) {
      if (!isFileSystemError(error)) throw error;
      io.stderr(
        json
          ? `${JSON.stringify({ warning: { code: "retired_not_removed", reason: errorCode(error) } })}\n`
          : `politburo: the list of retired positions could not be removed (${errorCode(error)}). Retry with the same code or invite.\n`,
      );
    }
  }
  // Other credentials' retired states have only their stops to identify them.
  // Preserve their notices by the same path as a replay with this credential.
  if (cleared) {
    for (const position of await toldRetired(home, server)) {
      // The state just kept, whatever a stop beside it says: the answer kept it as this session's.
      if (position === keeping.position) continue;
      if (!(await dropRetired(io, started, { home, server, position, json }))) break;
    }
  }
  try {
    await pruneRetirements(home, started);
  } catch (error) {
    if (!isFileSystemError(error)) throw error;
    io.stderr(
      json
        ? `${JSON.stringify({ warning: { code: "retired_not_removed", reason: errorCode(error) } })}\n`
        : `politburo: old retirement notices could not be removed (${errorCode(error)}).\n`,
    );
  }
  if (given.keepBeside !== undefined && !(await given.keepBeside({ state: keeping, home }))) return ended(EXIT.fault);
  // A report-in run again gives back the session kept, which may be at work: its listener runs on this machine.
  // Keeping a claim would bind it to the session that ran this, and printing its texts would have that session arm a
  // listener in the place of the one at work, so the paragraph alone is printed, and the run ends as a refusal, with
  // its state kept as the answer gave it (25 Dec 2026, #380 reopened). A stop kept for the session wins, as it does
  // for join --again, and `take` is the session at work running its own report-in again, which the paragraph names.
  const listener =
    !take && (await readStop(home, keeping)) === undefined ? await listenerHere(io, home, keeping) : undefined;
  if (listener && listener.own === undefined) {
    const bound = await readBinding(home, keeping);
    io.stderr(
      json
        ? `${JSON.stringify({ error: { code: "session_at_work", position: keeping.position } })}\n`
        : `${atWorkParagraph(io.cli, { position: keeping.position, key: keeping.key, bound, via: again })}\n`,
    );
    return ended(EXIT.refused);
  }
  // The claim the next tool-use hook binds the state with, when the session
  // that runs this command is an agent's and the kit's hooks run: they find
  // its text in this command's output. Without it the state is unbound, every
  // sharing session's, as states were before bindings (22 Dec 2026, #163).
  let claim: string | undefined;
  if (!listener) {
    try {
      claim = await keepBindingClaim({
        home,
        session: keeping,
        claim: randomBytes(16).toString("hex"),
        now: io.now(),
      });
    } catch (error) {
      if (!isFileSystemError(error)) throw error;
      io.stderr(
        json
          ? `${JSON.stringify({ warning: { code: "binding_claim_not_kept", reason: errorCode(error) } })}\n`
          : `politburo: the claim that binds this position to this session could not be kept (${errorCode(error)}), so this session is not bound to it: a binding kept before is left as it was, so the position may still be another session's, and with none every session that shares this home can act as it.\n`,
      );
    }
  }
  return {
    kind: "enrolled",
    server,
    answer,
    state: keeping,
    home,
    file,
    earlier: command.earlier,
    otherCharter: standing !== undefined,
    ...(listener?.own === undefined ? {} : { ownListener: listener.own }),
    ...(claim === undefined ? {} : { claim }),
  };
}

/** The whole answer, for a script, with neither token in it. */
function withoutTokens(answer: SessionAnswer): object {
  const { token: _session, mailboxToken, ...rest } = answer;
  return { ...rest, mailboxToken: { validUntil: mailboxToken.validUntil } };
}

// Lines an agent reads at the start of a session: who it is, its charter, and
// the mail waiting. The names come from a topology file a person wrote, so
// every control in them is shown, as `charter --json` shows it; the charter
// keeps its own newlines and tabs.
function describe(
  cli: string,
  { answer, state, file, otherCharter }: Pick<Enrolled, "answer" | "state" | "file" | "otherCharter">,
): string {
  return [
    visibleLine(
      `Reported in as position ${answer.position} (${answer.key}): role ${answer.role} in team ${answer.team} of topology ${state.topology}, generation ${answer.generation}.`,
    ),
    "",
    charterText(answer.charters),
    "",
    ...waitingLines(answer.mail, state.cursor),
    `State kept in ${file}.`,
    // Named, so the command still works once another position is kept in the same home.
    otherCharter
      ? `The charter kept on disk may differ from this report-in. Run \`${sessionCommand(cli, "charter", answer.position)}\` to read it or \`${sessionCommand(cli, "fetch-charter", answer.position)}\` to fetch the current one.`
      : `The charter is kept beside it: \`${sessionCommand(cli, "charter", answer.position)}\` prints it again.`,
    "",
  ].join("\n");
}

/**
 * The mail report-in handed over: a count, then one line per delivery in the
 * form the listener prints a notice. A new session's cursor kept is past it,
 * so no receive gives it, and these lines are how the session first learns of
 * it; the listener's first start prints again each notice whose receipt the
 * session has not acked (#523). The same session given back keeps its listener's cursor, which may be
 * before it, and then the listener prints it too: `cursorKept` says which.
 */
export function waitingLines(mail: SessionAnswer["mail"], cursorKept: number): readonly string[] {
  const lines = [...deliveryLines(mail, cursorKept), ...returnedLines(mail, cursorKept)];
  return lines.length === 0 ? ["No mail is waiting."] : lines;
}

function deliveryLines(mail: SessionAnswer["mail"], cursorKept: number): readonly string[] {
  const waiting = mail.notices.length;
  const last = mail.notices.at(-1);
  if (last === undefined) return [];
  const them = waiting === 1 ? "it" : "them";
  const listener =
    cursorKept >= last.cursor
      ? waiting === 1
        ? "so the listener prints it again when it starts while it is not acked"
        : "so the listener prints again when it starts those still not acked"
      : waiting === 1
        ? "and the listener may print it too, since this session's listener had not passed it: handle it once"
        : "and the listener may print some or all of them too, since this session's listener had not passed them all: handle each once";
  return [
    `${waiting} ${waiting === 1 ? "delivery is" : "deliveries are"} waiting${mail.more ? ", and more after them" : ""}. Report-in handed ${them} over, ${listener}; one line each, as the listener prints a notice (<delivery> <message> <cursor>):`,
    ...mail.notices.map(noticeLine),
  ];
}

// The mail this session's position sent that came back, which a server from
// before returns never gives: a count, then one line each as the listener
// prints a return, read with fetch-return and never acked. Enrol and join
// list every return up to the later of `next` and the cursor kept at each
// report-in, reading on past report-in's first page, and keep no cursor for
// them, so the cursor kept may be before some, which the listener then gives
// again.
function returnedLines(mail: SessionAnswer["mail"], cursorKept: number): readonly string[] {
  const returns = mail.returns ?? [];
  const last = returns.at(-1);
  if (last === undefined) return [];
  const count = returns.length;
  const them = count === 1 ? "it" : "them";
  const listener =
    cursorKept >= last.cursor
      ? `the listener will not print ${them} as new mail, though it prints again, as it starts, one it printed before that fetch-return has not fetched`
      : `the listener may print ${count === 1 ? "it" : "some or all of them"} too: read each once`;
  return [
    `${count} ${count === 1 ? "message" : "messages"} this session's position sent ${count === 1 ? "has" : "have"} come back${mail.moreReturns === true ? ", and more after them, which could not be read now: inbox --all lists them" : ""}; ${listener}. Read each with fetch-return, which says why it came back; a return needs no ack, and enrol and join list every return again at each report-in, so one already read needs no second read. One line each, as the listener prints a return:`,
    ...returns.map(returnedLine),
  ];
}
