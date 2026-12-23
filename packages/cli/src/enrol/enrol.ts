import { randomBytes } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { type ReportedInAnswer, reportedInAnswer, Secret, type TopologyName } from "@politburo/core";
import type { z } from "zod";
import { type Options, parseOptions, SERVER_OPTIONS } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import { ENV, type Server, serverFrom, stateHome } from "../configuration/configuration.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { type CallFailure, failCall, failUsage } from "../failure/failure.ts";
import { POSITION_RETIRED, sessionCommand } from "../hook/standing-instructions.ts";
import { type Io, utf8Text } from "../io/io.ts";
import { noticeLine } from "../notice/notice.ts";
import { REPORT_IN_SENTENCES } from "../refusal/refusal.ts";
import { keepBindingClaim } from "../state/kept-binding.ts";
import { CHARTER_FORMAT, readKeptCharters, writeCharters } from "../state/kept-charter.ts";
import { isFileSystemError, keepStopTold, readStop, stopFile } from "../state/kept-heartbeat.ts";
import { forgetReportIn, type ReportInCommand, reportInCommandId } from "../state/kept-report-in.ts";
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
import { visibleBody, visibleJson, visibleLine } from "../visible/visible.ts";

const OPTIONS = SERVER_OPTIONS;

/** The options the command parses, which its help is made from. */
export const ENROL_OPTIONS: Options = OPTIONS;

// `politburo enrol`: redeems an enrolment code at report-in and keeps what
// the session needs for every later command, and its charters beside it. The code comes from the
// environment or standard input, never an argument, which other processes
// can read. A second enrol for the same position replaces its state.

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

export async function enrol(io: Io, args: readonly string[]): Promise<ExitCode> {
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

  const redeemed = await redeem(io, { server: server.value, code, json });
  if (redeemed.kind === "ended") return redeemed.exit;
  const { answer, state, file, claim } = redeemed;
  // In the command's output, so the tool-use hook after the agent's own call finds it: with --json, as
  // JSON on standard error beside any warning, since standard output holds the answer alone.
  if (claim !== undefined) {
    if (json) io.stderr(`${JSON.stringify({ bindingClaim: claim })}\n`);
    else io.stdout(`${claimLine(claim, { cli: io.cli, position: state.position })}\n`);
  }
  io.stdout(json ? `${visibleJson(withoutTokens(answer))}\n` : describe(io.cli, answer, state, file));
  return EXIT.ok;
}

/** How a report-in ended: the session enrolled and kept, or the exit code a failure already told. */
export type Redeemed =
  | {
      readonly kind: "enrolled";
      readonly answer: SessionAnswer;
      readonly state: SessionState;
      readonly home: string;
      readonly file: string;
      /** Whether this home had reported in with this credential before, so the answer is that report-in's session again. */
      readonly earlier: boolean;
      /** The claim that lets the tool-use hook bind the state to the session that ran the command, when it was kept. */
      readonly claim?: string;
    }
  | { readonly kind: "ended"; readonly exit: ExitCode };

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
 * Takes away the state, and every file kept beside it, of each session kept in this workspace
 * that was told its position is retired, once a report-in sent
 * again after a retired replay kept a new session. No session can hold a
 * retired position again, and the new state beside them would leave the
 * tool-use line's shell test finding several, so the CLI would start after
 * every tool call, and the old stop would be told to the new session's hooks.
 * The state goes last, so a run that stops part way finds it again. A file
 * that cannot be taken away is said, as a stop not removed is.
 */
async function dropRetired(
  io: Io,
  given: { readonly home: string; readonly keeping: SessionState; readonly json: boolean },
): Promise<void> {
  const { home, keeping, json } = given;
  const folder = workspaceFolder(home, keeping.workspace);
  const names = await readdir(folder);
  for (const name of names) {
    // A file of another kind kept here does not read as a state, so it is passed over.
    const position = name.replace(/\.json$/, "");
    const kept = await readStateAt(home, { workspace: keeping.workspace, position });
    // A position whose session was told it retired is retired for good, whichever server keeps it; the state just
    // kept has no such stop, since report-in took any earlier one away.
    if (!kept.ok || (await readStop(home, kept.value))?.code !== POSITION_RETIRED) continue;
    const file = stateFile(home, kept.value);
    try {
      // Every file kept beside a state is named after its position and a dot, which no position id holds.
      for (const beside of names) {
        if (beside.startsWith(`${position}.`) && beside !== name) await rm(join(folder, beside), { force: true });
      }
      await rm(file, { force: true });
    } catch (error) {
      if (!isFileSystemError(error)) throw error;
      io.stderr(
        json
          ? `${JSON.stringify({ warning: { code: "retired_not_removed", reason: errorCode(error) } })}\n`
          : `politburo: a retired session's state could not be removed from ${file} (${errorCode(error)}). Remove it and its stop, or every tool call starts the CLI.\n`,
      );
    }
  }
}

/** Forgets the report-in's id, or says it could not and ends: an id kept would replay what it was forgotten for. */
async function forgetting(
  io: Io,
  given: {
    readonly home: string;
    readonly server: Server;
    readonly code: Secret<string>;
    readonly json: boolean;
    readonly sameAgain: string;
  },
): Promise<Redeemed | undefined> {
  const { home, server, code, json, sameAgain } = given;
  try {
    await forgetReportIn(home, { server, code });
    return undefined;
  } catch (error) {
    const reason = errorCode(error);
    io.stderr(
      json
        ? `${JSON.stringify({ error: { code: "state_not_kept", reason } })}\n`
        : `politburo: the report-in's command id could not be forgotten in ${home} (${reason}), so the same answer would come back. Make the folder writable and ${sameAgain}.\n`,
    );
    return ended(EXIT.fault);
  }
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
 * command id kept for its credential in the home, forgotten only when the
 * server refuses.
 */
export async function redeem(
  io: Io,
  given: {
    readonly server: Server;
    readonly code: Secret<string>;
    readonly json: boolean;
    readonly topology?: TopologyName;
    readonly again?: "enrol" | "join";
  },
): Promise<Redeemed> {
  return await redeemOnce(io, given, "first");
}

// Once a replay of a retired session has been sent again, `retried` says so,
// for the ending that follows from the second answer.
async function redeemOnce(
  io: Io,
  given: Parameters<typeof redeem>[1],
  retried: "first" | "after a retired replay",
): Promise<Redeemed> {
  const { server, code, json, topology: expected, again = "enrol" } = given;
  const home = stateHome({ env: io.env, home: io.home });
  const sameAgain = `run ${again} again with the same ${again === "enrol" ? "code" : "invite"}`;
  let command: ReportInCommand;
  try {
    command = await reportInCommandId(home, { server, code, made: io.newCommandId() });
  } catch (error) {
    const reason = errorCode(error);
    io.stderr(
      json
        ? `${JSON.stringify({ error: { code: "state_not_kept", reason } })}\n`
        : `politburo: the report-in's command id could not be kept in ${home} (${reason}), so nothing was sent. Make the folder writable and ${sameAgain}.\n`,
    );
    return ended(EXIT.fault);
  }
  const result = await callRetrying(
    {
      server,
      operation: "report_in",
      body: { commandId: command.commandId, code: code.reveal() },
      credential: { kind: "none" },
      answer: sessionAnswer,
    },
    io.sleep,
  );
  // A refusal is stored under the id, and would come back to every later
  // report-in with this credential from this home; any other ending keeps
  // it, so a re-run, even after a success, gets the same session back.
  if (result.kind === "refused") await forgetReportIn(home, { server, code });
  // So would a session whose position is retired, by a hand-over or an owner's
  // end of its drain: a role invite would never take the position its
  // topology now has for the role. A replay of one is sent once more under a
  // new id, which a role invite answers with a position of its own and a code,
  // redeemed already, with a refusal; the id kept is new by then, so this asks
  // again once at most (23 Dec 2026, #258).
  if (result.kind === "stop" && result.code === POSITION_RETIRED) {
    const forgot = await forgetting(io, { home, server, code, json, sameAgain });
    if (forgot !== undefined) return forgot;
    if (command.earlier && retried === "first") return await redeemOnce(io, given, "after a retired replay");
  }
  // An enrolment code is used once, so sent again it can only be refused as
  // used, which would tell the person to ask for a new code for a position no
  // code can take: the retired session's stop is what they are told.
  if (result.kind !== "ok") {
    const failure: CallFailure =
      retried === "after a retired replay" && result.kind === "refused" && result.code === "enrolment_code_used"
        ? { kind: "stop", code: POSITION_RETIRED }
        : result;
    return ended(failCall(io, { json, failure, caller: "session", sentences: REPORT_IN_SENTENCES }));
  }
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
  const kept = await readStateAt(home, state.value);
  // Generations count within one server's workspace: state kept from another
  // server is no later session of this one.
  // The charters are compared too: a home whose state is gone or does not read
  // may still keep a later session's charters, which an old code would write
  // over with the replaced session's (23 Dec 2026, #251).
  const keptCharters = await readKeptCharters(home, state.value);
  const later =
    (kept.ok && kept.value.server === state.value.server && kept.value.generation > state.value.generation) ||
    (keptCharters !== undefined &&
      keptCharters.server === state.value.server &&
      keptCharters.workspace === state.value.workspace &&
      keptCharters.position === state.value.position &&
      keptCharters.generation > state.value.generation);
  if (later) {
    // The state may be this replaced session's own, as when a later enrol kept
    // its charters and then failed to keep its state: the hooks read the stop.
    await keepStopTold(io, { home, session: state.value, code: "session_replaced", json });
    return ended(failCall(io, { json, failure: { kind: "stop", code: "session_replaced" }, caller: "session" }));
  }
  // The same session given back, as when enrol runs again to keep its charter:
  // the cursor its listener kept stays: report-in's cursor is past the mail
  // outstanding now, which enrol prints, but the listener's may be before
  // mail it has not yet printed, and moving it on would skip those notices.
  const same = kept.ok && kept.value.server === state.value.server && kept.value.generation === state.value.generation;
  const keeping = same ? { ...state.value, cursor: kept.value.cursor } : state.value;
  let file: string;
  try {
    // The charters first: state written without them would leave a session
    // whose charter command prints nothing, while charters written without
    // the state are a later generation's, which no session prints.
    await writeCharters(home, {
      format: CHARTER_FORMAT,
      server: state.value.server,
      workspace: state.value.workspace,
      position: state.value.position,
      generation: state.value.generation,
      charters: answer.charters.map(({ topology: named, version, text }) => ({ topology: named, version, text })),
    });
    file = await writeState(home, keeping);
  } catch (error) {
    const reason = errorCode(error);
    io.stderr(
      json
        ? `${JSON.stringify({ error: { code: "state_not_kept", reason } })}\n`
        : `politburo: the session reported in, but its state could not be kept in ${home} (${reason}). Make the folder writable and ${sameAgain}: it gives the same session back.\n`,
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
  if (retried === "after a retired replay") await dropRetired(io, { home, keeping, json });
  // The claim the next tool-use hook binds the state with, when the session
  // that runs this command is an agent's and the kit's hooks run: they find
  // its text in this command's output. Without it the state is unbound, every
  // sharing session's, as states were before bindings (22 Dec 2026, #163).
  let claim: string | undefined;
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
  return {
    kind: "enrolled",
    answer,
    state: keeping,
    home,
    file,
    earlier: command.earlier,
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
function describe(cli: string, answer: SessionAnswer, state: SessionState, file: string): string {
  return [
    visibleLine(
      `Enrolled as position ${answer.position} (${answer.key}): role ${answer.role} in team ${answer.team} of topology ${state.topology}, generation ${answer.generation}.`,
    ),
    "",
    ...answer.charters.map((charter) => visibleBody(charter.text)),
    "",
    ...waitingLines(answer.mail, state.cursor),
    `State kept in ${file}.`,
    // Named, so the command still works once another position is kept in the same home.
    `The charter is kept beside it: \`${sessionCommand(cli, "charter", answer.position)}\` prints it again.`,
    "",
  ].join("\n");
}

/**
 * The mail report-in handed over: a count, then one line per delivery in the
 * form the listener prints a notice. A new session's cursor kept is past it,
 * so the listener never prints it, and these lines are how the session learns
 * of it. The same session given back keeps its listener's cursor, which may be
 * before it, and then the listener prints it too: `cursorKept` says which.
 */
export function waitingLines(mail: SessionAnswer["mail"], cursorKept: number): readonly string[] {
  const waiting = mail.notices.length;
  const last = mail.notices.at(-1);
  if (last === undefined) return ["No mail is waiting."];
  const them = waiting === 1 ? "it" : "them";
  const listener =
    cursorKept >= last.cursor
      ? `so the listener will not print ${them}`
      : waiting === 1
        ? "and the listener may print it too, since this session's listener had not passed it: handle it once"
        : "and the listener may print some or all of them too, since this session's listener had not passed them all: handle each once";
  return [
    `${waiting} ${waiting === 1 ? "delivery is" : "deliveries are"} waiting${mail.more ? ", and more after them" : ""}. Report-in handed ${them} over, ${listener}; one line each, as the listener prints a notice (<delivery> <message> <cursor>):`,
    ...mail.notices.map(noticeLine),
  ];
}
