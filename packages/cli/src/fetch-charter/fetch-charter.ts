import { fetchedCharterAnswer } from "@politburo/core";
import { type Options, parseOptions } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failCall, failUsage } from "../failure/failure.ts";
import type { Io } from "../io/io.ts";
import { openSession, SESSION_OPTIONS } from "../mail/session.ts";
import { REPORT_IN_AGAIN } from "../refusal/refusal.ts";
import { CHARTER_FORMAT, type KeptCharters, readKeptCharters, writeCharters } from "../state/kept-charter.ts";
import { isFileSystemError, keepStopTold } from "../state/kept-heartbeat.ts";
import { errorCode, readState, stateFile } from "../state/state.ts";
import { visibleJson } from "../visible/visible.ts";

const OPTIONS = SESSION_OPTIONS;

/** The options the command parses, which its help is made from. */
export const FETCH_CHARTER_OPTIONS: Options = OPTIONS;

// `politburo fetch-charter`: asks the server for the session's charter at the
// topology version its position is at now, keeps it beside the session's
// state in place of the one enrol kept, and prints it as `charter` does. The
// server records the handover, so it knows which charter the session holds.
//
// Each run sends a new command id. Losing an answer costs nothing a second
// run does not give back: the server hands the charter over again, at the
// version its position is then at.

export async function fetchCharter(io: Io, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptions(args, OPTIONS);
  const json = options.ok ? options.value.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const session = await openSession(io, options.value);
  if (!session.ok) return failUsage(io, { json, message: session.error.message });
  const { server, home, state, credential } = session.value;

  const result = await callRetrying(
    {
      server,
      operation: "fetch_charter",
      body: { commandId: io.newCommandId() },
      credential,
      answer: fetchedCharterAnswer,
    },
    io.sleep,
  );
  if (result.kind !== "ok") {
    if (result.kind === "stop") await keepStopTold(io, { home, session: state, code: result.code, json });
    return failCall(io, { json, failure: result, caller: "session" });
  }

  const kept: KeptCharters = {
    format: CHARTER_FORMAT,
    server: state.server,
    workspace: state.workspace,
    position: state.position,
    generation: state.generation,
    charters: result.value.charters.map(({ topology, version, text }) => ({ topology, version, text })),
  };
  // The state may have been replaced by a later enrol while the call ran: a
  // charter kept for this session then belongs to no session, which no
  // command prints, but keeping it over the later session's would.
  const now = await readState(stateFile(home, state));
  if (!now.ok) {
    // Enrol and join put a state in place by renaming, never leaving a gap,
    // so a state gone was taken away, not replaced: what was fetched is still
    // this session's, and the server has recorded its handover, so it is
    // printed, as when its file cannot be written.
    io.stdout(printed(kept, result.value.version, json));
    io.stderr(
      json
        ? `${JSON.stringify({ error: { code: "state_not_kept", reason: now.error.code } })}\n`
        : `politburo: the charter was fetched and is printed above, but this session's state can no longer be read (${now.error.code}), so it was not kept: to keep it, ${REPORT_IN_AGAIN}.\n`,
    );
    return EXIT.fault;
  }
  // Enrol writes the charter before the state, so between the two the
  // charter file can name the later session while the state still names
  // this one; and a slower run of this command can hold an older version
  // than one a later run kept. Either is left as it is. Generations count
  // within one server's workspace, as enrol counts them: a charter kept for
  // another server is no later session of this one, and is replaced.
  // A file of another position, copied in, or of another workspace is no
  // session of this one either, and is replaced, as `charter` advises.
  const before = await readKeptCharters(home, state);
  const ours =
    before !== undefined &&
    before.server === state.server &&
    before.workspace === state.workspace &&
    before.position === state.position;
  const later = ours && before.generation > state.generation;
  if (later || now.value.generation !== state.generation || now.value.server !== state.server) {
    io.stderr(
      json
        ? `${JSON.stringify({ error: { code: "state_replaced" } })}\n`
        : "politburo: the charter was fetched, but this session's state was replaced while the call ran, so it was not kept: run the command again as the session now kept.\n",
    );
    return EXIT.fault;
  }
  if (ours && before.generation === state.generation && newerThan(before, kept)) {
    // A later run kept the version the server last handed over: that one stands, and is what is printed.
    io.stdout(printed(before, latestVersion(before), json));
    return EXIT.ok;
  }
  try {
    await writeCharters(home, kept);
  } catch (error) {
    // Only a refusal of the file system is a charter not kept; anything else is a bug.
    if (!isFileSystemError(error)) throw error;
    const reason = errorCode(error);
    // The server has recorded the handover, so the charter is printed all the same, for the agent to read now.
    io.stdout(printed(kept, result.value.version, json));
    io.stderr(
      json
        ? `${JSON.stringify({ error: { code: "charter_not_kept", reason } })}\n`
        : `politburo: the charter was fetched and is printed above, but it could not be kept in ${home} (${reason}). Make the folder writable and run the command again.\n`,
    );
    return EXIT.fault;
  }
  io.stdout(printed(kept, result.value.version, json));
  return EXIT.ok;
}

// What is printed of the charters: their text, or for a script the session, the version and the charters.
function printed(charters: KeptCharters, version: number, json: boolean): string {
  const { format: _format, ...answer } = charters;
  return json ? `${visibleJson({ ...answer, version })}\n` : textOf(charters);
}

// Whether the charters kept hold a later version, of a topology fetched, than the ones fetched.
function newerThan(kept: KeptCharters, fetched: KeptCharters): boolean {
  return fetched.charters.some((each) =>
    kept.charters.some((other) => other.topology === each.topology && other.version > each.version),
  );
}

function latestVersion(kept: KeptCharters): number {
  return Math.max(...kept.charters.map((each) => each.version));
}

// Each charter's text, as the server gave it, ending with a newline, and a blank line between two.
function textOf(kept: KeptCharters): string {
  return kept.charters.map((each) => (each.text.endsWith("\n") ? each.text : `${each.text}\n`)).join("\n");
}
