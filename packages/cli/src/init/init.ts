import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { dirname, join, parse, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type Options, parseOptions } from "../arguments/arguments.ts";
import { ENV } from "../configuration/configuration.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failUsage } from "../failure/failure.ts";
import { HEARTBEAT_SKIP_TEST } from "../hook/heartbeat-skip.ts";
import { PROMPT_SUBMIT_SKIP_TEST } from "../hook/prompt-skip.ts";
import { BARE_CLI, INSTALLED_CLI, shellWord } from "../hook/shell-word.ts";
import { type Io, utf8Text } from "../io/io.ts";
import { exactVersion, SOURCE_VERSION } from "../person/issue-code.ts";
import { isFileSystemError } from "../state/kept-heartbeat.ts";
import { isAbsent } from "../state/state.ts";
import { visibleJson, visibleLine } from "../visible/visible.ts";

// `politburo init`: the session kit's hooks for a repository's Claude Code
// settings, so a session there that joined from a paste is told again who it
// is after every start, resume and compaction, and keeps present after every
// tool call. It prints the settings file it would write, and writes
// `.claude/settings.json` at the repository's top only with `--write`, for a
// person to review and commit. It never merges into hooks already there: a
// file with a person's own hooks for the session-start or tool-use event is
// refused, and the person joins the two by hand from what it prints. A
// person's own prompt-submit hooks are left as they are, and the other two
// events written, since the prompt hook only tells a session its listener
// stopped: what it prints says to join that one by hand (#255), and
// init's own prompt-submit hook joined among them is moved with `--replace`,
// or named when left (#263). The one exception is hooks exactly as an
// `init` wrote them, for any version: with `--replace` it puts the given
// version's lines in their place and keeps every other setting, so moving
// the pinned version takes one command. It writes nothing else: not a person's own
// settings in their home folder, not the local settings file beside it, and
// nothing through a link that could lead outside the repository.
//
// A harness runs the hooks of the folder a session runs in, not of the
// repository it works on, so a session that runs in a folder that is no
// repository needs them there: with `--here`, `init` writes into the folder it
// runs in, whether or not it is a repository, and refuses there all it
// refuses at a repository's top (22 Dec 2026, #227).
//
// A harness that judges each command with a classifier, such as Claude Code's
// auto mode, drops every allow rule that starts with `npx`, so `init` allows a
// session's commands only through the copy a repository installs, which its
// lockfile fixes: where `package.json` at the top names `@politburo/cli` at an
// exact version, as a dependency or a development one, `init` writes the hooks
// for that version and one allow rule for each session command, run as
// `./node_modules/.bin/politburo <command>`. It adds them to the person's own
// list and changes none of theirs. It never edits `package.json` and installs
// nothing: anywhere else it writes the hooks alone and says what to add
// (23 Dec 2026, #288).
//
// With `--allow-bare` it also allows a session's commands run as plain
// `politburo`, which a CLI installed on the `PATH` prints (#354). Such a rule
// names no version and trusts whatever `politburo` comes first on the `PATH`
// of the shell a session runs in, so it is off unless asked for, and the
// ending says so; the hooks still run `npx` at the pinned version, since a
// shell cannot tell the version of the `politburo` it finds without starting
// Node, and they are committed for people who have installed nothing
// (25 Dec 2026, #354).
//
// The prompt-submit hook is written only for a CLI that has it, 0.7.0 and
// later: an older one would refuse the hook it runs at every prompt's minute,
// so for it `init` writes the other two events, and `--replace` takes away
// the prompt-submit hooks an `init` wrote (23 Dec 2026, #263).

const OPTIONS = {
  write: { type: "boolean" },
  replace: { type: "boolean" },
  here: { type: "boolean" },
  "cli-version": { type: "string" },
  "hooks-only": { type: "boolean" },
  "allow-bare": { type: "boolean" },
} as const;

/** The options the command parses, which its help is made from. */
export const INIT_OPTIONS: Options = OPTIONS;

/** The seconds Claude Code gives the session-start hook, room for `npx` to fetch the CLI the first time. */
export const SESSION_START_TIMEOUT = 120;

/**
 * The seconds Claude Code gives the tool-use hook, which starts a heartbeat
 * detached once the CLI is fetched, and may wait up to four seconds for a
 * listener just armed and five for the list of sessions told their position.
 */
export const TOOL_USE_TIMEOUT = 30;

/** The seconds Claude Code gives the prompt-submit hook, which holds the person's prompt while it runs. */
export const PROMPT_SUBMIT_TIMEOUT = 30;

/** The seconds Claude Code gives the stop hook, which may wait up to four seconds for a listener just armed (#538). */
export const STOP_TIMEOUT = 30;

/** The folder, under the repository's top, that Claude Code reads a project's settings from. */
const SETTINGS_FOLDER = ".claude";

/** The settings file shared through the repository, the one `init` writes. */
const SETTINGS_FILE = "settings.json";

/**
 * The shell test every hook starts with: the state folder holds sessions, or
 * the hook ends with 0 before anything starts. A session that joined from a
 * paste has no `POLITBURO_URL` set, so the test is on the folder, which is
 * `POLITBURO_HOME` when set and not empty, else `.politburo` in the home
 * folder, as the CLI reads it.
 */
const KEPT_TEST = `[ -d "$\{${ENV.home}:-$HOME/.politburo}/sessions" ] || exit 0`;

/**
 * The command lines of the four hooks, which run the published CLI at `version`
 * through `npx`. The version is exact, so `--prefer-offline` takes it from npm's
 * cache once fetched, with no call to the registry after every tool. The CLI's
 * own endings, 0 and 2, are passed on; any other is npx or npm failing (no
 * network, say), and the hook ends with 0, as the kit's hooks do, so npm's
 * exit is never read as a stop. Session-start says so in one line. Tool-use
 * first runs the heartbeat's shell test, so a tool call inside the interval
 * starts no `npx`. Stop ends with 0 whatever the CLI or npx ended with, as the
 * repository's own line does (#538): its exit 2 would hold the turn with no
 * answer the agent can act on.
 */
export function hookCommands(version: string): {
  readonly sessionStart: string;
  readonly toolUse: string;
  readonly promptSubmit: string;
  readonly stop: string;
} {
  const { cli, passOn } = commandParts(version);
  return {
    sessionStart: [
      KEPT_TEST,
      `command -v npx >/dev/null 2>&1 || { echo "politburo: the session kit cannot run: it needs Node, with npx, on the PATH."; exit 0; }`,
      `${cli} hook session-start --hook-input`,
      "s=$?",
      passOn,
      // Only once npx has failed, so a start that works costs nothing: a
      // setting of digits with one not 0 is a guard on young releases (#334).
      // An npm before 11.10 has no such guard, whatever its settings say. npm
      // refuses `config` in a workspace package's folder, so it is asked from
      // the folder it takes as its project, in a subshell, the hook's own
      // folder left as it was.
      "a=",
      `case "$(npm --version 2>/dev/null)" in ""|[0-9].*|10.*|11.[0-9].*) ;; *) a=$(p=$(npm prefix 2>/dev/null) && [ -n "$p" ] && cd "$p" 2>/dev/null && npm config get min-release-age 2>/dev/null);; esac`,
      `case "$a" in ""|*[!0-9.]*) ;; *[1-9]*) u=days; [ "$a" = 1 ] && u=day; echo "${youngReleaseStop(version)}"; exit 0;; esac`,
      'echo "politburo: the session kit could not start the CLI through npx (exit $s)."',
      "exit 0",
    ].join("; "),
    toolUse: [
      KEPT_TEST,
      HEARTBEAT_SKIP_TEST,
      "command -v npx >/dev/null 2>&1 || exit 0",
      `${cli} hook tool-use --hook-input`,
      "s=$?",
      passOn,
      "exit 0",
    ].join("; "),
    // Always 0, whatever the CLI or npx ended with: exit 2 from a prompt-submit hook refuses the person's prompt.
    promptSubmit: [
      KEPT_TEST,
      PROMPT_SUBMIT_SKIP_TEST,
      "command -v npx >/dev/null 2>&1 || exit 0",
      `${cli} hook prompt-submit --hook-input`,
      "exit 0",
    ].join("; "),
    // No shell test of the listener before npx, as prompt-submit has: whether one runs needs its process asked
    // and a wait for one just armed, which `hook stop` does, and the line runs once a turn, not at every tool.
    stop: [KEPT_TEST, "command -v npx >/dev/null 2>&1 || exit 0", `${cli} hook stop --hook-input`, "exit 0"].join("; "),
  };
}

/**
 * What the session-start line says when npx could not start the CLI in a
 * folder whose npm settings refuse releases younger than `$a` days (#334):
 * npx refuses the release there, cached or not, until it is that old, with
 * words that speak of a missing version. The hook sees neither npx's words
 * nor the release's age, and a failure without a network looks the same, so
 * the line gives the guard as the cause only for a version that young. The
 * guard is the repository's own, so the line names the flag and leaves the
 * choice to the person. Text in a shell's double quotes: the version is
 * exact, `$a` holds digits and dots, and the position is expanded, never run.
 */
function youngReleaseStop(version: string): string {
  const pkg = `@politburo/cli@${version}`;
  return `politburo: the session kit could not start ${pkg} through npx (exit $s). This folder's npm settings refuse releases younger than $a $u (min-release-age): if that version is younger, that is why, even from npm's cache. Ask your person whether to wait until it is that old or, with their word, run npx --min-release-age=0 -y ${pkg} join --again\${POLITBURO_POSITION:+ --position $POLITBURO_POSITION} for what this hook prints, and each command that prints with --min-release-age=0 after npx too.`;
}

function commandParts(version: string): { readonly cli: string; readonly passOn: string } {
  return {
    cli: `npx --prefer-offline -y ${shellWord(`@politburo/cli@${version}`)}`,
    passOn: 'case "$s" in 0|2) exit "$s";; esac',
  };
}

/**
 * The command lines `init` in CLI 0.10.0 wrote, before the session-start
 * line named a folder's npm guard on young releases (#334). Their own text, so
 * a change to the current lines' parts leaves them as they were; the tests
 * hold them to the lines 0.10.0 itself wrote. Each event is known on its own,
 * so they also know the tool-use and prompt-submit lines of 0.11.0 to 0.14.0,
 * which are 0.10.0's, while those releases' session-start line is the current
 * one (#330): the tests hold that to the lines 0.14.0 wrote, and a change to
 * the current session-start line freezes 0.14.0's first.
 */
function hookCommandsOf0100(version: string): Omit<ReturnType<typeof hookCommands>, "stop"> {
  return {
    sessionStart: `[ -d "$\{POLITBURO_HOME:-$HOME/.politburo}/sessions" ] || exit 0; command -v npx >/dev/null 2>&1 || { echo "politburo: the session kit cannot run: it needs Node, with npx, on the PATH."; exit 0; }; npx --prefer-offline -y @politburo/cli@${version} hook session-start --hook-input; s=$?; case "$s" in 0|2) exit "$s";; esac; echo "politburo: the session kit could not start the CLI through npx (exit $s)."; exit 0`,
    toolUse: `[ -d "$\{POLITBURO_HOME:-$HOME/.politburo}/sessions" ] || exit 0; d="$\{POLITBURO_HOME:-$HOME/.politburo}/sessions"; if [ -n "$POLITBURO_POSITION" ]; then set -- "$d"/*/"$POLITBURO_POSITION".json; else set -- "$d"/*/*.json; fi; n=0; k=; for f in "$@"; do case "$\{f##*/}" in *.*.json) ;; *) if [ -f "$f" ]; then n=$((n+1)); k="$\{f%.json}"; fi ;; esac; done; if [ "$n" = 1 ] && [ ! -e "$k.stop.json" ] && [ ! -e "$k.binding-claim.json" ] && [ ! -e "$k.binding-moved.json" ] && [ -f "$k.heartbeat.window" ] && [ ! "$k.json" -nt "$k.heartbeat.window" ] && read a b < "$k.heartbeat.window" && t=$(date +%s) && [ "$a" -le "$t" ] 2>/dev/null && [ "$t" -lt "$b" ] 2>/dev/null; then exit 0; fi; command -v npx >/dev/null 2>&1 || exit 0; npx --prefer-offline -y @politburo/cli@${version} hook tool-use --hook-input; s=$?; case "$s" in 0|2) exit "$s";; esac; exit 0`,
    promptSubmit: `[ -d "$\{POLITBURO_HOME:-$HOME/.politburo}/sessions" ] || exit 0; d="$\{POLITBURO_HOME:-$HOME/.politburo}/sessions"; set -- "$d"/*/*.listener.json; [ -e "$1" ] || exit 0; t=$(date +%s 2>/dev/null) || exit 0; if [ -f "$d/prompt-submit.window" ] && { read a b < "$d/prompt-submit.window"; } 2>/dev/null && [ "$a" -le "$t" ] 2>/dev/null && [ "$t" -lt "$b" ] 2>/dev/null; then exit 0; fi; { printf '%s %s\\n' "$t" "$((t+60))" > "$d/prompt-submit.window"; } 2>/dev/null || exit 0; command -v npx >/dev/null 2>&1 || exit 0; npx --prefer-offline -y @politburo/cli@${version} hook prompt-submit --hook-input; exit 0`,
  };
}

/**
 * The heartbeat's shell test as CLI 0.2.0 wrote it, before a kept binding
 * claim or marker started the CLI inside the window (#163). A released line
 * is never rebuilt from a constant that may change: this is its own text.
 */
const HEARTBEAT_SKIP_TEST_OF_0_2_0 = [
  `d="$\{POLITBURO_HOME:-$HOME/.politburo}/sessions"`,
  'if [ -n "$POLITBURO_POSITION" ]; then set -- "$d"/*/"$POLITBURO_POSITION".json; else set -- "$d"/*/*.json; fi',
  "n=0",
  "k=",
  `for f in "$@"; do case "$\{f##*/}" in *.*.json) ;; *) if [ -f "$f" ]; then n=$((n+1)); k="$\{f%.json}"; fi ;; esac; done`,
  'if [ "$n" = 1 ] && [ ! -e "$k.stop.json" ] && [ -f "$k.heartbeat.window" ] && [ ! "$k.json" -nt "$k.heartbeat.window" ] && read a b < "$k.heartbeat.window" && t=$(date +%s) && [ "$a" -le "$t" ] 2>/dev/null && [ "$t" -lt "$b" ] 2>/dev/null; then exit 0; fi',
].join("; ");

/**
 * The parts every released set of lines shares, as 0.1.0 and 0.2.0 wrote
 * them: the kept test and the endings passed on. Their own text, so a change
 * to the current lines' parts leaves them as they were.
 */
const RELEASED_KEPT_TEST = `[ -d "$\{POLITBURO_HOME:-$HOME/.politburo}/sessions" ] || exit 0`;
const RELEASED_PASS_ON = 'case "$s" in 0|2) exit "$s";; esac';

/** The CLI's command in a released line; `ownVersion` reads only an exact version, which needs no quoting. */
function releasedCli(version: string): string {
  return `npx --prefer-offline -y @politburo/cli@${version}`;
}

/**
 * The command lines `init` in CLI 0.2.0 wrote: before the hooks read the
 * harness's input (`--hook-input`, #163), and with 0.2.0's heartbeat test.
 * Kept so that `--replace` knows them as its own; the tests hold them to the
 * lines 0.2.0 itself wrote.
 */
function hookCommandsOf020(version: string): { readonly sessionStart: string; readonly toolUse: string } {
  const cli = releasedCli(version);
  return {
    sessionStart: [
      RELEASED_KEPT_TEST,
      `command -v npx >/dev/null 2>&1 || { echo "politburo: the session kit cannot run: it needs Node, with npx, on the PATH."; exit 0; }`,
      `${cli} hook session-start`,
      "s=$?",
      RELEASED_PASS_ON,
      'echo "politburo: the session kit could not start the CLI through npx (exit $s)."',
      "exit 0",
    ].join("; "),
    toolUse: [
      RELEASED_KEPT_TEST,
      HEARTBEAT_SKIP_TEST_OF_0_2_0,
      "command -v npx >/dev/null 2>&1 || exit 0",
      `${cli} hook tool-use`,
      "s=$?",
      RELEASED_PASS_ON,
      "exit 0",
    ].join("; "),
  };
}

/**
 * The command lines `init` in CLI 0.1.0 wrote: 0.2.0's, but with no
 * heartbeat's shell test in the tool-use hook, which came in 0.2.0. Kept so
 * that `--replace` knows them as its own; the tests hold them to the lines
 * 0.1.0 itself wrote.
 */
function hookCommandsOf010(version: string): { readonly sessionStart: string; readonly toolUse: string } {
  return {
    sessionStart: hookCommandsOf020(version).sessionStart,
    toolUse: [
      RELEASED_KEPT_TEST,
      "command -v npx >/dev/null 2>&1 || exit 0",
      `${releasedCli(version)} hook tool-use`,
      "s=$?",
      RELEASED_PASS_ON,
      "exit 0",
    ].join("; "),
  };
}

/** One hook as Claude Code's settings spell it: a command line run through a shell, with its timeout in seconds. */
export type HookEntry = { readonly type: "command"; readonly command: string; readonly timeout: number };

/** The four events' hooks `init` writes. */
export type KitHooks = {
  readonly SessionStart: readonly [{ readonly hooks: readonly [HookEntry] }];
  readonly PostToolUse: readonly [{ readonly matcher: "*"; readonly hooks: readonly [HookEntry] }];
  readonly UserPromptSubmit: readonly [{ readonly hooks: readonly [HookEntry] }];
  readonly Stop: readonly [{ readonly hooks: readonly [HookEntry] }];
};

/** The hooks a released `init` wrote before the stop hook (#538), and writes for a CLI without it: three events. */
type PromptHooks = Omit<KitHooks, "Stop">;

/** The hooks a released `init` wrote, before the prompt-submit hook (#255): two events. */
type ReleasedHooks = Pick<KitHooks, "SessionStart" | "PostToolUse">;

/** A release, as major, minor and patch. */
type Release = readonly [number, number, number];

/** The first release whose CLI has `hook prompt-submit` (#255). */
const PROMPT_SUBMIT_SINCE: Release = [0, 7, 0];

/**
 * The first release whose CLI has `hook stop` (#538): any after 0.25.0, the
 * last published before the hook merged, since every release is cut from
 * `main`. A pre-release of 0.25.1 counts before it, so it gets no stop hook.
 */
const STOP_SINCE: Release = [0, 25, 1];

/**
 * The first release whose CLI takes `--hook-input` (#163), which every line
 * `init` writes passes: a CLI before it refuses the option, so under such
 * lines the kit does not run.
 */
const HOOK_INPUT_SINCE: Release = [0, 3, 0];

/**
 * The first release whose kit prints a session's commands through the
 * folder's installed copy, the form `init`'s allow rules match (#288): a
 * pin before it gets the hooks and no rules, since its kit prints `npx`,
 * which they do not match (23 Dec 2026).
 */
const INSTALLED_FORM_SINCE: Release = [0, 9, 0];

/** A release as it is written, such as 0.3.0. */
function releaseText(release: Release): string {
  return release.join(".");
}

/**
 * Whether an exact version is a release or later: a pre-release counts
 * before its release, as SemVer orders them, so 0.7.0-rc.1 is before 0.7.0.
 */
function atLeast(version: string, release: Release): boolean {
  const [numbers = "", pre] = version.split(/-(.*)/s);
  const parts = numbers.split(".").map(Number);
  for (const [index, since] of release.entries()) {
    const part = parts[index] ?? 0;
    if (part !== since) return part > since;
  }
  return pre === undefined;
}

/** Whether the CLI at an exact version has `hook prompt-submit`: 0.7.0 or later, so 0.7.0-rc.1 has none. */
export function hasPromptHook(version: string): boolean {
  return atLeast(version, PROMPT_SUBMIT_SINCE);
}

/** Whether the CLI at an exact version has `hook stop`: any release after 0.25.0. */
export function hasStopHook(version: string): boolean {
  return atLeast(version, STOP_SINCE);
}

/** The hooks `init` writes for a version: the prompt-submit and stop hooks only for a CLI that has each. */
function hooksFor(version: string): KitHooks | PromptHooks | ReleasedHooks {
  const kit = kitHooks(version);
  if (hasStopHook(version)) return kit;
  const { SessionStart, PostToolUse, UserPromptSubmit } = kit;
  return hasPromptHook(version) ? { SessionStart, PostToolUse, UserPromptSubmit } : { SessionStart, PostToolUse };
}

/** The events whose hooks a person may keep as their own beside init's, and the command each of init's runs. */
const JOINED_COMMANDS = { UserPromptSubmit: "prompt-submit", Stop: "stop" } as const;
type JoinedEvent = keyof typeof JOINED_COMMANDS;

/**
 * The versions of an event's hooks among a person's own that are exactly as
 * an `init` wrote that event's hook, the prompt-submit or the stop hook, each
 * once, in their order: a hook a person joined by hand, as `init` says to.
 */
function joinedVersions(event: JoinedEvent, value: unknown): readonly string[] {
  const versions = hooksIn(value).flatMap((hook) => {
    const version = joinedVersion(event, hook);
    return version === undefined ? [] : [version];
  });
  return [...new Set(versions)];
}

/** How many of a person's own prompt-submit hooks are exactly as an `init` wrote one, of any version. */
function joinedCopies(value: unknown): number {
  return hooksIn(value).filter((hook) => joinedVersion("UserPromptSubmit", hook) !== undefined).length;
}

/** The copies of a joined hook beyond the one kept, for an ending to name. */
function spareCopies(copies: number): string {
  return copies === 2 ? "the other" : `the other ${copies - 1}`;
}

/** How a joined hook's count reads in an ending: nothing for one copy. */
function timesJoined(copies: number): string {
  return copies > 1 ? ` ${copies} times` : "";
}

/**
 * The version of one hook that is exactly the event's hook an `init` wrote
 * for it, the prompt-submit or the stop hook, in any set of lines
 * `WRITTEN_LINES` keeps, so a set frozen when the line changes still knows a
 * hook joined from it.
 */
function joinedVersion(event: JoinedEvent, hook: unknown): string | undefined {
  const command = isObject(hook) && typeof hook.command === "string" ? hook.command : "";
  const version = new RegExp(`; npx --prefer-offline -y @politburo/cli@(\\S+) hook ${JOINED_COMMANDS[event]} `).exec(
    command,
  )?.[1];
  if (version === undefined || !exactVersion(version) || !writtenFor(event, version)) return undefined;
  return WRITTEN_LINES.some((hooks) => {
    const written: Readonly<Partial<Record<KitEvent, unknown>>> = hooks(version);
    const [own] = hooksIn(written[event]);
    return own !== undefined && isDeepStrictEqual(hook, own);
  })
    ? version
    : undefined;
}

/** Every hook of an event's entries, in their order. */
function hooksIn(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => (isObject(entry) && Array.isArray(entry.hooks) ? entry.hooks : []));
}

/**
 * A person's own prompt-submit hooks with the first one joined as an `init`
 * wrote it put in the version given's place, and every other entry, key and
 * hook as it was. A second joined hook is a spare copy, which init has no
 * need of, so it goes, and so does an entry it leaves empty.
 */
function moveJoined(value: unknown, version: string): unknown {
  if (!Array.isArray(value)) return value;
  const hook = kitHooks(version).UserPromptSubmit[0].hooks[0];
  let placed = false;
  return value.flatMap((entry: unknown) => {
    if (!isObject(entry) || !Array.isArray(entry.hooks) || entry.hooks.length === 0) return [entry];
    const hooks = entry.hooks.flatMap((one: unknown) => {
      if (joinedVersion("UserPromptSubmit", one) === undefined) return [one];
      if (placed) return [];
      placed = true;
      return [hook];
    });
    return hooks.length === 0 ? [] : [{ ...entry, hooks }];
  });
}

/** The hooks `init` writes, as Claude Code's settings spell them. */
export function kitHooks(version: string): KitHooks {
  return hooksOf(hookCommands(version));
}

function hooksOf(commands: ReturnType<typeof hookCommands>): KitHooks {
  return {
    SessionStart: [{ hooks: [{ type: "command", command: commands.sessionStart, timeout: SESSION_START_TIMEOUT }] }],
    PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: commands.toolUse, timeout: TOOL_USE_TIMEOUT }] }],
    UserPromptSubmit: [
      { hooks: [{ type: "command", command: commands.promptSubmit, timeout: PROMPT_SUBMIT_TIMEOUT }] },
    ],
    Stop: [{ hooks: [{ type: "command", command: commands.stop, timeout: STOP_TIMEOUT }] }],
  };
}

/** The four events, in the order `init` writes them. */
const KIT_EVENTS = ["SessionStart", "PostToolUse", "UserPromptSubmit", "Stop"] as const;
type KitEvent = (typeof KIT_EVENTS)[number];

/** Whether an event of a settings file is one `init` writes. */
function isKitEvent(event: string): event is KitEvent {
  return KIT_EVENTS.some((one) => one === event);
}

/**
 * Every set of hooks an `init` has written, the current one first, each with
 * the timeouts it wrote. Before a change to `hookCommands`, or to anything it
 * or `kitHooks` uses, that a release has written, freeze the released lines
 * here as a function of their own text, as `hookCommandsOf020` is, and give
 * the tests the release's bytes as a fixture; otherwise `--replace` stops
 * knowing them. A failing fixture means a released set stopped being known:
 * never edit the fixture to match.
 */
const WRITTEN_LINES: readonly ((version: string) => KitHooks | PromptHooks | ReleasedHooks)[] = [
  kitHooks,
  (version) => releasedHooksOf0100(hookCommandsOf0100(version)),
  (version) => releasedHooksOf(hookCommandsOf020(version)),
  (version) => releasedHooksOf(hookCommandsOf010(version)),
];

/** The hooks around 0.10.0's lines, with the timeouts 0.10.0 wrote, which a later change to the current ones leaves as they were. */
function releasedHooksOf0100(commands: Omit<ReturnType<typeof hookCommands>, "stop">): PromptHooks {
  return {
    SessionStart: [{ hooks: [{ type: "command", command: commands.sessionStart, timeout: 120 }] }],
    PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: commands.toolUse, timeout: 30 }] }],
    UserPromptSubmit: [{ hooks: [{ type: "command", command: commands.promptSubmit, timeout: 30 }] }],
  };
}

/** The hooks around a released set of lines, with the timeouts 0.1.0 and 0.2.0 wrote. */
function releasedHooksOf(commands: { readonly sessionStart: string; readonly toolUse: string }): ReleasedHooks {
  return {
    SessionStart: [{ hooks: [{ type: "command", command: commands.sessionStart, timeout: 120 }] }],
    PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: commands.toolUse, timeout: 30 }] }],
  };
}

/**
 * The version an event's hooks run, when they are exactly what an `init`
 * wrote for it: the version is read from the command line, and the whole of
 * the event's value, every entry, matcher and timeout, must then equal what one
 * of the `init`s that have been published writes for that version. Equal as
 * JSON values, so a file whose keys a person reordered or reindented is still
 * known; one with a changed character, an extra entry or another key is not.
 */
function ownVersion(event: KitEvent, value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const [entry] = value;
  const hooks = isObject(entry) && Array.isArray(entry.hooks) ? entry.hooks : [];
  const [hook] = hooks;
  const command = isObject(hook) && typeof hook.command === "string" ? hook.command : "";
  const version = /; npx --prefer-offline -y @politburo\/cli@(\S+) hook /.exec(command)?.[1];
  if (version === undefined || !exactVersion(version) || !writtenFor(event, version)) return undefined;
  return WRITTEN_LINES.some((hooks) => {
    const written: Readonly<Partial<Record<KitEvent, unknown>>> = hooks(version);
    return written[event] !== undefined && isDeepStrictEqual(value, written[event]);
  })
    ? version
    : undefined;
}

/**
 * Whether an `init` has written the event's hook for the version: any version
 * for the others, since `init` in 0.7.0 wrote the prompt-submit hook for an
 * older CLI too, but the stop hook only for a CLI that has it, so a stop line
 * copied for an older version is a person's own (#538).
 */
function writtenFor(event: KitEvent, version: string): boolean {
  return event !== "Stop" || hasStopHook(version);
}

/** The allow rule for one session command, run through the installed copy, with any arguments. */
export function allowRule(command: string): string {
  return `Bash(${INSTALLED_CLI} ${command} *)`;
}

/** The rule `--allow-bare` writes for a session's command run as plain `politburo`, which names no version (#354). */
export function bareAllowRule(command: string): string {
  return `Bash(${BARE_CLI} ${command} *)`;
}

export async function init(
  io: Io,
  args: readonly string[],
  version: string,
  /** The commands a session runs, which get an allow rule each, and those a person runs, which the rules never allow. */
  commands: { readonly session: readonly string[]; readonly person: readonly string[] },
): Promise<ExitCode> {
  const options = parseOptions(args, OPTIONS);
  if (!options.ok) return failUsage(io, { json: false, message: options.error.message });
  const here = options.value.here === true;
  const top = here ? io.cwd : await repositoryTop(io.cwd, io.repositorySearchRoot);
  if (top === undefined) {
    return failUsage(io, {
      json: false,
      message:
        "No repository here: run init inside the repository whose sessions are to run the hooks, or give --here to write into this folder, for the sessions that run in it.",
    });
  }
  const pin = await pinnedCli(join(top, PACKAGE_FILE));
  const npmrc = await projectNpmrc(top);
  const guard = youngGuardSentence({
    age: await releaseAgeOf(npmrc),
    file: relative(top, npmrc) === NPMRC_FILE ? NPMRC_FILE : npmrc,
    pinned: pin.kind === "exact" ? pin.version : undefined,
  });
  const given = options.value["cli-version"];
  // The version given is not repeated: it may be a secret pasted in the wrong place; the pinned one is an exact version.
  if (pin.kind === "exact" && given !== undefined && given !== pin.version) {
    return failUsage(io, {
      json: false,
      message: `${PACKAGE_FILE} pins @politburo/cli at ${pin.version}, which the hooks and the allow rules run: give --cli-version ${pin.version}, or none.`,
    });
  }
  const named = pin.kind === "exact" ? pin.version : (given ?? version);
  if (named === SOURCE_VERSION) {
    return failUsage(io, {
      json: false,
      message:
        "This CLI runs from source, with no published version: give the version the hooks are to run with --cli-version <version>.",
    });
  }
  // The version given is not repeated: it may be a secret pasted in the wrong place.
  if (!exactVersion(named)) {
    return failUsage(io, { json: false, message: "--cli-version takes an exact published version, such as 1.2.3." });
  }
  // Refused whatever else is asked, previewed or written, new or in place of hooks there: the lines would not run.
  if (!atLeast(named, HOOK_INPUT_SINCE)) {
    const since = releaseText(HOOK_INPUT_SINCE);
    // A version read from the pin is put right in the pin: a --cli-version other than the one pinned is refused.
    const remedy =
      pin.kind === "exact"
        ? `raise the pin in ${PACKAGE_FILE} to "${CLI_PACKAGE}": "${since}" or later, install it and run init again`
        : `give --cli-version ${since} or later`;
    return failUsage(io, {
      json: false,
      message: `init writes hooks that pass the harness's input to the CLI with --hook-input, which a CLI before ${since} refuses, so under them the kit would not run: ${remedy}.`,
    });
  }

  const hooksOnly = options.value["hooks-only"] === true;
  const bare = options.value["allow-bare"] === true;
  if (hooksOnly && bare) {
    return failUsage(io, {
      json: false,
      message: "--allow-bare writes allow rules, which --hooks-only declines: give one or the other.",
    });
  }
  // Carried in every command init names, so a person who chose the allow rules is never told to run one that writes others.
  const only = hooksOnly ? " --hooks-only" : bare ? " --allow-bare" : "";
  // The options that chose what to write, named again in every command init says to run.
  const flags = `${options.value.replace === true ? " --replace" : ""}${here ? " --here" : ""}${only}`;
  // A repository at the top of the home folder would have init write the person's own settings.
  // Compared as real paths: a home reached through a link, or named with a trailing separator, is still the home.
  const realTop = await realOrAsGiven(top);
  const realHome = await realOrAsGiven(io.home);
  // Without --here, a folder below the top runs none of the hooks written at the top: every ending that reports on
  // the hooks there, previewed, written, already in place, to be replaced or a person's own, names the command that serves
  // this folder: putting a person's own right would change hooks the whole team shares, for a session that never runs them.
  const below = !here && (await realOrAsGiven(io.cwd)) !== realTop;
  if (realTop === realHome) {
    // A home that is a repository, as for dotfiles, still has folders of its own below it that --here can serve.
    const orHere = below ? ", or give --here to write into this folder, for the sessions that run in it" : "";
    return failUsage(io, {
      json: false,
      message: `${here ? "This folder" : "The repository here"} is the home folder, whose ${SETTINGS_FOLDER}/${SETTINGS_FILE} holds the person's own settings for every project: init writes only a project's. Run it in ${here ? "a folder" : "a repository"} of its own${orHere}.`,
    });
  }
  // The whole command, version and all, as every command init names: a checkout's init has no version of its own to fall back on.
  const belowTop = below
    ? ` A session that runs in this folder, below the repository's top, runs none of them: for it, also run init --write --here${only} --cli-version ${named} in this folder.`
    : "";
  const folder = join(top, SETTINGS_FOLDER);
  const file = join(folder, SETTINGS_FILE);
  const where = visibleLine(file);

  const existing = await readExisting({
    folder,
    file,
    mode: options.value.replace === true ? "replace" : "add",
    named,
    place: here ? "here" : "repository",
    only,
    belowTop,
  });
  if (existing.kind === "refused") return failUsage(io, { json: false, message: existing.message });
  const kit = hooksFor(named);
  const promptKept = existing.kind !== "absent" && existing.promptKept;
  const joined = existing.kind === "absent" ? [] : existing.joined;
  const joinedOther = existing.kind === "absent" ? [] : existing.joinedOther;
  const copies = existing.kind === "absent" ? 0 : existing.copies;
  const theirPrompt = existing.kind === "absent" ? undefined : existing.hooks.UserPromptSubmit;
  const stopKept = existing.kind !== "absent" && existing.stopKept;
  const stopJoined = existing.kind === "absent" ? [] : existing.stopJoined;
  const replacing = options.value.replace === true;
  // init's prompt-submit hook joined among a person's own is moved with --replace, the person's other hooks left as they are.
  const moving = promptKept && replacing && movesJoined({ named, joinedOther, copies });
  // A person's own prompt-submit or stop hooks are not written over: the kit's hook for that event is joined by hand.
  const hooks = {
    ...Object.fromEntries(
      Object.entries(kit).filter(
        ([event]) => !(promptKept && event === "UserPromptSubmit") && !(stopKept && event === "Stop"),
      ),
    ),
    ...(moving ? { UserPromptSubmit: moveJoined(theirPrompt, named) } : {}),
  };
  // A preview and an ending that writes nothing say what --write would do; only a write says what it did.
  const byHand = (act: "preview" | "write"): string =>
    (promptKept
      ? promptSentence({
          named,
          joined,
          joinedOther,
          copies,
          act,
          mode: replacing ? "replace" : "add",
          place: here ? "here" : "repository",
          only,
        })
      : "") + (stopKept ? stopSentence({ named, joined: stopJoined, place: here ? "here" : "repository", only }) : "");
  // Every other setting is kept as it was, in its order, with the hooks after it; an older CLI's init takes away
  // the prompt-submit and stop hooks an init wrote, since that CLI has no such hook, and keeps a person's own.
  const kept =
    existing.kind === "absent"
      ? {}
      : Object.fromEntries(
          Object.entries(existing.hooks).filter(
            ([event]) =>
              !isKitEvent(event) ||
              event in kit ||
              (event === "UserPromptSubmit" && promptKept) ||
              (event === "Stop" && stopKept),
          ),
        );
  const withHooks = existing.kind === "absent" ? { hooks } : { ...existing.settings, hooks: { ...kept, ...hooks } };
  const rules =
    pin.kind === "exact" && !hooksOnly && atLeast(pin.version, INSTALLED_FORM_SINCE)
      ? commands.session.map(allowRule)
      : [];
  const bareRules = bare ? commands.session.map(bareAllowRule) : [];
  // Rules an earlier init wrote stay where this one writes none, since init takes no rule away: the ending says so.
  const held = heldRules(withHooks, commands.session.map(allowRule));
  const heldBare = bare ? 0 : heldRules(withHooks, commands.session.map(bareAllowRule));
  const allowed = withRules({ settings: withHooks, rules: [...rules, ...bareRules], where });
  if (allowed.kind === "refused") return failUsage(io, { json: false, message: allowed.message });
  const settings = allowed.settings;
  // What every ending that reports on the hooks says of the allow rules, or of why there are none.
  const rulesSentence = (act: "preview" | "write"): string =>
    allowSentence({
      pin,
      hooksOnly,
      rules,
      bareRules,
      added: allowed.added,
      held,
      heldBare,
      act,
      named,
      person: commands.person,
    });
  // A preview of hooks already in place prints the settings as they stand, as any preview prints what it would write; --write reports on standard output, as every write does.
  if (existing.kind === "current" && allowed.added.length === 0) {
    const current = `politburo: ${where} already has the hooks init writes to run @politburo/cli@${named}${rules.length + bareRules.length === 0 ? "" : ", and its allow rules"}. Nothing was written.${byHand("preview")}${belowTop}${rulesSentence("preview")}${guard}\n`;
    if (options.value.write === true) {
      io.stdout(current);
    } else {
      io.stdout(`${visibleJson(settings, 2)}\n`);
      io.stderr(current);
    }
    return EXIT.ok;
  }
  // Escaped as visibleJson does, so text a settings file already held cannot drive the terminal that reads the preview; it parses to the same settings.
  const text = `${visibleJson(settings, 2)}\n`;

  const moved = existing.kind === "found" && existing.replaced.length > 0 ? existing.replaced : undefined;
  // Each version read from the file is an exact version, so it holds nothing a terminal would act on.
  const from =
    moved === undefined
      ? ""
      : `, in place of the hooks it wrote to run @politburo/cli@${moved.join(" and @politburo/cli@")}`;
  const dropped = existing.kind === "found" ? existing.dropped : [];
  const takenAway = (verb: string): string => {
    const [first, second] = dropped;
    if (first === undefined) return "";
    return second === undefined
      ? ` It ${verb} the ${hookName(first.event)} it wrote to run @politburo/cli@${first.version}, since @politburo/cli@${named} has none.`
      : ` It ${verb} the ${hookName(first.event)} it wrote to run @politburo/cli@${first.version} and the ${hookName(second.event)} it wrote to run @politburo/cli@${second.version}, since @politburo/cli@${named} has neither.`;
  };
  // The whole command, version and all: a preview made with --cli-version, or from a checkout, is followed by the same.
  const again = `init --write${flags} --cli-version ${named}`;
  if (options.value.write !== true) {
    io.stdout(text);
    io.stderr(
      `politburo: this is what ${again} would write to ${where}${from}.${takenAway("would take away")} Nothing was written.${byHand("preview")}${belowTop}${rulesSentence("preview")}${guard}\n`,
    );
    return EXIT.ok;
  }
  const written = await writeSettings({
    folder,
    file,
    text,
    replacing: existing.kind === "absent" ? undefined : { mode: existing.mode, bytes: existing.bytes },
  });
  // The command to run again is the one that ran: without --replace it would be refused over the file's own hooks.
  if (written === "changed") {
    return failUsage(io, {
      json: false,
      message: `${where} changed while init ran. Nothing was written: run ${again} again.`,
    });
  }
  if (written !== "written") {
    return failUsage(io, {
      json: false,
      message: `${where} could not be written (${written}). Nothing was changed: put it right and run ${again} again.`,
    });
  }
  const review = here
    ? "Review it: a harness runs the hooks of the folder a session runs in, so every session that runs in this folder runs them."
    : "Review it, and commit it so every session that runs at the repository's top runs them.";
  io.stdout(
    `politburo: wrote the session kit's hooks to ${where}, to run @politburo/cli@${named}${from}.${takenAway("took away")} ${review}${byHand("write")}${belowTop}${rulesSentence("write")}${guard}\n`,
  );
  return EXIT.ok;
}

/**
 * Whether `--replace` changes init's prompt-submit hook joined among a
 * person's own, for a CLI that has the hook: one of another version is
 * moved, and a spare copy is taken away. Claude Code runs identical copies
 * once, so two at one version do not run twice, but copies of two versions
 * both run, and one copy is all init needs.
 */
function movesJoined(given: {
  readonly named: string;
  readonly joinedOther: readonly string[];
  readonly copies: number;
}): boolean {
  return hasPromptHook(given.named) && (given.joinedOther.length > 0 || given.copies > 1);
}

/**
 * What every ending that reports on the hooks says of a person's own
 * prompt-submit hooks, which none of them writes beside: to join init's by
 * hand, that it is joined already, or what becomes of the one joined for
 * another version, or joined more than once (#263).
 */
function promptSentence(given: {
  readonly named: string;
  readonly joined: readonly string[];
  readonly joinedOther: readonly string[];
  /** How many joined hooks there are, of every version. */
  readonly copies: number;
  /** Whether the ending writes, and says what was done, or says what --write would do. */
  readonly act: "preview" | "write";
  readonly mode: "add" | "replace";
  readonly place: "repository" | "here";
  /** ` --hooks-only` or ` --allow-bare` when it was given, else empty, for the commands it names. */
  readonly only: string;
}): string {
  const { named, joined, joinedOther, copies, act, mode, place, only } = given;
  const here = place === "here";
  // Each version read from the file is an exact version, so it holds nothing a terminal would act on.
  const versions = (list: readonly string[]): string => `@politburo/cli@${list.join(" and @politburo/cli@")}`;
  if (!hasPromptHook(named)) {
    return joined.length === 0
      ? ` Its UserPromptSubmit hooks are a person's own, which init leaves as they are: @politburo/cli@${named} has no prompt-submit hook to join to them.`
      : ` Its UserPromptSubmit hooks are a person's own, and init's prompt-submit hook to run ${versions(joined)} is joined among them${timesJoined(copies)}: @politburo/cli@${named} has no prompt-submit hook, so init leaves ${copies > 1 ? "every copy" : "it"} as it is, for a person to take away by hand.`;
  }
  if (movesJoined({ named, joinedOther, copies })) {
    const others = spareCopies(copies);
    if (mode === "add") {
      const command = `init --replace${here ? " --here" : ""}${only} --cli-version ${named}`;
      return copies > 1
        ? ` Its UserPromptSubmit hooks are a person's own, so init leaves them as they are, its prompt-submit hook joined among them ${copies} times to run ${versions(joined)} included: ${command} shows one kept, to run @politburo/cli@${named}, and ${others} taken away, and the same with --write does it.`
        : ` Its UserPromptSubmit hooks are a person's own, so init leaves them as they are, its prompt-submit hook joined among them to run ${versions(joinedOther)} included: ${command} shows that one moved to @politburo/cli@${named}, and the same with --write moves it.`;
    }
    const [move, keep, take] =
      act === "write" ? ["moves", "keeps", "takes away"] : ["would move", "would keep", "would take away"];
    return copies > 1
      ? ` Its UserPromptSubmit hooks are a person's own, which init leaves as they are, but for its prompt-submit hook joined among them ${copies} times to run ${versions(joined)}: it ${keep} one, to run @politburo/cli@${named}, and ${take} ${others}.`
      : ` Its UserPromptSubmit hooks are a person's own, which init leaves as they are, but for its prompt-submit hook joined among them, which it ${move} from ${versions(joinedOther)} to @politburo/cli@${named}.`;
  }
  if (joined.length > 0) {
    return ` Its UserPromptSubmit hooks are a person's own, with init's prompt-submit hook to run @politburo/cli@${named} joined among them, so init leaves them as they are.`;
  }
  return ` Its UserPromptSubmit hooks are a person's own, so init leaves them as they are: for a session to be told when its listener stops, join init's prompt-submit hook to them by hand, from the hooks init${here ? " --here" : ""}${only} --cli-version ${named} prints in a new folder${here ? "" : " after git init there"}.`;
}

/**
 * What every ending that reports on the hooks says of a person's own stop
 * hooks, which none of them writes beside (#538): to join init's by hand, or
 * that it is joined already, at the version given or another. Unlike the
 * prompt-submit hook, one joined for another version is not moved: it is
 * named, for a person to move by hand.
 */
function stopSentence(given: {
  readonly named: string;
  readonly joined: readonly string[];
  readonly place: "repository" | "here";
  /** ` --hooks-only` or ` --allow-bare` when it was given, else empty, for the commands it names. */
  readonly only: string;
}): string {
  const { named, place, only } = given;
  const joined = [...new Set(given.joined)];
  const copies = given.joined.filter((version) => version === named).length;
  const prints = `the hooks init${place === "here" ? " --here" : ""}${only} --cli-version ${named} prints in a new folder${place === "here" ? "" : " after git init there"}`;
  // Each version read from the file is an exact version, so it holds nothing a terminal would act on.
  const others = joined.filter((version) => version !== named);
  const versions = `@politburo/cli@${others.join(" and @politburo/cli@")}`;
  if (!hasStopHook(named)) {
    return joined.length === 0
      ? ` Its Stop hooks are a person's own, which init leaves as they are: @politburo/cli@${named} has no stop hook to join to them.`
      : ` Its Stop hooks are a person's own, and init's stop hook to run @politburo/cli@${joined.join(" and @politburo/cli@")} is joined among them: @politburo/cli@${named} has no stop hook, so init leaves it as it is, for a person to take away by hand.`;
  }
  if (others.length > 0 && copies > 0) {
    return ` Its Stop hooks are a person's own, with init's stop hook to run @politburo/cli@${named} joined among them, so init leaves them as they are, its stop hook to run ${versions} joined among them too: take ${others.length > 1 ? "those" : "that one"} away by hand, since each holds the turn.`;
  }
  if (others.length > 0) {
    return ` Its Stop hooks are a person's own, so init leaves them as they are, its stop hook joined among them to run ${versions} included: for a session to run @politburo/cli@${named}'s, put the one from ${prints} in its place by hand.`;
  }
  if (copies > 1) {
    return ` Its Stop hooks are a person's own, with init's stop hook to run @politburo/cli@${named} joined among them${timesJoined(copies)}, so init leaves them as they are: take away ${spareCopies(copies)} by hand, since each holds the turn.`;
  }
  if (joined.length > 0) {
    return ` Its Stop hooks are a person's own, with init's stop hook to run @politburo/cli@${named} joined among them, so init leaves them as they are.`;
  }
  return ` Its Stop hooks are a person's own, so init leaves them as they are: for a session to be held once at a turn's end while its listener is not running, join init's stop hook to them by hand, from ${prints}.`;
}

/** The path with every link resolved, or as given when it cannot be resolved, such as a home folder that does not exist. */
async function realOrAsGiven(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (isAbsent(error)) return path;
    throw error;
  }
}

/**
 * Find the nearest folder holding `.git`, starting at `start` and walking
 * upwards. When given, `searchRoot` is the last folder checked.
 */
async function repositoryTop(start: string, searchRoot?: string): Promise<string | undefined> {
  let folder = start;
  for (;;) {
    try {
      // A folder in a checkout, or a file in a worktree or a submodule: either marks the top.
      await lstat(join(folder, ".git"));
      return folder;
    } catch (error) {
      if (!isAbsent(error)) throw error;
    }
    if (folder === searchRoot || folder === parse(folder).root) return undefined;
    folder = dirname(folder);
  }
}

type Existing =
  | { readonly kind: "absent" }
  | {
      readonly kind: "found";
      /** Whether the file's UserPromptSubmit hooks are a person's own, which init leaves as they are. */
      readonly promptKept: boolean;
      /** The versions of init's prompt-submit hooks a person joined among their own, each once. */
      readonly joined: readonly string[];
      /** Those of them that `--replace` would move: none for a CLI without the hook. */
      readonly joinedOther: readonly string[];
      /** How many joined hooks there are, of every version: `--replace` keeps one. */
      readonly copies: number;
      /** Whether the file's Stop hooks are a person's own, which init leaves as they are. */
      readonly stopKept: boolean;
      /** The versions of init's stop hooks a person joined among their own, one for each copy, so a spare copy can be named. */
      readonly stopJoined: readonly string[];
      /** init's own hooks of events a CLI without them takes away, with the version each ran, if any are there. */
      readonly dropped: readonly { readonly event: JoinedEvent; readonly version: string }[];
      readonly settings: Readonly<Record<string, unknown>>;
      readonly hooks: Readonly<Record<string, unknown>>;
      readonly mode: number;
      readonly bytes: Uint8Array;
      /** The versions the hooks it replaces ran, each once, in the order of the events. */
      readonly replaced: readonly string[];
    }
  | {
      readonly kind: "current";
      readonly mode: number;
      readonly bytes: Uint8Array;
      readonly promptKept: boolean;
      readonly joined: readonly string[];
      readonly joinedOther: readonly string[];
      readonly copies: number;
      readonly stopKept: boolean;
      readonly stopJoined: readonly string[];
      readonly settings: Readonly<Record<string, unknown>>;
      readonly hooks: Readonly<Record<string, unknown>>;
    }
  | { readonly kind: "refused"; readonly message: string };

/** The settings already there, if any, and whether `init` may add the hooks to them. */
async function readExisting(given: {
  readonly folder: string;
  readonly file: string;
  /** Whether hooks exactly as an `init` wrote them may be replaced, or only a file without the kit's events is taken. */
  readonly mode: "add" | "replace";
  readonly named: string;
  /** Where init writes: the repository's top, or with `--here` the folder it runs in, which the commands it names say again. */
  readonly place: "repository" | "here";
  /** The sentence that names --here, when init runs below the repository's top, for the refusal that leaves the top's hooks as they are; else empty. */
  readonly belowTop: string;
  /** ` --hooks-only` or ` --allow-bare` when it was given, else empty, for every command the refusals name. */
  readonly only: string;
}): Promise<Existing> {
  const { folder, file, mode: taking, named, place, only, belowTop } = given;
  const where = visibleLine(file);
  // A link could lead anywhere, the person's own settings included: init writes only through plain folders and files.
  const folderKind = await kindOf(folder);
  if (folderKind === "absent") return { kind: "absent" };
  if (folderKind !== "folder") {
    return {
      kind: "refused",
      message: `${visibleLine(folder)} is not a plain folder (it is ${folderKind}): ${place === "here" ? "init writes only through plain folders in the folder it runs in" : "init writes only into a folder of the repository's own"}.`,
    };
  }
  const fileKind = await kindOf(file);
  if (fileKind === "absent") return { kind: "absent" };
  if (fileKind !== "file") {
    return {
      kind: "refused",
      message: `${where} is not a plain file (it is ${fileKind}): ${place === "here" ? "init writes only plain files in the folder it runs in" : "init writes only a file of the repository's own"}.`,
    };
  }
  const bytes = new Uint8Array(await readFile(file));
  const mode = (await lstat(file)).mode & 0o777;
  const text = utf8Text(bytes);
  let value: unknown;
  try {
    value = text === undefined ? undefined : JSON.parse(text);
  } catch {
    value = undefined;
  }
  if (!isObject(value)) {
    return {
      kind: "refused",
      message: `${where} does not read as a JSON object of settings: put it right, or add the hooks init prints to it by hand.`,
    };
  }
  const hooks = Object.hasOwn(value, "hooks") ? value.hooks : {};
  if (!isObject(hooks)) {
    return { kind: "refused", message: `${where} has hooks that are not an object: put them right first.` };
  }
  // A person's own prompt-submit or Stop hooks are left aside: the other events are written, and init's hook for each joined by hand.
  const promptKept =
    Object.hasOwn(hooks, "UserPromptSubmit") && ownVersion("UserPromptSubmit", hooks.UserPromptSubmit) === undefined;
  const joined = promptKept ? joinedVersions("UserPromptSubmit", hooks.UserPromptSubmit) : [];
  // A joined hook of another version, which --replace moves, for a CLI that has the hook.
  const joinedOther = hasPromptHook(named) ? joined.filter((version) => version !== named) : [];
  const copies = promptKept ? joinedCopies(hooks.UserPromptSubmit) : 0;
  const moves = movesJoined({ named, joinedOther, copies });
  // A person's own stop hooks are left aside the same way, init's own joined among them named but never moved (#538).
  const stopKept = Object.hasOwn(hooks, "Stop") && ownVersion("Stop", hooks.Stop) === undefined;
  // Every copy, repeats included, so the ending can name a spare one.
  const stopJoined = stopKept
    ? hooksIn(hooks.Stop).flatMap((hook) => {
        const version = joinedVersion("Stop", hook);
        return version === undefined ? [] : [version];
      })
    : [];
  const writes: Readonly<Partial<Record<KitEvent, unknown>>> = hooksFor(named);
  const events = KIT_EVENTS.filter(
    (event) => !(promptKept && event === "UserPromptSubmit") && !(stopKept && event === "Stop"),
  );
  const taken = events.filter((event) => Object.hasOwn(hooks, event));
  const own = taken.map((event) => ({ event, version: ownVersion(event, hooks[event]) }));
  const others = own.filter(({ version }) => version === undefined).map(({ event }) => event);
  const versions = [...new Set(own.flatMap(({ version }) => (version === undefined ? [] : [version])))];
  if (others.length > 0) {
    // Without --replace every event taken is named, so removing what the refusal names is enough to go on.
    const what =
      taking === "replace"
        ? `hooks for ${others.join(" and ")} that are not exactly the ones init writes, so init --replace leaves them alone and writes nothing`
        : `hooks for ${taken.join(" and ")}, and init never merges into them`;
    return {
      kind: "refused",
      // Below the top the --here command is the other way, not a second step: it leaves the top's hooks alone.
      // --replace stays in the command when it was given, as the other event may still hold init's own hooks of another version.
      message: `${where} already has ${what}. To join them by hand, see the hooks init would write by running init${place === "here" ? " --here" : ""}${only} --cli-version ${named} in a new folder${place === "here" ? "" : " after git init there"}; or remove them and run init${taking === "replace" ? " --replace" : ""}${place === "here" ? " --here" : ""}${only} --cli-version ${named} again.${belowTop === "" ? "" : ` A session that runs in this folder, below the repository's top, runs none of them: to serve it alone, leave those hooks as they are and run init --write --here${only} --cli-version ${named} in this folder instead.`}`,
    };
  }
  // Every event already holds what this init would write, and no event it does not write holds its hooks (an
  // older CLI's has no prompt-submit hook): there is nothing to replace, but for a hook joined by hand for another
  // version or joined more than once, which only --replace moves, and which the ending names otherwise.
  if ((!moves || taking === "add") && events.every((event) => isDeepStrictEqual(hooks[event], writes[event])))
    return {
      kind: "current",
      mode,
      bytes,
      promptKept,
      joined,
      joinedOther,
      copies,
      stopKept,
      stopJoined,
      settings: value,
      hooks,
    };
  // init's own prompt-submit and stop hooks, which a CLI without each has nothing to put in place of.
  const dropped = own.flatMap(({ event, version }) =>
    version === undefined || writes[event] !== undefined || (event !== "UserPromptSubmit" && event !== "Stop")
      ? []
      : [{ event, version }],
  );
  if (taken.length > 0 && taking === "add") {
    // What --replace does to init's prompt-submit hook joined among a person's own, which the ordinary upgrade meets.
    const joinedNote = !hasPromptHook(named)
      ? joined.length === 0
        ? ""
        : ` That leaves init's prompt-submit hook to run @politburo/cli@${joined.join(" and @politburo/cli@")}, joined among a person's own UserPromptSubmit hooks${timesJoined(copies)}, ${copies > 1 ? "every copy " : ""}as it is, since @politburo/cli@${named} has none, for a person to take away by hand.`
      : !moves
        ? ""
        : copies > 1
          ? ` That also keeps one of the ${copies} copies of init's prompt-submit hook joined among a person's own UserPromptSubmit hooks, to run @politburo/cli@${named}, and takes away ${spareCopies(copies)}.`
          : ` That also moves init's prompt-submit hook joined among a person's own UserPromptSubmit hooks from @politburo/cli@${joinedOther.join(" and @politburo/cli@")} to @politburo/cli@${named}.`;
    // An earlier init's hooks with no stop hook beside them, for a CLI that has one: --replace is how it is added (#538).
    const addsStop =
      writes.Stop !== undefined && !Object.hasOwn(hooks, "Stop")
        ? ` That also adds the stop hook, which holds a session's turn once while its listener is not running, and which those hooks lack.`
        : "";
    return {
      kind: "refused",
      message: `${where} already has the hooks init writes, to run @politburo/cli@${versions.join(" and @politburo/cli@")}. Run init --replace${place === "here" ? " --here" : ""}${only} --cli-version ${named} to see the hooks for @politburo/cli@${named} it would put in their place, keeping every other setting, then the same with --write to write them.${addsStop}${droppedRefusal(dropped, named)}${joinedNote}${belowTop}`,
    };
  }
  // An event that already holds what this init writes is kept, not replaced, so its version is not one moved from.
  const replaced = [
    ...new Set(
      own.flatMap(({ event, version }) =>
        version === undefined || writes[event] === undefined || isDeepStrictEqual(hooks[event], writes[event])
          ? []
          : [version],
      ),
    ),
  ];
  return {
    kind: "found",
    promptKept,
    joined,
    joinedOther,
    copies,
    settings: value,
    hooks,
    mode,
    bytes,
    replaced,
    stopKept,
    stopJoined,
    dropped,
  };
}

/** The name `init`'s endings give the hook of an event a person may keep as their own. */
function hookName(event: JoinedEvent): string {
  return `${JOINED_COMMANDS[event]} hook`;
}

/** What a refusal says of init's own hooks that `--replace` takes away for a CLI without them, if any. */
function droppedRefusal(dropped: readonly { readonly event: JoinedEvent }[], named: string): string {
  const [first, second] = dropped;
  if (first === undefined) return "";
  return second === undefined
    ? ` @politburo/cli@${named} has no ${hookName(first.event)}, so that takes away the one init wrote.`
    : ` @politburo/cli@${named} has neither a ${hookName(first.event)} nor a ${hookName(second.event)}, so that takes away the ones init wrote.`;
}

/** The file at the repository's top whose dependencies say whether a copy of the CLI is installed there. */
const PACKAGE_FILE = "package.json";

/** The dependency kinds `init` reads the CLI's pin from: a copy installed either way is at `./node_modules/.bin`. */
const DEPENDENCY_KINDS = ["dependencies", "devDependencies"] as const;

/** What `package.json` says of `@politburo/cli`: an exact version, a range or anything else, or nothing. */
type Pin =
  | { readonly kind: "exact"; readonly version: string }
  | { readonly kind: "inexact" }
  | { readonly kind: "none" };

/**
 * How `package.json` names the CLI. Only an exact version fixes, with the
 * lockfile, what the allow rules let a session run; a range, a tag or a
 * path does not. A file that is not plain or does not read names nothing,
 * as no file does: `init` reads it, never writes it.
 */
async function pinnedCli(file: string): Promise<Pin> {
  if ((await kindOf(file)) !== "file") return { kind: "none" };
  const text = utf8Text(new Uint8Array(await readFile(file)));
  let value: unknown;
  try {
    value = text === undefined ? undefined : JSON.parse(text);
  } catch {
    return { kind: "none" };
  }
  if (!isObject(value)) return { kind: "none" };
  const named = DEPENDENCY_KINDS.flatMap((kind) => {
    const dependencies = Object.hasOwn(value, kind) ? value[kind] : undefined;
    return isObject(dependencies) && Object.hasOwn(dependencies, CLI_PACKAGE) ? [dependencies[CLI_PACKAGE]] : [];
  });
  if (named.length === 0) return { kind: "none" };
  const [first] = named;
  // Named in both with two versions, it is not one version the repository fixes.
  return typeof first === "string" && exactVersion(first) && named.every((each) => each === first)
    ? { kind: "exact", version: first }
    : { kind: "inexact" };
}

/** npm's own settings file at the repository's top, which npx run there reads. */
const NPMRC_FILE = ".npmrc";

/**
 * The `.npmrc` of the folder npm takes as its project when run in `start`,
 * unless a workspace above names that folder: the nearest folder from `start`
 * upwards that holds `package.json` as a file or `node_modules` as a folder,
 * through a link or not, as npm's config looks, or `start` itself where none
 * does (#334). A workspace root above is left to the session-start hook,
 * which asks `npm prefix` once npx has failed: matching npm's workspace patterns
 * here would disagree with npm somewhere, and a pattern that does not read
 * once stopped init writing anything (the second review of PR #336).
 */
async function projectNpmrc(start: string): Promise<string> {
  for (let folder = start; ; folder = dirname(folder)) {
    if (
      (await followed(join(folder, PACKAGE_FILE))) === "file" ||
      (await followed(join(folder, "node_modules"))) === "folder"
    ) {
      return join(folder, NPMRC_FILE);
    }
    if (folder === parse(folder).root) return join(start, NPMRC_FILE);
  }
}

/** What a path is once its links are followed; anything that cannot be read, a dangling link among them, as npm reads it, absent. */
async function followed(path: string): Promise<"folder" | "file" | "absent"> {
  try {
    const found = await stat(path);
    if (found.isDirectory()) return "folder";
    return found.isFile() ? "file" : "absent";
  } catch (error) {
    if (isFileSystemError(error)) return "absent";
    throw error;
  }
}

/**
 * The `min-release-age` a folder's `.npmrc` sets, as its text, when it sets
 * one of plain digits that is not 0: npx run there refuses a release younger
 * than that many days, cached or not, the hooks' own included (#334). npm
 * reads the file as ini, the last setting of a key winning, a value in
 * matching quotes unquoted and any other cut at its first `;` or `#`; a line
 * that does not read is passed over, as is a file that is not UTF-8 or that
 * cannot be read, since this only adds a sentence and npm itself decides.
 */
async function releaseAgeOf(file: string): Promise<string | undefined> {
  if ((await kindOf(file)) !== "file") return undefined;
  const text = await readFile(file).then(
    (bytes) => utf8Text(new Uint8Array(bytes)),
    (error: unknown) => {
      if (isFileSystemError(error)) return undefined;
      throw error;
    },
  );
  if (text === undefined) return undefined;
  let age: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const setting = /^\s*min-release-age\s*=(.*)$/.exec(line);
    if (setting === null) continue;
    const value = (setting[1] ?? "").trim();
    const quoted = /^(["'])(.*)\1$/.exec(value);
    age = quoted === null ? (value.split(/[;#]/, 1)[0] ?? "").trim() : quoted[2];
  }
  return age !== undefined && /^\d+(\.\d+)?$/.test(age) && Number(age) > 0 ? age : undefined;
}

/**
 * What init says of a folder whose nearest project `.npmrc` refuses young releases,
 * after all else it says; else empty. npm from 11.10 applies the setting, an
 * earlier one ignores it, and init cannot see which npm the sessions run, so
 * the sentence names the version. Where `package.json` pins the CLI, npx runs
 * the copy installed there, so what the guard refuses is the install, and the
 * version to lower is the pin.
 */
function youngGuardSentence(given: {
  readonly age: string | undefined;
  readonly file: string;
  readonly pinned: string | undefined;
}): string {
  const { age, file, pinned } = given;
  if (age === undefined) return "";
  const days = Number(age) === 1 ? "1 day" : `${age} days`;
  const said = `\npolitburo: the ${NPMRC_FILE} npm reads here (${visibleLine(file)}) sets min-release-age to ${days}, so npm from 11.10 refuses a release of ${CLI_PACKAGE} younger than that`;
  const workspace = ` Where a workspace above names the folder that holds it, npm reads the workspace root's ${NPMRC_FILE} instead, and the session-start hook gives the setting npm applies, if there is one, once npx has failed.`;
  return pinned === undefined
    ? `${said}, the hooks' own included: until the version the hooks run is that old, the session-start hook says it could not start the CLI, so where it is younger, name an older version with --cli-version.${workspace}`
    : `${said}, so it installs no ${CLI_PACKAGE}@${pinned} until it is that old, and where none is installed, the session-start hook says it could not start the CLI: where it is younger, pin an older version in ${PACKAGE_FILE} and install it.${workspace}`;
}

/** The package the rules allow, as `package.json` names it. */
const CLI_PACKAGE = "@politburo/cli";

/**
 * The settings with the allow rules added after the person's own, each once,
 * and none of theirs changed or moved: what is already there is not added
 * again, so a second `init` adds nothing. Settings whose permissions or
 * allow list are not what Claude Code reads are refused, not put right.
 */
function withRules(given: {
  readonly settings: Readonly<Record<string, unknown>>;
  readonly rules: readonly string[];
  readonly where: string;
}):
  | { readonly kind: "ready"; readonly settings: Readonly<Record<string, unknown>>; readonly added: readonly string[] }
  | { readonly kind: "refused"; readonly message: string } {
  const { settings, rules, where } = given;
  if (rules.length === 0) return { kind: "ready", settings, added: [] };
  const permissions = Object.hasOwn(settings, "permissions") ? settings.permissions : {};
  if (!isObject(permissions)) {
    return { kind: "refused", message: `${where} has permissions that are not an object: put them right first.` };
  }
  const allow = Object.hasOwn(permissions, "allow") ? permissions.allow : [];
  if (!Array.isArray(allow) || !allow.every((rule) => typeof rule === "string")) {
    return {
      kind: "refused",
      message: `${where} has a permissions.allow that is not a list of rules: put it right first.`,
    };
  }
  const added = rules.filter((rule) => !allow.includes(rule));
  if (added.length === 0) return { kind: "ready", settings, added };
  return {
    kind: "ready",
    settings: { ...settings, permissions: { ...permissions, allow: [...allow, ...added] } },
    added,
  };
}

/**
 * How many of `rules` the settings' allow list already holds, none where
 * the settings hold no list of rules that reads.
 */
function heldRules(settings: Readonly<Record<string, unknown>>, rules: readonly string[]): number {
  const permissions = Object.hasOwn(settings, "permissions") ? settings.permissions : undefined;
  if (!isObject(permissions) || !Object.hasOwn(permissions, "allow")) return 0;
  const allow = permissions.allow;
  if (!Array.isArray(allow)) return 0;
  return rules.filter((rule) => allow.includes(rule)).length;
}

/**
 * What an ending says of the allow rules: which commands they let a session
 * run without a classifier's judgement, that a message's text is then sent
 * unjudged, that a session's commands can act as a person where an owner
 * token is in its environment or in a file it can read, and which commands
 * they never allow; or, where it writes none, on a line of its own, that
 * --hooks-only writes none or, without it, how to have them, and that rules
 * an earlier init wrote are still there. Bare rules, written with
 * --allow-bare, are said to name no version and to trust whatever
 * `politburo` the `PATH` finds first; ones an earlier init wrote are said to
 * be still there when this one is not asked for them.
 */
function allowSentence(given: {
  readonly pin: Pin;
  readonly hooksOnly: boolean;
  readonly rules: readonly string[];
  /** The rules for plain `politburo` that --allow-bare writes, else none. */
  readonly bareRules: readonly string[];
  readonly added: readonly string[];
  /** How many of the rules init would write the settings hold already, which a run that writes none leaves there. */
  readonly held: number;
  /** How many bare rules an earlier init wrote the settings hold, where this one was not asked for them. */
  readonly heldBare: number;
  readonly act: "preview" | "write";
  readonly named: string;
  /** The commands a person runs, which the rules never allow. */
  readonly person: readonly string[];
}): string {
  const { pin, hooksOnly, rules, bareRules, added, held, heldBare, act, named, person } = given;
  const heldPlain =
    heldBare === 0
      ? ""
      : ` ${heldBare === 1 ? "One allow rule" : `${heldBare} allow rules`} for a session's commands run as ${BARE_CLI}, which an earlier init --allow-bare wrote, ${heldBare === 1 ? "is" : "are"} still in its permissions.allow, since init takes no rule away: remove ${heldBare === 1 ? "it" : "them"} by hand if a session is no longer to run them unjudged.`;
  // Bare rules alone still leave the pin's reason for no installed rules, and those an earlier init wrote, to be said.
  return `${rulesWritten({ rules, bareRules, added, act, person }) ?? ""}${rules.length === 0 ? noRules({ pin, hooksOnly, held, named, bare: bareRules.length > 0 }) : ""}${heldPlain}`;
}

/** What an ending says of the rules it writes, where it writes any. */
function rulesWritten(given: {
  readonly rules: readonly string[];
  readonly bareRules: readonly string[];
  readonly added: readonly string[];
  readonly act: "preview" | "write";
  readonly person: readonly string[];
}): string | undefined {
  const { rules, bareRules, added, act, person } = given;
  if (rules.length === 0 && bareRules.length === 0) return undefined;
  const verb = (list: readonly string[]): string =>
    !added.some((rule) => list.includes(rule)) ? "already allow" : act === "write" ? "now allow" : "would allow";
  const unjudged =
    "without a harness's classifier judging them, so the text of a message a session sends is not looked at before it goes";
  const installed =
    rules.length === 0
      ? ""
      : ` Its allow rules ${verb(rules)} a session's commands, each run as ${INSTALLED_CLI} <command>, ${unjudged}.`;
  const plain =
    bareRules.length === 0
      ? ""
      : ` Its allow rules for ${BARE_CLI} ${verb(bareRules)} ${rules.length === 0 ? `a session's commands, each run as ${BARE_CLI} <command>, ${unjudged}` : `the same commands run as ${BARE_CLI} <command>`}. These name no version: they trust whatever ${BARE_CLI} comes first on the PATH of the shell a session runs in, another tool's or another version's as well as this one.`;
  const never = `${person.slice(0, -1).join(", ")} and ${person.at(-1) ?? ""}`;
  return `${installed}${plain} A session's commands can act as a person where an owner token or a person token is in its environment or in a file it can read, so keep both kinds out of the environment of a session that runs under these rules, and out of any file it can read. They never allow the commands that change the team, the deployment's people or settings: ${never}.`;
}

/** What an ending that writes no rules says: that --hooks-only writes none, or how to have them, and that rules an earlier init wrote are still there. */
function noRules(given: {
  readonly pin: Pin;
  readonly hooksOnly: boolean;
  readonly held: number;
  readonly named: string;
  /** Whether bare rules were written beside none of the installed form, so the sentence names the form it writes none for. */
  readonly bare: boolean;
}): string {
  const { pin, hooksOnly, held, named, bare } = given;
  const none = bare ? `no allow rules for ${INSTALLED_CLI}` : "no allow rules";
  const judged = bare ? `a session's commands run as ${INSTALLED_CLI}` : "a session's commands";
  // Said wherever init writes none: a person who declined the rules, or whose pin no longer has them, may think them gone.
  const remaining =
    held === 0
      ? ""
      : ` ${held === 1 ? "One allow rule" : `${held} allow rules`} for a session's commands, which an earlier init wrote, ${held === 1 ? "is" : "are"} still in its permissions.allow, since init takes no rule away: remove ${held === 1 ? "it" : "them"} by hand if a session is no longer to run its commands unjudged.`;
  // Asked for whatever the pin, so no command init names drops the option.
  if (hooksOnly) return ` With --hooks-only it writes no allow rules.${remaining}`;
  const since = releaseText(INSTALLED_FORM_SINCE);
  if (pin.kind === "exact") {
    return `\npolitburo: ${PACKAGE_FILE} pins ${CLI_PACKAGE} at ${pin.version}, whose kit prints a session's commands in a form the allow rules do not match, so init writes ${none}: to have them, raise the pin to "${CLI_PACKAGE}": "${since}" or later, install it and run init again.${remaining}`;
  }
  // A version before the installed form would get no rules once pinned, so the floor is named in its place.
  const version = atLeast(named, INSTALLED_FORM_SINCE) ? `"${named}"` : `"${since}" or later`;
  return pin.kind === "inexact"
    ? `\npolitburo: ${PACKAGE_FILE} names ${CLI_PACKAGE} at no one exact version, so init writes ${none} and a harness's classifier may judge ${judged}: to have them allowed, pin it, as "${CLI_PACKAGE}": ${version}, install it and run init again.${remaining}`
    : `\npolitburo: init writes ${none}, so a harness's classifier may judge ${judged}: to have them allowed, add "${CLI_PACKAGE}": ${version} to ${PACKAGE_FILE}'s devDependencies, install it and run init again.${remaining}`;
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What is at a path, without following a link. */
async function kindOf(path: string): Promise<"absent" | "folder" | "file" | "a link" | "something else"> {
  try {
    const found = await lstat(path);
    if (found.isSymbolicLink()) return "a link";
    if (found.isDirectory()) return "folder";
    if (found.isFile()) return "file";
    return "something else";
  } catch (error) {
    if (isAbsent(error)) return "absent";
    throw error;
  }
}

/**
 * Writes the settings whole into a temporary file beside them, then moves it
 * into place, so neither a reader nor a failed write ever leaves half a file:
 * a new file by a hard link, which fails where a file was created in the
 * meantime rather than write over it, and a file read before by a rename,
 * with that file's own mode, so settings kept private stay so. A file that no
 * longer holds what was read is left as it is ("changed"): read again just
 * before the rename, which narrows the window and is no lock.
 * The error's code is returned, never its message, which holds the path.
 */
async function writeSettings(given: {
  readonly folder: string;
  readonly file: string;
  readonly text: string;
  readonly replacing: { readonly mode: number; readonly bytes: Uint8Array } | undefined;
}): Promise<"written" | "changed" | string> {
  const { folder, file, text, replacing } = given;
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await mkdir(folder, { recursive: true });
    try {
      // Created no wider than the file it replaces, and set to its mode before anything is written.
      const handle = await open(temporary, "wx", replacing === undefined ? 0o644 : 0o600);
      try {
        if (replacing !== undefined) await handle.chmod(replacing.mode);
        await handle.writeFile(text);
      } finally {
        await handle.close();
      }
      if (replacing === undefined) {
        await link(temporary, file);
      } else {
        const now = new Uint8Array(await readFile(file));
        if (!sameBytes(now, replacing.bytes)) return "changed";
        await rename(temporary, file);
      }
    } finally {
      // Gone after a rename; the link's second name, or a failed write's leftover, otherwise.
      await rm(temporary, { force: true });
    }
    return "written";
  } catch (error) {
    return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "unknown";
  }
}

function sameBytes(one: Uint8Array, other: Uint8Array): boolean {
  return one.length === other.length && one.every((byte, index) => byte === other[index]);
}
