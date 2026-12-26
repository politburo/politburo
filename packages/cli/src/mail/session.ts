import { ok, type Result, unreachable } from "@politburo/core";
import type { Credential } from "../client/client.ts";
import { ENV, type Server, serverFrom, stateHome, type UsageError, usage } from "../configuration/configuration.ts";
import type { PrintingIo } from "../io/io.ts";
import { isPositionKey } from "../position-key/position-key.ts";
import { reportInAgainAs } from "../refusal/refusal.ts";
import { type Joined, readJoined } from "../state/kept-join.ts";
import {
  ENVIRONMENT_POSITION_KEY,
  findState,
  keptPositions,
  namedPosition,
  readStateAt,
  type SessionState,
  type StateError,
} from "../state/state.ts";
import { visibleLine } from "../visible/visible.ts";

// What every command a session runs starts with: the server from the flags
// or the environment, and the state `enrol` kept for one of its positions,
// so the command acts as that session with its token.

/**
 * The options of a command a session runs: the server's, as `SERVER_OPTIONS`
 * has them (written out, since a spread cannot be typed under
 * `isolatedDeclarations`), and which position's state to act as.
 */
export const SESSION_OPTIONS = {
  url: { type: "string" },
  workspace: { type: "string" },
  json: { type: "boolean" },
  position: { type: "string" },
} as const;

/** A session a command acts as: the server, the state folder, the state and the credential its calls carry. */
export type Session = {
  readonly server: Server;
  readonly home: string;
  readonly state: SessionState;
  readonly credential: Credential;
};

/**
 * Opens the session a command acts as. Its state is the position's named by
 * `--position` or `POLITBURO_POSITION`, else the workspace's only one. State
 * kept at another server than the one named is refused, so a session token
 * never goes to a server that did not issue it.
 */
export async function openSession(
  io: PrintingIo,
  given: {
    readonly url?: string | undefined;
    readonly workspace?: string | undefined;
    readonly position?: string | undefined;
  },
): Promise<Result<Session, UsageError>> {
  const found = await sessionServer(io, given);
  if (!found.ok) return found;
  const { server, home, joined } = found.value;
  const position = namedPosition({ flag: given.position, env: io.env });
  if (!position.ok) return usage(ENVIRONMENT_POSITION_KEY);
  const named = position.value;
  const state = await findState({ home, workspace: server.workspace, position: named });
  if (!state.ok) {
    // The environment named another server or workspace than the one this home joined, which has no session here.
    if (state.error.code === "state_absent" || state.error.code === "state_key_unknown") {
      const elsewhere = await joinedElsewhere({ home, server, joined, position: positionNamed(named) });
      if (elsewhere !== undefined) return usage(elsewhere);
    }
    return usage(stateMessage(state.error, { server, cli: io.cli }));
  }
  if (state.value.server !== server.base) {
    return usage(
      `This position's session reported in at ${state.value.server}, not ${server.base}: point POLITBURO_URL or --url at the server it reported in at, or join or enrol for the one they name from a state folder of its own.`,
    );
  }
  return ok({
    server,
    home,
    state: state.value,
    credential: { kind: "bearer", token: state.value.sessionToken },
  });
}

/**
 * A position named with `--position` or `POLITBURO_POSITION`, as a line may
 * repeat it: an id as it is, a key never. Whatever the state found, a key is
 * not repeated, since a value with a slash may be a secret pasted in the
 * wrong place, and only a state that holds the key shows it was not (#374).
 */
export type PositionNamed = { readonly kind: "id"; readonly id: string } | { readonly kind: "key" };

/** How a line may name the position given, or undefined when none was given. */
export function positionNamed(named: string | undefined): PositionNamed | undefined {
  if (named === undefined) return undefined;
  return isPositionKey(named) ? { kind: "key" } : { kind: "id", id: named };
}

/** How much of a value that matches nothing a line shows: under the 16 characters a search for a secret looks for. */
export const UNMATCHED_SHOWN = 8;

/**
 * A value given where an id goes that matches nothing this home keeps, as a
 * line may name it: its first characters and its length, never whole, since
 * a token of 64 hex digits has an id's shape and may be pasted in the wrong
 * place (#386). A value that matches a state kept is named as it is.
 */
export function unmatchedNamed(value: string): string {
  const characters = [...value];
  const shown = characters.slice(0, UNMATCHED_SHOWN).join("");
  const cut = characters.length > UNMATCHED_SHOWN ? "…" : "";
  return `${visibleLine(shown)}${cut}, ${characters.length} characters long`;
}

/**
 * What to tell a home that joined one server and workspace when the flags or
 * the environment name another with no session kept here, or undefined when
 * they name the one it joined or it joined none. While any state is kept for
 * the workspace it joined, `join` refuses another from this home, so the
 * advice says what that refusal says, from {@link joinedHomeKept}, and adds
 * that unsetting them acts as the session kept where it joined, when one is
 * (23 Dec 2026, #240). Once none is kept, a join here works, and unsetting
 * the variables would find no session (22 Dec 2026, #226). A position named
 * is named in the opening, since a state kept at the server and workspace
 * named, which the line goes on to list, is then another position's.
 */
export async function joinedElsewhere(given: {
  readonly home: string;
  readonly server: Server;
  readonly joined: Joined | undefined;
  readonly position?: PositionNamed | undefined;
}): Promise<string | undefined> {
  const { home, server, joined, position } = given;
  if (joined === undefined || (joined.server === server.base && joined.workspace === server.workspace))
    return undefined;
  const kept = await joinedHomeKept({ home, joined });
  // An id is named whole only when it is a position this home keeps, which the line lists anyway (#386).
  const of =
    position === undefined
      ? ""
      : position.kind === "key"
        ? "a position with that key of "
        : kept?.positions.includes(position.id) === true
          ? `position ${visibleLine(position.id)} of `
          : `the position given (${unmatchedNamed(position.id)}) of `;
  // A position named is among what to unset, or a stale one in the environment would still find no session.
  const names =
    position === undefined ? `${ENV.url}, ${ENV.workspace}` : `${ENV.url}, ${ENV.workspace}, ${ENV.position}`;
  const named = `No session is kept here for ${of}workspace ${server.workspace} at ${server.base}, which ${names} or a flag names`;
  if (kept === undefined) {
    return `${named}; this home joined workspace ${visibleLine(joined.workspace)} at ${visibleLine(joined.server)}, and no session of it is kept here now. Join with an invite or enrol with a code for the one they name, or unset them and join that workspace again with its invite.`;
  }
  // Unset, a command finds a session only when one state is kept in all, since it counts every state in the folder.
  const unset =
    kept.joinedSessions === 0
      ? ""
      : kept.kept === 1
        ? " Or unset them to act as the session kept for where this home joined."
        : kept.joinedSessions === 1
          ? " Or unset them and name the session's own position with --position to act as the session kept for where this home joined."
          : " Or unset them and name the session's own position with --position to act as one of the sessions kept for where this home joined.";
  return `${named}. ${kept.line}${unset}`;
}

/**
 * How {@link joinedHomeKept} lists a workspace's folder and reads a state in
 * it. The two are reached through this alone so a test can change the folder
 * between the listing and the reads, which no `Io` step falls between.
 */
export interface KeptReader {
  readonly list: typeof keptPositions;
  readonly read: typeof readStateAt;
}

/** The folder as it is on disk. */
export const KEPT_READER: KeptReader = { list: keptPositions, read: readStateAt };

/**
 * What `join` says when it refuses another server or workspace in this home,
 * and the advice above says too, or undefined when the home keeps no state
 * for the workspace it joined. One home keeps where one session joined, so
 * while any state is kept there, at whatever server and whether or not its
 * session was told to stop, a join elsewhere would leave that state where the
 * home's commands still act, and the way on is a home of its own for the new
 * workspace (23 Dec 2026, #240). Each position kept is named, so a home of
 * several is told as one of one is. `kept` counts every name listed, as a
 * command that names no position does, and
 * `joinedSessions` those that read as kept for the server where the home
 * joined, which unsetting the variables acts as, by `--position` when
 * anything else is kept beside it.
 */
export async function joinedHomeKept(given: {
  readonly home: string;
  readonly joined: Joined;
  readonly reader?: KeptReader;
}): Promise<
  | {
      readonly line: string;
      readonly kept: number;
      readonly joinedSessions: number;
      readonly positions: readonly string[];
    }
  | undefined
> {
  const { home, joined, reader = KEPT_READER } = given;
  const listed = await reader.list(home, joined.workspace);
  if (!listed.ok && listed.error.code === "state_absent") return undefined;
  let found = await keptAmong({ home, joined, reader }, listed);
  if (found.kept.length === 0 && listed.ok) {
    // Every name listed was gone when read. Names that never read, such as links to nothing, keep nothing, but an
    // enrol that writes its state before it clears the old ones, or a state written back under a name already read,
    // leaves a session the first reads did not see: the home is taken as empty only when a second listing, read
    // again, finds none kept either, or the folder itself is gone.
    const again = await reader.list(home, joined.workspace);
    if (!again.ok && again.error.code === "state_absent") return undefined;
    found = await keptAmong({ home, joined, reader }, again);
    if (found.kept.length === 0) return undefined;
  }
  const { kept, joinedSessions, names, positions } = found;
  const one = kept.length === 1;
  const sessions = one ? "the session kept here" : "the sessions kept here";
  return {
    line: `This home joined workspace ${visibleLine(joined.workspace)} at ${visibleLine(joined.server)}, and keeps ${kept.join(", ")} for that workspace. One home keeps where one session joined, so joining another server or workspace here would send the commands of ${sessions} to the new one: join or enrol for it from a home of its own, by setting ${ENV.home} to a new folder for the new session, or stop using ${sessions} and remove ${one ? "its state" : "their states"} first.`,
    // Unset, a command counts every name listed, read or not, so the hint counts them too.
    kept: Math.max(names, kept.length),
    joinedSessions,
    positions,
  };
}

/**
 * The states a listing of the workspace's folder names that read as kept: each
 * position with the server its state names, or that its state cannot be read,
 * and a folder that cannot be listed as such. A state gone between the listing
 * and its read, as another command's clean-up leaves it, is not kept; `names`
 * counts every name listed, read or not.
 */
async function keptAmong(
  at: { readonly home: string; readonly joined: Joined; readonly reader: KeptReader },
  listed: Awaited<ReturnType<KeptReader["list"]>>,
): Promise<{
  readonly kept: readonly string[];
  readonly joinedSessions: number;
  readonly names: number;
  readonly positions: readonly string[];
}> {
  const { home, joined, reader } = at;
  if (!listed.ok) return { kept: ["a state folder that cannot be listed"], joinedSessions: 0, names: 0, positions: [] };
  const kept: string[] = [];
  const positions: string[] = [];
  let joinedSessions = 0;
  for (const position of listed.value) {
    const read = await reader.read(home, { workspace: joined.workspace, position });
    if (!read.ok && read.error.code === "state_absent") continue;
    positions.push(position);
    if (!read.ok) kept.push(`position ${position}, whose state cannot be read`);
    else {
      kept.push(`position ${position} at ${visibleLine(read.value.server)}`);
      if (read.value.server === joined.server) joinedSessions += 1;
    }
  }
  return { kept, joinedSessions, names: listed.value.length, positions };
}

/**
 * The server a session's command calls, and the state folder: from the
 * flags, else the environment, else where the last `join` here reported in,
 * which is used only when the first two leave the URL or the workspace unset,
 * and returned whenever it reads, for a command to say where this home joined.
 */
export async function sessionServer(
  io: PrintingIo,
  given: { readonly url?: string | undefined; readonly workspace?: string | undefined },
): Promise<Result<{ readonly server: Server; readonly home: string; readonly joined?: Joined }, UsageError>> {
  const home = stateHome({ env: io.env, home: io.home });
  const set = (flag: string | undefined, name: string): boolean =>
    (flag !== undefined && flag !== "") || (io.env[name] !== undefined && io.env[name] !== "");
  const needed = !set(given.url, ENV.url) || !set(given.workspace, ENV.workspace);
  // Read even when the flags and the environment name both, so a command
  // they point at a location with no session here can still say where this
  // home joined; only a command that needs the record is refused when it
  // cannot be read.
  const joined = await readJoined(home);
  if (needed && !joined.ok && joined.error.code === "joined_unreadable") {
    return usage(`Where this session joined, kept in ${joined.error.file}, cannot be read: run ${io.cli} join again.`);
  }
  const server = serverFrom({
    env: io.env,
    url: given.url,
    workspace: given.workspace,
    kept: joined.ok ? joined.value : undefined,
  });
  if (!server.ok) return server;
  return ok(joined.ok ? { server: server.value, home, joined: joined.value } : { server: server.value, home });
}

/**
 * What to do about state that cannot be used. A file's path names only the
 * home, the workspace and a position, none of them secret. Each command is
 * named in `cli`, the form the CLI was run, as the line is written: a path
 * may hold the word politburo, so the line is never rewritten once one is in
 * it (#373).
 */
export function stateMessage(error: StateError, given: { readonly server: Server; readonly cli: string }): string {
  const { server, cli } = given;
  switch (error.code) {
    case "state_absent":
      return `No session has reported in here in workspace ${server.workspace}: run ${cli} join with an invite, or ${cli} enrol with a code, first.`;
    case "state_ambiguous":
      return `Several positions have reported in here in workspace ${server.workspace} (${error.positions.join(", ")}), and none is named, so the CLI cannot tell which is this session's. Name this session's own with --position on each command; if it is not clear which is this session's, tell the person who started it.`;
    case "state_position_invalid":
      return "The position named is not a position key or id.";
    case "state_key_unknown":
      // The key is not repeated: no state holds it, so it may be a secret pasted in the wrong place.
      return `No session kept here in workspace ${server.workspace} staffs a position with that key: name the position by its id, or report in as it first.`;
    case "state_key_ambiguous":
      return `Several sessions kept here in workspace ${server.workspace} have the key ${visibleLine(error.key)} (${error.positions.join(", ")}), as a retired position's state kept beside its successor's may: name this session's own by its id with --position.`;
    case "state_unreadable":
      return `The session's state in ${error.file} cannot be read: ${reportInAgainAs(cli)}.`;
    default:
      return unreachable(error);
  }
}
