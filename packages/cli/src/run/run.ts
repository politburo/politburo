import { enrol } from "../enrol/enrol.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failUsage } from "../failure/failure.ts";
import type { Io } from "../io/io.ts";
import { ack } from "../mail/ack.ts";
import { inbox } from "../mail/inbox.ts";
import { read } from "../mail/read.ts";
import { send } from "../mail/send.ts";

// The command line's dispatch: the first argument names the command, and the
// rest are its options. The entry point gives the process's own streams and
// environment; a test gives its own.

const USAGE = `Usage: politburo <command> [options]

Commands:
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
  version   Print the CLI's version.
  help      Print this text.

Options for a command that calls the server:
  --url <base>        The server's base URL. Default: POLITBURO_URL.
  --workspace <id>    The workspace. Default: POLITBURO_WORKSPACE.
  --json              Print JSON for scripts instead of lines for people.

Options for send, inbox, read and ack:
  --position <id>     Which enrolled position to act as, when a workspace
                      has several. Default: POLITBURO_POSITION.

State is kept in POLITBURO_HOME, else ~/.politburo.

Exit codes: 0 done, 1 refused, 2 usage error, 3 this session must stop,
4 a fault or network failure (running the command again is safe, except
send, which may then send the message twice).
`;

const SERVER_COMMANDS: ReadonlySet<string> = new Set(["enrol", "send", "inbox", "read", "ack"]);

/** Whether the command calls the server, and so needs the network as the environment names it. */
export function callsServer(command: string | undefined): boolean {
  return command !== undefined && SERVER_COMMANDS.has(command);
}

export async function run(io: Io, version: string): Promise<ExitCode> {
  const [command, ...args] = io.argv;
  switch (command) {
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
