import { ok, type Result, unreachable } from "@politburo/core";
import type { Credential } from "../client/client.ts";
import { ENV, type Server, serverFrom, stateHome, type UsageError, usage } from "../configuration/configuration.ts";
import type { Io } from "../io/io.ts";
import { findState, type SessionState, type StateError } from "../state/state.ts";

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
  io: Io,
  given: {
    readonly url?: string | undefined;
    readonly workspace?: string | undefined;
    readonly position?: string | undefined;
  },
): Promise<Result<Session, UsageError>> {
  const server = serverFrom({ env: io.env, url: given.url, workspace: given.workspace });
  if (!server.ok) return server;
  const home = stateHome({ env: io.env, home: io.home });
  const named = given.position ?? io.env[ENV.position];
  const state = await findState({
    home,
    workspace: server.value.workspace,
    position: named === undefined || named === "" ? undefined : named,
  });
  if (!state.ok) return usage(stateMessage(state.error, server.value));
  if (state.value.server !== server.value.base) {
    return usage(
      `This position's session enrolled at ${state.value.server}, not ${server.value.base}: point POLITBURO_URL or --url at the server it enrolled at, or enrol again.`,
    );
  }
  return ok({
    server: server.value,
    home,
    state: state.value,
    credential: { kind: "bearer", token: state.value.sessionToken },
  });
}

/**
 * What to do about state that cannot be used. A file's path names only the
 * home, the workspace and a position, none of them secret.
 */
export function stateMessage(error: StateError, server: Server): string {
  switch (error.code) {
    case "state_absent":
      return `No session has enrolled here in workspace ${server.workspace}: run politburo enrol first.`;
    case "state_ambiguous":
      return `Several positions have enrolled here in workspace ${server.workspace} (${error.positions.join(", ")}): name one with ${ENV.position} or --position.`;
    case "state_position_invalid":
      return "The position named is not a position id.";
    case "state_unreadable":
      return `The session's state in ${error.file} cannot be read: run politburo enrol again.`;
    default:
      return unreachable(error);
  }
}
