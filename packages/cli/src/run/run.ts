import { enrol } from "../enrol/enrol.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failUsage } from "../failure/failure.ts";
import type { Io } from "../io/io.ts";

// The command line's dispatch: the first argument names the command, and the
// rest are its options. The entry point gives the process's own streams and
// environment; a test gives its own.

const USAGE = `Usage: politburo <command> [options]

Commands:
  enrol     Report in with an enrolment code and keep the session's state.
            The code comes from POLITBURO_ENROLMENT_CODE or standard input.
  version   Print the CLI's version.
  help      Print this text.

Options for a command that calls the server:
  --url <base>        The server's base URL. Default: POLITBURO_URL.
  --workspace <id>    The workspace. Default: POLITBURO_WORKSPACE.
  --json              Print JSON for scripts instead of lines for people.

State is kept in POLITBURO_HOME, else ~/.politburo.

Exit codes: 0 done, 1 refused, 2 usage error, 3 this session must stop,
4 a fault or network failure (running the command again is safe).
`;

/** Whether the command calls the server, and so needs the network as the environment names it. */
export function callsServer(command: string | undefined): boolean {
  return command === "enrol";
}

export async function run(io: Io, version: string): Promise<ExitCode> {
  const [command, ...args] = io.argv;
  switch (command) {
    case "enrol":
      return enrol(io, args);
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
