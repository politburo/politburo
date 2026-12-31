/**
 * The CLI's exit codes, stable for scripts and hooks: each kind of ending has
 * its own, whatever the command.
 *
 * - 0: done.
 * - 1: the server refused the call (an `error.code` that does not tell the session to stop); for `person remove`, the answer on standard input was not yes, so no one was removed; for `status`, which makes no call, no session is kept for the server and workspace; for `positions --waiting`, the call succeeded but the server does not report whose mail waits, being from before #256, so the command cannot say (24 Dec 2026, #309); for `join --again`, and a `join` or `enrol` whose report-in gives back the session this home keeps, a listener for the position runs on this machine, so it bound nothing and printed only the paragraph that says so (25 Dec 2026, #380 reopened).
 * - 2: the command was used wrongly: an unknown command or option, a missing setting, a secret given as an argument, or state that cannot be read.
 * - 3: this session must stop, because a later session holds its position, it is retired, by an apply, the end of its drain or the end of its group session, or the deployment's owner closed the workspace, a stop that `join --again` ends once it is open (`error.stop`); for `status`, a stop is kept for the session (22 Dec 2026, #233). `join --again` itself ends with 0 when it prints a stop, kept or the server's, since nothing failed and its text says what to do.
 * - 4: a fault on the server or a network failure: the call may not have been made; for `person remove`, the person was removed but some workspaces did not answer, so a topology there may still need its takeover, which running it again makes (#462 part 4). For every command that calls the server, those marked `calls: "server"` in `run/run.ts`, it also ends a call that succeeded but whose output could not be written, its reader gone or its disk full (#239, #285): the line on standard error says what the call did (a message sent, a delivery acked, a topology applied, a session reported in), and what running again does where that is not to give the same answer back (`send`, `apply`, `enrol`, `join`, `ack`, `bind-role`, `unbind-role`, `end-drain`), or, for a read, to run it again to print it; `issue-code` has then issued a code that no one saw, which lapses unused unless it is run again with the same `--command-id`, which prints it, and `listen` has kept no cursor past the line. Such a command that would end with 0 also ends with 4 when a line it wrote to standard error was lost, and `listen` then ends at once (#293); what it printed on standard output then stands, so an `issue-code` that ends so has printed a live invite, not issued a code no one saw. Running the command again is safe, except `send`, which may then send the message twice, `join --standing` where the harness gives no conversation id, which may then take a second seat, and `apply --fresh`, since each such run is a new command: if the first was applied, the next is refused as a version conflict, and applying the same file at the version it shows applies it again.
 *
 * The session kit's hooks speak Claude Code's exit codes instead: `hook session-start`, `hook tool-use`, `hook prompt-submit` and `hook stop` end with 0 whatever goes wrong, and `hook tool-use` ends with 2 only to tell the agent something, that its session must stop, because it was replaced, its position is retired, by an apply, the end of its drain or the end of its group session, or the deployment's owner closed the workspace, or that its listener has stopped, since Claude Code then shows its standard error to the agent; `hook prompt-submit` never ends with 2, which would refuse the person's prompt, and `hook stop` never ends with 2, which would hold the turn with no reason the agent could act on: it holds one with a block decision on standard output (#538).
 */
export const EXIT = {
  ok: 0,
  refused: 1,
  usage: 2,
  stop: 3,
  fault: 4,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];
