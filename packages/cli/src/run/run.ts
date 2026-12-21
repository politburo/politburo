import { charter } from "../charter/charter.ts";
import { enrol } from "../enrol/enrol.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failUsage } from "../failure/failure.ts";
import { heartbeat } from "../heartbeat/heartbeat.ts";
import { hook } from "../hook/hook.ts";
import { init } from "../init/init.ts";
import type { Io } from "../io/io.ts";
import { join } from "../join/join.ts";
import { ack } from "../mail/ack.ts";
import { inbox } from "../mail/inbox.ts";
import { LISTEN_WAIT_DEFAULT, LISTEN_WAIT_MAX, LISTEN_WAIT_MIN, listen } from "../mail/listen.ts";
import { read } from "../mail/read.ts";
import { send } from "../mail/send.ts";
import { apply } from "../person/apply.ts";
import { issueCode } from "../person/issue-code.ts";
import { bindRole, unbindRole } from "../person/role.ts";
import { positions } from "../positions/positions.ts";
import { status } from "../status/status.ts";

// The command line's dispatch: the first argument names the command, and the
// rest are its options. The entry point gives the process's own streams and
// environment; a test gives its own.

const USAGE: string = `Usage: politburo <command> [options]

Commands:
  join <invite> | join -
            Report in with an invite, as an owner's issue-code prints it,
            keep the session's state and where it joined, and print what
            the session needs: where it joined, its position, the
            listener to arm, the standing instructions and the charter.
            With -, the invite comes from standard input. Any of
            POLITBURO_URL, POLITBURO_WORKSPACE and POLITBURO_TOPOLOGY set
            must name what the invite does. Afterwards a session's
            commands use where it joined for what the environment leaves
            unset.
              --again   Print it all again, without a call.
  enrol     Report in with an enrolment code and keep the session's state.
            The code comes from POLITBURO_ENROLMENT_CODE or standard input.
  send      Send a message from the session, and print its id.
              --to <position> | --to-owners   The recipient.
              --kind direct|inform            Default: direct.
              --body <text> | --body-file <path>
                                              The body; standard input if neither.
              --reference <uri>               A URI the message points at.
  inbox     List the notices after the saved cursor, one line each:
            delivery, message, cursor. Never waits.
              --advance   Keep the cursor after what was listed.
              --all       List from the start instead.
  read <delivery>
            Print a message: kind, sender, reference, then the body.
  ack <delivery>
            Ack receipt; with --finished, --declined or --blocked,
            ack processing instead.
  listen    Wait for mail and print a line for each notice as it arrives:
            delivery, message, cursor. Keeps the cursor after each line,
            so run again it carries on from there. Runs until interrupted.
              --once          Exit after the first notices.
              --wait <ms>     How long each receive may be held, from
                              ${LISTEN_WAIT_MIN} to ${LISTEN_WAIT_MAX}. Default: POLITBURO_LISTEN_WAIT,
                              else ${LISTEN_WAIT_DEFAULT}.
  heartbeat Tell the server the session is alive; prints nothing when
            heard. One call, never made again after a failure.
  charter   Print the charter enrol kept, without a call.
  positions List the positions of the session's topology it may send to,
            and its own, one line each: key, team, role, id,
            generation or unbound, present or not present, when last
            heard from, and may direct, may message (send with
            --kind inform) or this session.
  status    Say, without a call, whether a session is kept here for the
            server and workspace, and for which position. Exits 0 when
            one is, 1 when none is, 2 for a usage error, which includes
            no server configured.
  hook session-start, hook tool-use
            The session kit's hooks, for a project's Claude Code settings.
            session-start prints the charter kept, the standing
            instructions and the listener to arm, or how to report in;
            tool-use starts a heartbeat at most once a minute, detached,
            and tells the agent once when one learned the session was
            replaced. Both do nothing when POLITBURO_URL is unset and
            no session joined here, and end with 0 whatever goes wrong,
            but tool-use telling of a stop, with 2, as Claude Code reads
            a hook's exit.
  init      Print the settings that run the session kit's hooks in this
            repository's sessions, through the published CLI with npx,
            and with --write write them to .claude/settings.json at the
            repository's top, to review and commit. Each hook starts
            nothing unless the state folder holds sessions. A file with
            hooks for SessionStart or PostToolUse is refused, never merged
            into; its other settings are kept.
              --write              Write the file instead of printing it.
              --cli-version <v>    The CLI version the hooks run.
                                   Default: this CLI's own, which run
                                   from source is none: then give it.

A person's commands, with the owner token from POLITBURO_OWNER_TOKEN or
standard input:
  apply <file>
            Apply a topology file, YAML or JSON, to the topology it names,
            and print the version and a line per position: id, key.
              --base-version <n>   The version it replaces. Default: 0.
              --fresh              Send a new command id, for a re-run
                                   after a refusal whose cause is put
                                   right. Without it the id is made from
                                   the file and the base, so a re-run of
                                   the same file is a retry.
  issue-code <position>
            Issue an enrolment code for a position, and print the prompt
            to paste into the session that is to staff it, with its
            invite; the code's expiry goes to standard error. With --json,
            the answer with the code and the invite, and no prompt.
              --cli-version <v>    The CLI version the prompt's npx line
                                   names. Default: this CLI's own, which
                                   run from source is none: then give it.
              --topology <name>    Default: POLITBURO_TOPOLOGY.
              --command-id <id>    Run again with the same id, it prints
                                   the same code and invite. Default: a new id, and
                                   a new code, each run.
  issue-code --team <team> --role <role> [--uses <n>]
            Issue a role invite instead: one invite that each of up to n
            sessions joins with, each taking a free position of the role
            in the team (default 1, at most the role's positions there).
            Takes the options above but a position.
  bind-role, unbind-role
            Bind a person to a role in a topology, or unbind them.
              --person <id>        Their workspace user id.
              --role owner         Default: owner, the one role so far.
              --topology <name>    Default: POLITBURO_TOPOLOGY.
  positions --as-person
            List every position of a topology, one line each, as a
            session's positions does but without how it may address it.
              --topology <name>    Default: POLITBURO_TOPOLOGY.
  send, inbox, read, ack --as-person
            Act on the person's own mailbox instead of a session's.
              --topology <name>    Default: POLITBURO_TOPOLOGY.
              --after <cursor>     inbox lists after it. Default: 0.
                                   The cursor to pass next goes to
                                   standard error; nothing is kept.
            With the token on standard input, send's body comes from
            --body or --body-file.

  version   Print the CLI's version.
  help      Print this text.

Options for a command that calls the server:
  --url <base>        The server's base URL. Default: POLITBURO_URL.
  --workspace <id>    The workspace. Default: POLITBURO_WORKSPACE.
  --json              Print JSON for scripts instead of lines for people.

Options for send, inbox, read, ack, listen, heartbeat, charter and status
as a session:
  --position <id>     Which enrolled position to act as, when a workspace
                      has several. Default: POLITBURO_POSITION. An owner
                      token in the environment changes nothing without
                      --as-person.

State is kept in POLITBURO_HOME, else ~/.politburo.

Exit codes: 0 done, 1 refused, 2 usage error, 3 this session must stop,
4 a fault or network failure (running the command again is safe, except
send, which may then send the message twice). listen ends with 0 when
interrupted, its cursor kept, and waits out faults and network failures
instead of ending. status ends with 1 when no session is kept, and a
heartbeat that is told to stop ends with 3.
`;

const SERVER_COMMANDS: ReadonlySet<string> = new Set([
  "join",
  "enrol",
  "send",
  "inbox",
  "read",
  "ack",
  "listen",
  "apply",
  "issue-code",
  "bind-role",
  "unbind-role",
  "heartbeat",
  "positions",
]);

/** Whether the command calls the server, and so needs the network as the environment names it. */
export function callsServer(command: string | undefined): boolean {
  return command !== undefined && SERVER_COMMANDS.has(command);
}

/** Whether the command runs until it is stopped, and so ends by itself on a signal, keeping its state first. */
export function endsOnSignal(command: string | undefined): boolean {
  return command === "listen";
}

export async function run(io: Io, version: string): Promise<ExitCode> {
  const [command, ...args] = io.argv;
  switch (command) {
    case "join":
      return join(io, args);
    case "enrol":
      return enrol(io, args);
    case "send":
      return send(io, args);
    case "inbox":
      return inbox(io, args);
    case "read":
      return read(io, args);
    case "ack":
      return ack(io, args);
    case "listen":
      return listen(io, args);
    case "apply":
      return apply(io, args);
    case "issue-code":
      return issueCode(io, args, version);
    case "bind-role":
      return bindRole(io, args);
    case "unbind-role":
      return unbindRole(io, args);
    case "heartbeat":
      return heartbeat(io, args);
    case "charter":
      return charter(io, args);
    case "status":
      return status(io, args);
    case "positions":
      return positions(io, args);
    case "hook":
      return hook(io, args);
    case "init":
      return init(io, args, version);
    case "version":
    case "--version":
      io.stdout(`politburo ${version}\n`);
      return EXIT.ok;
    case "help":
    case "--help":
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
