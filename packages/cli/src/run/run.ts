import { type Options, parseOptionsAndMaybeOne } from "../arguments/arguments.ts";
import { CHARTER_OPTIONS, charter } from "../charter/charter.ts";
import { ENROL_OPTIONS, enrol } from "../enrol/enrol.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failUsage } from "../failure/failure.ts";
import { FETCH_CHARTER_OPTIONS, fetchCharter } from "../fetch-charter/fetch-charter.ts";
import { HAND_OVER_OPTIONS, handOver } from "../hand-over/hand-over.ts";
import { HEARTBEAT_OPTIONS, heartbeat } from "../heartbeat/heartbeat.ts";
import { HOOK_OPTIONS, hook } from "../hook/hook.ts";
import { INIT_OPTIONS, init } from "../init/init.ts";
import type { Io, PrintingIo } from "../io/io.ts";
import { JOIN_OPTIONS, join } from "../join/join.ts";
import { ACK_OPTIONS, ack } from "../mail/ack.ts";
import { FETCH_RETURN_OPTIONS, fetchReturn } from "../mail/fetch-return.ts";
import { INBOX_OPTIONS, inbox } from "../mail/inbox.ts";
import { LISTEN_OPTIONS, listen } from "../mail/listen.ts";
import { READ_OPTIONS, read } from "../mail/read.ts";
import { SEND_OPTIONS, send } from "../mail/send.ts";
import { SENT_OPTIONS, sent } from "../mail/sent.ts";
import { SESSION_OPTIONS } from "../mail/session.ts";
import { APPLY_OPTIONS, apply } from "../person/apply.ts";
import { END_DRAIN_OPTIONS, END_SESSION_OPTIONS, endDrain, endSession } from "../person/end-drain.ts";
import { EXPORT_OPTIONS, topology } from "../person/export.ts";
import { ISSUE_CODE_OPTIONS, issueCode } from "../person/issue-code.ts";
import { PERSON_OPTIONS, person } from "../person/people.ts";
import { PLAN_OPTIONS, plan } from "../person/plan.ts";
import { bindRole, ROLE_OPTIONS, unbindRole } from "../person/role.ts";
import {
  REVOKE_INVITE_OPTIONS,
  revokeInvite,
  STANDING_INVITES_OPTIONS,
  standingInvites,
} from "../person/standing-invite.ts";
import { WEB_OPTIONS, web } from "../person/web.ts";
import { WORKSPACE_OPTIONS, workspace } from "../person/workspace.ts";
import { POSITIONS_OPTIONS, positions } from "../positions/positions.ts";
import { STATUS_OPTIONS, status } from "../status/status.ts";
import { addPosition } from "./add-position.ts";
import { commandUsage, ENVIRONMENT, suggestedCommand, USAGE } from "./help.ts";

// The command line's dispatch: the first argument names the command, and the
// rest are its options. The entry point gives the process's own streams and
// environment; a test gives its own.

/**
 * Whether the arguments ask for help, with --help or -h before any `--`.
 * Checked before a command parses its options, so the parser never answers
 * them as an unknown option, and nothing given is repeated.
 */
function asksForHelp(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === "--") return false;
    if (arg === "--help" || arg === "-h") return true;
  }
  return false;
}

/** Whether the command calls the server, and so needs the network as the environment names it. */
export function callsServer(command: string | undefined): boolean {
  const named = command === undefined ? undefined : commandNamed(command);
  return named?.calls === "server";
}

/** Whether the command runs until it is stopped, and so ends by itself on a signal, keeping its state first. */
export function endsOnSignal(command: string | undefined): boolean {
  return command === "listen";
}

/**
 * Who runs a command: a session, which `init` writes an allow rule for, a
 * person, whose commands change the team, the deployment's people or
 * settings and so stay with a harness's classifier or the person, or the
 * harness itself, as a hook.
 */
type Caller = "session" | "person" | "harness";

/**
 * A command: what runs it, the options it parses, from which its help is
 * made, and who runs it. One that calls the server is given no plain
 * `stdout`, so it prints through `print` and can tell an output that closed
 * after the server took the command (#285); the mark is the one list of which commands call the
 * server, which the entry point also reads to look for a proxy.
 */
export type Command =
  | {
      readonly calls: "server";
      readonly run: (io: PrintingIo, args: readonly string[], version: string) => Promise<ExitCode>;
      readonly options: Options;
      readonly caller: Caller;
    }
  | {
      readonly calls: "nothing";
      readonly run: (io: Io, args: readonly string[], version: string) => Promise<ExitCode>;
      readonly options: Options;
      readonly caller: Caller;
    };

const COMMANDS: { readonly [command: string]: Command } = {
  join: { calls: "server", run: join, options: JOIN_OPTIONS, caller: "session" },
  enrol: { calls: "server", run: enrol, options: ENROL_OPTIONS, caller: "session" },
  send: { calls: "server", run: send, options: SEND_OPTIONS, caller: "session" },
  inbox: { calls: "server", run: inbox, options: INBOX_OPTIONS, caller: "session" },
  read: { calls: "server", run: read, options: READ_OPTIONS, caller: "session" },
  "fetch-return": { calls: "server", run: fetchReturn, options: FETCH_RETURN_OPTIONS, caller: "session" },
  sent: { calls: "server", run: sent, options: SENT_OPTIONS, caller: "session" },
  ack: { calls: "server", run: ack, options: ACK_OPTIONS, caller: "session" },
  listen: { calls: "server", run: listen, options: LISTEN_OPTIONS, caller: "session" },
  apply: { calls: "server", run: apply, options: APPLY_OPTIONS, caller: "person" },
  plan: { calls: "server", run: plan, options: PLAN_OPTIONS, caller: "person" },
  topology: { calls: "server", run: topology, options: EXPORT_OPTIONS, caller: "person" },
  "issue-code": { calls: "server", run: issueCode, options: ISSUE_CODE_OPTIONS, caller: "person" },
  "bind-role": { calls: "server", run: bindRole, options: ROLE_OPTIONS, caller: "person" },
  "unbind-role": { calls: "server", run: unbindRole, options: ROLE_OPTIONS, caller: "person" },
  person: { calls: "server", run: person, options: PERSON_OPTIONS, caller: "person" },
  heartbeat: { calls: "server", run: heartbeat, options: HEARTBEAT_OPTIONS, caller: "session" },
  charter: { calls: "nothing", run: charter, options: CHARTER_OPTIONS, caller: "session" },
  "fetch-charter": { calls: "server", run: fetchCharter, options: FETCH_CHARTER_OPTIONS, caller: "session" },
  status: { calls: "nothing", run: status, options: STATUS_OPTIONS, caller: "session" },
  positions: { calls: "server", run: positions, options: POSITIONS_OPTIONS, caller: "session" },
  "hand-over": { calls: "server", run: handOver, options: HAND_OVER_OPTIONS, caller: "session" },
  "end-drain": { calls: "server", run: endDrain, options: END_DRAIN_OPTIONS, caller: "person" },
  "end-session": { calls: "server", run: endSession, options: END_SESSION_OPTIONS, caller: "person" },
  "standing-invites": {
    calls: "server",
    run: standingInvites,
    options: STANDING_INVITES_OPTIONS,
    caller: "person",
  },
  "revoke-invite": { calls: "server", run: revokeInvite, options: REVOKE_INVITE_OPTIONS, caller: "person" },
  web: { calls: "server", run: web, options: WEB_OPTIONS, caller: "person" },
  workspace: { calls: "server", run: workspace, options: WORKSPACE_OPTIONS, caller: "person" },
  hook: { calls: "nothing", run: hook, options: HOOK_OPTIONS, caller: "harness" },
  // init writes an allow rule for each session command, and names the person's it never allows, so it is given both from this table.
  init: {
    calls: "nothing",
    run: (io, args, version) =>
      init(io, args, version, { session: sessionCommandNames(), person: personCommandNames() }),
    options: INIT_OPTIONS,
    caller: "person",
  },
};

/** The names of the commands the dispatch runs, so the help tests can check they cover every one. */
export function commandNames(): readonly string[] {
  return Object.keys(COMMANDS);
}

/** The commands that call the server, in the table's order: those a test of what is printed of a server's text walks (#130). */
export function serverCommandNames(): readonly string[] {
  return Object.entries(COMMANDS).flatMap(([name, command]) => (command.calls === "server" ? [name] : []));
}

/** Whether a command parses `option`, as its help says. */
export function takesOption(command: string, option: string): boolean {
  return Object.hasOwn(optionsOf(command), option);
}

/** The commands a session runs, in the table's order: those `init` writes an allow rule for. */
export function sessionCommandNames(): readonly string[] {
  return Object.entries(COMMANDS).flatMap(([name, command]) => (command.caller === "session" ? [name] : []));
}

/** The commands a person runs, in the table's order: those `init` says its rules never allow. */
export function personCommandNames(): readonly string[] {
  return Object.entries(COMMANDS).flatMap(([name, command]) => (command.caller === "person" ? [name] : []));
}

/** The command a name runs, looked up through `Object.hasOwn`, since the name comes from the command line. */
function commandNamed(name: string): Command | undefined {
  return Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
}

/** Options for shared usage text. Topic selection for `help` is handled separately. */
function optionsOf(command: string): Options {
  return command === "help" ? SESSION_OPTIONS : (commandNamed(command)?.options ?? {});
}

export async function run(io: Io, version: string): Promise<ExitCode> {
  const [command, ...args] = io.argv;
  const help = command !== undefined && asksForHelp(args) ? commandUsage(command, optionsOf(command)) : undefined;
  if (help !== undefined) {
    io.stdout(help);
    return EXIT.ok;
  }
  const named = command === undefined ? undefined : commandNamed(command);
  if (named !== undefined) return named.run(io, args, version);
  switch (command) {
    case "version":
    case "--version":
      io.stdout(`politburo ${version}\n`);
      return EXIT.ok;
    case "help": {
      const topic = parseOptionsAndMaybeOne({ args, options: SESSION_OPTIONS, what: "a help topic" });
      if (topic.ok) {
        const name = topic.value.argument;
        if (name === "add-position") {
          io.stdout(await addPosition(io, version, topic.value.values));
          return EXIT.ok;
        }
        const page =
          name === undefined ? USAGE : name === "environment" ? ENVIRONMENT : commandUsage(name, optionsOf(name));
        if (page !== undefined) {
          io.stdout(page);
          return EXIT.ok;
        }
      }
      const suggestion = topic.ok ? suggestedCommand(topic.value.argument) : undefined;
      return failUsage(io, {
        json: false,
        message: suggestion
          ? `Unknown help topic. Did you mean ${suggestion}? Run politburo help ${suggestion}.`
          : "Unknown help topic or options. Run politburo help for commands. Available topics: add-position, environment.",
      });
    }
    case "--help":
    case "-h":
      io.stdout(USAGE);
      return EXIT.ok;
    default:
      io.stderr(USAGE);
      // The command is not repeated: it may be a secret pasted in the wrong place.
      return failUsage(io, {
        json: false,
        message: command === undefined ? "No command given." : "An unknown command.",
      });
  }
}
