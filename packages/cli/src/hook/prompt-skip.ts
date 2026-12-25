import { ENV } from "../configuration/configuration.ts";

/**
 * The shell test a prompt-submit hook's command line runs before it starts
 * Node (#255). It ends the line with 0 while no listener has kept a promise
 * under the home's `sessions` folder, so a home whose listener keeps none, as
 * one from a CLI before #255, starts nothing at a prompt; and while the clock
 * is inside the minute after the line last went on to the CLI, so a prompt
 * starts Node at most once a minute per window: per home, or per position
 * where `POLITBURO_POSITION` names one.
 * It keeps that minute itself, as two whole seconds since the epoch in
 * `sessions/<position>.prompt-submit.window` where `POLITBURO_POSITION` names a
 * position id, so one session's prompt never hides another's check (#330, from
 * #275), and in `sessions/prompt-submit.window` otherwise, where the line cannot
 * tell which session prompts; a value that is not an id's letters, digits, `_`
 * and `-` takes the home's window, so it never names a path outside the folder,
 * and so does one longer than an id's 64 characters, whose window's name the
 * file system might refuse, which would end the line at every prompt.
 * No workspace or state is read. It writes the window before it lets the CLI
 * start, on purpose: a CLI that fails to start, such as an `npx` with no
 * network, still spends the minute, or it would be tried again at every prompt,
 * a second or more each time, which is the cost the window bounds; a window it cannot write ends the line, so a folder
 * it cannot write never starts Node at every prompt. A window that does not
 * read as two numbers, or one the clock is before, as after the clock went
 * back, is due. It uses `sh`, `test`, `read` and `date +%s`, and no arithmetic
 * on what it read, since a shell's arithmetic on text that is not a number
 * ends the shell with 2, which would refuse the person's prompt. It prints
 * nothing on either stream: the shell's own word for a window it cannot read
 * or write goes to `/dev/null` with the brace group around the redirection,
 * since a redirection's error goes to the stream of the command it belongs to,
 * and a prompt hook's output costs the agent's context at every prompt.
 */
export const PROMPT_SUBMIT_SKIP_TEST: string = [
  `d="$\{${ENV.home}:-$HOME/.politburo}/sessions"`,
  'set -- "$d"/*/*.listener.json',
  '[ -e "$1" ] || exit 0',
  `w="$d/prompt-submit.window"; case "$\{${ENV.position}}" in ""|*[!0-9A-Za-z_-]*) ;; *) [ "$\{#${ENV.position}}" -le 64 ] && w="$d/$\{${ENV.position}}.prompt-submit.window";; esac`,
  "t=$(date +%s 2>/dev/null) || exit 0",
  'if [ -f "$w" ] && { read a b < "$w"; } 2>/dev/null && [ "$a" -le "$t" ] 2>/dev/null && [ "$t" -lt "$b" ] 2>/dev/null; then exit 0; fi',
  `{ printf '%s %s\\n' "$t" "$((t+60))" > "$w"; } 2>/dev/null || exit 0`,
].join("; ");

/**
 * The shell test as it was before the window was the position's own (#330),
 * one window per home, which the repository's own settings still run: they
 * change only with the maintainer's word. Its own text, so a change to the
 * current test leaves it as it was.
 */
export const PROMPT_SUBMIT_SKIP_TEST_PER_HOME: string = [
  `d="$\{POLITBURO_HOME:-$HOME/.politburo}/sessions"`,
  'set -- "$d"/*/*.listener.json',
  '[ -e "$1" ] || exit 0',
  "t=$(date +%s 2>/dev/null) || exit 0",
  'if [ -f "$d/prompt-submit.window" ] && { read a b < "$d/prompt-submit.window"; } 2>/dev/null && [ "$a" -le "$t" ] 2>/dev/null && [ "$t" -lt "$b" ] 2>/dev/null; then exit 0; fi',
  `{ printf '%s %s\\n' "$t" "$((t+60))" > "$d/prompt-submit.window"; } 2>/dev/null || exit 0`,
].join("; ");
