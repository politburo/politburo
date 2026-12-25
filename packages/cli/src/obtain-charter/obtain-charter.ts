import { fetchedCharterAnswer } from "@politburo/core";
import { type Credential, call, callRetrying, type DrainDeadline } from "../client/client.ts";
import type { Server } from "../configuration/configuration.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import type { CallFailure } from "../failure/failure.ts";
import type { PrintingIo } from "../io/io.ts";
import { reportInAgainAs } from "../refusal/refusal.ts";
import {
  CHARTER_FORMAT,
  type KeptCharters,
  markCharterDue,
  readKeptCharters,
  writeCharters,
} from "../state/kept-charter.ts";
import { isFileSystemError, keepStopTold } from "../state/kept-heartbeat.ts";
import { errorCode, readStateAt, type SessionState } from "../state/state.ts";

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
 * How fetching a charter ended. `failed` is a call that did not end in a
 * charter, with nothing said of it yet: `fetch-charter` reports it and
 * `listen` backs off from a passing one, as from a failed receive.
 * `obtained` holds the charters to print, which there are whenever the server
 * handed them over, kept or not, and says whether they are the ones fetched or
 * a later version of this session's already kept; `ended` is a run that has
 * nothing to print.
 * Any other word is on standard error already. The file that says a charter
 * is due stays until the caller has printed what it obtained and removes it
 * with `clearCharterDue`, so a line that never reached anyone leaves
 * the charter due.
 */
export type ObtainedCharter =
  | { readonly kind: "failed"; readonly failure: CallFailure }
  | {
      readonly kind: "obtained";
      readonly exit: ExitCode;
      readonly charters: KeptCharters;
      readonly version: number;
      readonly printed: "fetched" | "standing";
      /** Whether the session's state still read once the call had answered: without it no command runs as the session. */
      readonly state: "read" | "unread";
      /** Present when the answer told the session its position drains, which `listen` says even when the charter is not kept. */
      readonly drainTold?: true;
      /** The drain's limit, where the answer that told it gave one. */
      readonly drainDeadline?: DrainDeadline;
    }
  | { readonly kind: "ended"; readonly exit: ExitCode };

/**
 * Asks the server for the session's charter and keeps it beside the state,
 * as `fetch-charter` does, printing nothing on standard output: `listen`
 * uses it when it is told the charter changed, and prints a line of its own.
 */
export async function obtainCharter(
  io: PrintingIo,
  given: {
    readonly session: ChartedSession;
    readonly json: boolean;
    /**
     * `retried` asks again after a passing failure, as a command run once
     * does; `single` asks once, for `listen`, which backs off itself and
     * whose interrupt ends the call, as it does a receive.
     */
    readonly attempts: { readonly kind: "retried" } | { readonly kind: "single"; readonly signal: AbortSignal };
    /**
     * What a state that now holds another session ends: `stop` for `listen`, whose tokens and cursor are the
     * replaced session's and which must not be armed again as it; `run_again` for a command run once, whose
     * next run reads the state now kept, which in a shared home is most often the agent's own later report-in,
     * since sessions that share a home are one session (#250).
     */
    readonly otherSession: "stop" | "run_again";
  },
): Promise<ObtainedCharter> {
  const { session, json, attempts, otherSession } = given;
  const { server, home, state, credential } = session;

  // Kept before the call, so a run cut off once the server has recorded the
  // handover leaves word that the charter is still due. It names no session, so
  // a run that ends finding another session's state leaves it, which costs that
  // session one handover more at most; removing it could take away a marker
  // that session's own listener kept. A folder that cannot take it cannot take
  // the charter either, which is said once it fails.
  await markCharterDue(home, state).catch((error: unknown) => {
    if (!isFileSystemError(error)) throw error;
  });
  const request = {
    server,
    operation: "fetch_charter",
    body: { commandId: io.newCommandId() },
    credential,
    answer: fetchedCharterAnswer,
  } as const;
  const result =
    attempts.kind === "retried"
      ? await callRetrying(request, io.sleep)
      : await call({ ...request, signal: attempts.signal });
  if (result.kind !== "ok") return { kind: "failed", failure: result };
  const drain =
    result.drainTold !== true
      ? {}
      : result.drainDeadline === undefined
        ? ({ drainTold: true } as const)
        : ({ drainTold: true, drainDeadline: result.drainDeadline } as const);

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
  // command prints, but keeping it over the later session's would. The state
  // must still name this session's workspace and position, as a command finds
  // it: a file copied in under this name holds another session's tokens.
  const now = await readStateAt(home, state);
  // Enrol writes the charter before the state, so between the two the
  // charter file can name the later session while the state still names
  // this one; and a slower run of this command can hold an older version
  // than one a later run kept. Either is left as it is. Generations count
  // within one server's workspace, as enrol counts them: a charter kept for
  // another server is no later session of this one, and is replaced.
  // A file of another position, copied in, or of another workspace is no
  // session of this one either, and is replaced, as `charter` advises.
  // It is read before the state is judged, so a state gone meets the same
  // checks as a state in place.
  const before = await readKeptCharters(home, state);
  const ours =
    before !== undefined &&
    before.server === state.server &&
    before.workspace === state.workspace &&
    before.position === state.position;
  const later = ours && before.generation > state.generation;
  const replaced = async (): Promise<ObtainedCharter> => {
    // The reason tells the JSON reader which of three it met: a state that now holds another session, counted as
    // `keepCursor` counts it, so `listen` stops here as it stops there, while a command run once says to run it again; a later session's charter beside this
    // session's own state, which a later report-in left when it could not write its state (#251); or no state
    // that reads beside a later session's charter, whose code it is (#250).
    const reason = !now.ok
      ? now.error.code
      : now.value.generation !== state.generation || now.value.server !== state.server
        ? "state_other_session"
        : "charter_later";
    if (reason === "state_other_session" && otherSession === "run_again") {
      // No stop is kept, as `keepStopTold` keeps none for a state of another session, and the session now kept is not
      // told to stop: its next run reads that state.
      io.stderr(
        json
          ? `${JSON.stringify({ error: { code: "state_replaced", reason } })}\n`
          : "politburo: the charter was fetched, but this session's state was replaced while the call ran, so it was not kept: run the command again as the session now kept.\n",
      );
      return { kind: "ended", exit: EXIT.fault };
    }
    const why = !now.ok
      ? `a later session's charter is kept and this session's state can no longer be read (${now.error.code})`
      : reason === "state_other_session"
        ? "this session's state was replaced while the call ran"
        : "a later session's charter is kept beside this session's state";
    // Each is a later session holding the position. Reporting in again with this session's own credential would
    // replay its old binding over the later one's (#210), so the session is told to stop, as a refusal tells it.
    io.stderr(
      json
        ? `${JSON.stringify({ error: { code: "state_replaced", reason, stop: true } })}\n`
        : `politburo: the charter was fetched, but ${why}, so a later session holds position ${state.position} and the charter was not kept: stop working as position ${state.position}: send and ack nothing more as it, and do not arm its listener. To take it again while the topology still holds it, ask an owner of the topology for a fresh invite or a new enrolment code; once it is retired, ask them which position to staff instead.\n`,
    );
    // Kept only where the state is still this session's, which keepStopTold checks, for the hooks to tell.
    await keepStopTold(io, { home, session: state, code: "session_replaced", json });
    return { kind: "ended", exit: EXIT.stop };
  };
  if (later) return await replaced();
  // A later run kept the version the server last handed over: that one stands, and is what is printed.
  const standing = ours && before.generation === state.generation && newerThan(before, kept) ? before : undefined;
  if (!now.ok) {
    // The words say nothing of printing: `listen`, which prints only a line of its own, shares them (#250).
    // Enrol and join put a state in place by renaming, never leaving a gap,
    // so a state gone was taken away, not replaced: what was fetched is still
    // this session's, and the server has recorded its handover, so it is
    // printed, as when its file cannot be written.
    io.stderr(
      json
        ? `${JSON.stringify({ error: { code: "state_not_kept", reason: now.error.code } })}\n`
        : standing === undefined
          ? `politburo: the charter was fetched, but this session's state can no longer be read (${now.error.code}), so it was not kept: to keep it, ${reportInAgainAs(io.cli)}.\n`
          : `politburo: a later charter of this session, already kept, stands in place of the one fetched, and this session's state can no longer be read (${now.error.code}): to keep the session, ${reportInAgainAs(io.cli)}.\n`,
    );
    return standing === undefined
      ? { kind: "obtained", exit: EXIT.fault, charters: kept, version, printed: "fetched", state: "unread", ...drain }
      : {
          kind: "obtained",
          exit: EXIT.fault,
          charters: standing,
          version: latestVersion(standing),
          printed: "standing",
          state: "unread",
          ...drain,
        };
  }
  if (now.value.generation !== state.generation || now.value.server !== state.server) return await replaced();
  if (standing !== undefined)
    return {
      kind: "obtained",
      exit: EXIT.ok,
      charters: standing,
      version: latestVersion(standing),
      printed: "standing",
      state: "read",
      ...drain,
    };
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
        : `politburo: the charter was fetched, but it could not be kept in ${home} (${reason}). Make the folder writable and run the command again.\n`,
    );
    return { kind: "obtained", exit: EXIT.fault, charters: kept, version, printed: "fetched", state: "read", ...drain };
  }
  return { kind: "obtained", exit: EXIT.ok, charters: kept, version, printed: "fetched", state: "read", ...drain };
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
