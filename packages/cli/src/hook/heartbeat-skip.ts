import { ENV } from "../configuration/configuration.ts";

/**
 * The shell test a tool-use hook's command line runs before it starts Node:
 * it ends the line with 0 when the session's last heartbeat was started
 * inside the interval and no stop is kept, so most tool calls start nothing.
 * It reads only what the CLI keeps for it, in `sh` with `test`, `read` and
 * `date +%s`, which macOS and Linux share, and parses no JSON.
 *
 * It finds the session's state as the CLI does in one case only: the one
 * state file in the home's `sessions` folder, or the one named
 * `<POLITBURO_POSITION>.json` when that is set and not empty. A name with a
 * dot before `.json` is a kept file of another kind, never a state. With none
 * or several found, it ends nothing, and the CLI starts as it would without
 * the test. It also ends nothing when a stop is kept beside the state, so a
 * replaced session is told after every tool call; when a binding claim is
 * kept, so the tool call that printed it reaches the CLI that binds the
 * session (22 Dec 2026, #163); when a binding marker is kept, so a session
 * told the position before a later binding reaches the CLI that tells it to
 * stop; when the window file is
 * missing, does not read as two numbers, or is older than the state, which a
 * later report-in or any other write of the state makes it; or when the clock
 * is outside the window, before it as well as after.
 */
export const HEARTBEAT_SKIP_TEST: string = [
  `d="$\{${ENV.home}:-$HOME/.politburo}/sessions"`,
  `if [ -n "$${ENV.position}" ]; then set -- "$d"/*/"$${ENV.position}".json; else set -- "$d"/*/*.json; fi`,
  "n=0",
  "k=",
  `for f in "$@"; do case "$\{f##*/}" in *.*.json) ;; *) if [ -f "$f" ]; then n=$((n+1)); k="$\{f%.json}"; fi ;; esac; done`,
  'if [ "$n" = 1 ] && [ ! -e "$k.stop.json" ] && [ ! -e "$k.binding-claim.json" ] && [ ! -e "$k.binding-moved.json" ] && [ -f "$k.heartbeat.window" ] && [ ! "$k.json" -nt "$k.heartbeat.window" ] && read a b < "$k.heartbeat.window" && t=$(date +%s) && [ "$a" -le "$t" ] 2>/dev/null && [ "$t" -lt "$b" ] 2>/dev/null; then exit 0; fi',
].join("; ");
