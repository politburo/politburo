import { ENV } from "../configuration/configuration.ts";

/**
 * The shell test a prompt-submit hook's command line runs before it starts
 * Node (#255). It ends the line with 0 while no listener has kept a promise
 * under the home's `sessions` folder, so a home whose listener keeps none, as
 * one from a CLI before #255, starts nothing at a prompt; and while the clock
 * is inside the minute after the line last went on to the CLI, so a prompt
 * starts Node at most once a minute, whatever the sessions sharing the home.
 * It keeps that minute itself, as two whole seconds since the epoch in
 * `sessions/prompt-submit.window`, where no workspace or state is read, before
 * it lets the CLI start; a window it cannot write ends the line, so a folder
 * it cannot write never starts Node at every prompt. A window that does not
 * read as two numbers, or one the clock is before, as after the clock went
 * back, is due. It uses `sh`, `test`, `read` and `date +%s`, and no arithmetic
 * on what it read, since a shell's arithmetic on text that is not a number
 * ends the shell with 2, which would refuse the person's prompt.
 */
export const PROMPT_SUBMIT_SKIP_TEST: string = [
  `d="$\{${ENV.home}:-$HOME/.politburo}/sessions"`,
  'set -- "$d"/*/*.listener.json',
  '[ -e "$1" ] || exit 0',
  "t=$(date +%s) || exit 0",
  'if [ -f "$d/prompt-submit.window" ] && read a b < "$d/prompt-submit.window" && [ "$a" -le "$t" ] 2>/dev/null && [ "$t" -lt "$b" ] 2>/dev/null; then exit 0; fi',
  `printf '%s %s\\n' "$t" "$((t+60))" > "$d/prompt-submit.window" || exit 0`,
].join("; ");
