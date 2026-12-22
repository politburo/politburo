import { fetchedCharterAnswer } from "@politburo/core";
import { type Credential, callRetrying } from "../client/client.ts";
import type { Server } from "../configuration/configuration.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failCall } from "../failure/failure.ts";
import type { Io } from "../io/io.ts";
import { REPORT_IN_AGAIN } from "../refusal/refusal.ts";
import {
  CHARTER_FORMAT,
  clearCharterDue,
  type KeptCharters,
  markCharterDue,
  readKeptCharters,
  writeCharters,
} from "../state/kept-charter.ts";
import { isFileSystemError, keepStopTold } from "../state/kept-heartbeat.ts";
import { errorCode, readState, type SessionState, stateFile } from "../state/state.ts";

// Fetching a session's charter and keeping it, for `fetch-charter` and for
// `listen` when it is told the charter changed. It is a folder of its own so
// that `listen`, in `mail`, and `fetch-charter`, which opens a session through
// `mail`, do not import each other.

/** The parts of an open session that fetching its charter reads. */
export type ChartedSession = {
  readonly server: Server;
  readonly home: string;
  readonly state: SessionState;
  readonly credential: Credential;
};

/**
 * How fetching a charter ended: the exit code, and the charters to print
 * when there are any, which there are whenever the server handed them over,
 * kept or not. Every other word is on standard error already.
 */
export type ObtainedCharter =
  | { readonly exit: ExitCode; readonly charters: KeptCharters; readonly version: number }
  | { readonly exit: ExitCode; readonly charters?: undefined };

/**
 * Asks the server for the session's charter and keeps it beside the state,
 * as `fetch-charter` does, writing what went wrong to standard error and
 * printing nothing on standard output: `listen` uses it when it is told the
 * charter changed, and prints a line of its own.
 */
export async function obtainCharter(
  io: Io,
  given: {
    readonly session: ChartedSession;
    readonly json: boolean;
    /** Ends the call early, as `listen`'s interrupt does its receive. */
    readonly signal?: AbortSignal;
  },
): Promise<ObtainedCharter> {
  const { session, json, signal } = given;
  const { server, home, state, credential } = session;

  // Kept before the call, so a run cut off once the server has recorded the
  // handover leaves word that the charter is still due. A folder that cannot
  // take it cannot take the charter either, which is said once it fails.
  await markCharterDue(home, state).catch((error: unknown) => {
    if (!isFileSystemError(error)) throw error;
  });
  const result = await callRetrying(
    {
      server,
      operation: "fetch_charter",
      body: { commandId: io.newCommandId() },
      credential,
      answer: fetchedCharterAnswer,
      ...(signal === undefined ? {} : { signal }),
    },
    io.sleep,
  );
  if (result.kind !== "ok") {
    if (result.kind === "stop") await keepStopTold(io, { home, session: state, code: result.code, json });
    return { exit: failCall(io, { json, failure: result, caller: "session" }) };
  }

  const kept: KeptCharters = {
    format: CHARTER_FORMAT,
    server: state.server,
    workspace: state.workspace,
    position: state.position,
    generation: state.generation,
    charters: result.value.charters.map(({ topology, version, text }) => ({ topology, version, text })),
  };
  const { version } = result.value;
  // The state may have been replaced by a later enrol while the call ran: a
  // charter kept for this session then belongs to no session, which no
  // command prints, but keeping it over the later session's would.
  const now = await readState(stateFile(home, state));
  if (!now.ok) {
    // Enrol and join put a state in place by renaming, never leaving a gap,
    // so a state gone was taken away, not replaced: what was fetched is still
    // this session's, and the server has recorded its handover, so it is
    // printed, as when its file cannot be written.
    io.stderr(
      json
        ? `${JSON.stringify({ error: { code: "state_not_kept", reason: now.error.code } })}\n`
        : `politburo: the charter was fetched and is printed, but this session's state can no longer be read (${now.error.code}), so it was not kept: to keep it, ${REPORT_IN_AGAIN}.\n`,
    );
    return { exit: EXIT.fault, charters: kept, version };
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
    return { exit: EXIT.fault };
  }
  if (ours && before.generation === state.generation && newerThan(before, kept)) {
    // A later run kept the version the server last handed over: that one stands, and is what is printed.
    await clearCharterDue(home, state);
    return { exit: EXIT.ok, charters: before, version: latestVersion(before) };
  }
  try {
    await writeCharters(home, kept);
  } catch (error) {
    // Only a refusal of the file system is a charter not kept; anything else is a bug.
    if (!isFileSystemError(error)) throw error;
    const reason = errorCode(error);
    // The server has recorded the handover, so the charter is printed all the same, for the agent to read now.
    io.stderr(
      json
        ? `${JSON.stringify({ error: { code: "charter_not_kept", reason } })}\n`
        : `politburo: the charter was fetched and is printed, but it could not be kept in ${home} (${reason}). Make the folder writable and run the command again.\n`,
    );
    return { exit: EXIT.fault, charters: kept, version };
  }
  await clearCharterDue(home, state);
  return { exit: EXIT.ok, charters: kept, version };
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
