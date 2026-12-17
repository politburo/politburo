/**
 * The CLI's exit codes, stable for scripts and hooks: each kind of ending has
 * its own, whatever the command.
 *
 * - 0: done.
 * - 1: the server refused the call (an `error.code` that does not tell the session to stop); for `status`, which makes no call, no session is kept for the server and workspace.
 * - 2: the command was used wrongly: an unknown command or option, a missing setting, a secret given as an argument, or state that cannot be read.
 * - 3: this session must stop, because a later session holds its position (`error.stop`).
 * - 4: a fault on the server or a network failure: the call may not have been made. Running the command again is safe, except `send`, which may then send the message twice.
 */
export const EXIT = {
  ok: 0,
  refused: 1,
  usage: 2,
  stop: 3,
  fault: 4,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];
