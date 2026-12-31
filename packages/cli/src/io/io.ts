import type { Secret } from "@politburo/core";
import type { Machine } from "../machine/machine.ts";

/** How a `print` ended: written, or not, with the reason the system gave, such as `EPIPE`. */
export type Printed = "written" | { readonly unwritten: string };
/**
 * The reason `Io.interrupt` aborts with when the process that started this one
 * again for a proxy has ended (#264). Nobody asked `listen` to stop, so it
 * promises no time to be armed again, and the next hook tells the session
 * that its listener is gone.
 */
export const STARTER_GONE = "starter_gone";
/**
 * The reason `Io.interrupt` aborts with in `listen` when a line it wrote to
 * standard error was lost (#293). Nobody asked it to stop either, and whoever
 * read it may be gone, so it is told as {@link STARTER_GONE} is.
 */
export const STDERR_LOST = "stderr_lost";

/**
 * What a command that calls the server is given: everything but the plain
 * `stdout`, so it prints through `print` and learns when its output closed
 * after the server took the command, which it then tells on standard error
 * and ends with its own code instead of Node's 1, the code of a refusal
 * (#285). `run` gives it to every command its list marks as calling the
 * server, so the compiler refuses a plain `stdout` in any of them.
 */
export type PrintingIo = Omit<Io, "stdout">;

/**
 * What a command reads and writes outside itself, given by the entry point
 * from the process and by a test from its own values, so the commands run
 * in-process in tests with no global touched.
 */
export type Io = {
  readonly openBrowser?: (link: Secret<string>) => Promise<boolean>;
  /** The arguments after the program's own: the command and its options. */
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Reads standard input to its end, as bytes, so a message body is not changed on the way. Called only when a command needs it. */
  readonly stdin: () => Promise<Uint8Array>;
  /** Whether standard input is a terminal, which a person would have to end by hand. */
  readonly stdinIsTerminal: boolean;
  /**
   * Asks a person at the terminal one question, on standard error, and gives
   * the line they answer, or `undefined` when standard input ends or they
   * interrupt first. Only a command that must be confirmed calls it, and only
   * while `stdinIsTerminal`; where it is absent, as in a test that gives none
   * or where standard error, which shows the question, is no terminal, the
   * command takes the terminal for one it cannot ask.
   */
  readonly ask?: (question: string) => Promise<string | undefined>;
  /**
   * Writes to standard output and returns at once. A command that also prints
   * through `print` must write nothing here: the entry point listens for the
   * stream's errors from the first `print` on, so text lost here would then be
   * lost without a word (#239).
   */
  readonly stdout: (text: string) => void;
  /**
   * Writes to standard output and settles once the text has left the process,
   * or with why it could not, such as `EPIPE` when the reader has gone or
   * `ENOSPC` on a full disk. `listen` keeps a notice's cursor only after this,
   * so a crash cannot keep the cursor of a line still waiting in the process's
   * own buffer. A command that prints through it writes nothing through
   * `stdout`, as `stdout` says.
   */
  readonly print: (text: string) => Promise<Printed>;
  readonly stderr: (text: string) => void;
  /** The user's home folder, under which the state folder sits unless `POLITBURO_HOME` moves it. */
  readonly home: string;
  /** The folder the command was started in, from which `init` finds the repository it writes into. */
  readonly cwd: string;
  /**
   * Tests can stop `init` after it checks this folder. Use the real path of
   * `cwd` or an ancestor and build `cwd` from that same path. The search
   * compares strings, so a symlink alias or an extra trailing slash can
   * let it walk past the fixture.
   */
  readonly repositorySearchRoot?: string;
  /**
   * Waits between attempts of one call, and between `listen`'s receives after
   * a failure; it ends early on an interrupt. A test passes one that does not
   * wait.
   */
  readonly sleep: (milliseconds: number) => Promise<void>;
  /** The time, in milliseconds since the epoch, for `listen` to tell a held answer from an instant one and a mailbox token's end. */
  readonly now: () => number;
  /**
   * Aborts when the process is asked to stop (an interrupt or a termination
   * signal), or, in a process the CLI started again for a proxy, when the
   * process that started it ends, so `listen` ends cleanly, with its cursor
   * kept, instead of being killed in the middle of a write. The second aborts
   * with {@link STARTER_GONE} as its reason. In `listen` it also aborts, with
   * {@link STDERR_LOST}, when a line written to standard error was lost.
   */
  readonly interrupt: AbortSignal;
  /**
   * Makes a command id for one changing call: a random UUID from the entry
   * point, so two invocations never share one. A command makes it once and
   * keeps it across that invocation's retries.
   */
  readonly newCommandId: () => string;
  /**
   * The shell words that run this CLI, for a hook to print in the commands it
   * tells the agent to run: `node <path of main.ts>` from the entry point,
   * quoted for a POSIX shell, since the CLI runs from source and need not be
   * on the agent's `PATH`.
   */
  readonly cli: string;
  /**
   * Starts this CLI again with `argv`, as a process of its own, detached from
   * this one and with its output discarded, and returns at once without
   * waiting for it: `not_started` when the process could not be made. The
   * tool-use hook starts the heartbeat this way, so a tool call never waits
   * on the network. A test passes one that records what would be started.
   */
  readonly startDetached: (argv: readonly string[]) => "started" | "not_started";
  /** The machine this CLI runs on: `listen` names its process in its promise, and the hooks ask whether it still runs. */
  readonly machine: Machine;
};

/**
 * Reads bytes as UTF-8 text exactly: a byte order mark is kept, and bytes
 * that are not UTF-8 give `undefined` rather than U+FFFD in their place.
 */
export function utf8Text(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    if (error instanceof TypeError) return undefined;
    throw error;
  }
}
