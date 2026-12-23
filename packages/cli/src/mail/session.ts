import { ok, type Result, unreachable } from "@politburo/core";
import type { Credential } from "../client/client.ts";
import { ENV, type Server, serverFrom, stateHome, type UsageError, usage } from "../configuration/configuration.ts";
import type { PrintingIo } from "../io/io.ts";
import { REPORT_IN_AGAIN } from "../refusal/refusal.ts";
import { type Joined, readJoined } from "../state/kept-join.ts";
import { findState, type SessionState, type StateError } from "../state/state.ts";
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
  const named = given.position ?? io.env[ENV.position];
  const state = await findState({
    home,
    workspace: server.workspace,
    position: named === undefined || named === "" ? undefined : named,
  });
  if (!state.ok) {
    // The environment named another server or workspace than the one this home joined, which has no session here.
    if (state.error.code === "state_absent") {
      const elsewhere = await joinedElsewhere({ home, server, joined });
      if (elsewhere !== undefined) return usage(elsewhere);
    }
    return usage(stateMessage(state.error, server));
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
 * What to tell a home that joined one server and workspace when the flags or
 * the environment name another with no session kept here, or undefined when
 * they name the one it joined or it joined none. While the joined session is
 * kept, `join` refuses another from this home, so the advice is a state folder
 * of its own; once its state is gone, a join here works, and unsetting the
 * variables would find no session, as it would where the session kept for
 * that workspace is another server's (22 Dec 2026, #226).
 */
export async function joinedElsewhere(given: {
  readonly home: string;
  readonly server: Server;
  readonly joined: Joined | undefined;
}): Promise<string | undefined> {
  const { home, server, joined } = given;
  if (joined === undefined || (joined.server === server.base && joined.workspace === server.workspace))
    return undefined;
  const named = `No session is kept here for workspace ${server.workspace} at ${server.base}, which ${ENV.url}, ${ENV.workspace} or a flag names`;
  const where = `workspace ${visibleLine(joined.workspace)} at ${visibleLine(joined.server)}`;
  // A session kept for that workspace at another server, as an enrol after the joined state went leaves, is not the one that joined.
  const kept = await findState({ home, workspace: joined.workspace, position: undefined });
  if (kept.ok ? kept.value.server !== joined.server : kept.error.code === "state_absent") {
    return `${named}; this home joined ${where}, and no session of it is kept here now. Join with an invite or enrol with a code for the one they name, or unset them and join that workspace again with its invite.`;
  }
  return `${named}; the session here joined ${where}. Unset them to act as that session, or join or enrol for the one they name from a state folder of its own.`;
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
    return usage(`Where this session joined, kept in ${joined.error.file}, cannot be read: run politburo join again.`);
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
 * home, the workspace and a position, none of them secret.
 */
export function stateMessage(error: StateError, server: Server): string {
  switch (error.code) {
    case "state_absent":
      return `No session has reported in here in workspace ${server.workspace}: run politburo join with an invite, or politburo enrol with a code, first.`;
    case "state_ambiguous":
      return `Several positions have reported in here in workspace ${server.workspace} (${error.positions.join(", ")}), and none is named, so the CLI cannot tell which is this session's. Tell the person who started this session.`;
    case "state_position_invalid":
      return "The position named is not a position id.";
    case "state_unreadable":
      return `The session's state in ${error.file} cannot be read: ${REPORT_IN_AGAIN}.`;
    default:
      return unreachable(error);
  }
}
