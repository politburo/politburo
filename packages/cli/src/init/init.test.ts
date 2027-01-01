import { execFile, execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { EXIT } from "../exit-code/exit-code.ts";
import type { Io } from "../io/io.ts";
import { thisMachine } from "../machine/machine.ts";
import { run } from "../run/run.ts";
import {
  hasPromptHook,
  hasStopHook,
  hookCommands,
  kitHooks,
  PROMPT_SUBMIT_TIMEOUT,
  SESSION_START_TIMEOUT,
  STOP_TIMEOUT,
  TOOL_USE_TIMEOUT,
} from "./init.ts";

// `init` in-process, in a repository of a temporary folder, and the command
// lines it writes run through a real shell with a fake `npx` on the PATH, so
// no test reaches npm or starts the published CLI.

const VERSION = "1.4.2";

let temporary: string;
let root: string;
let repository: string;
let home: string;
// A known umask, since the modes tested are the ones open and chmod give under it.
let umaskBefore: number;

beforeEach(() => {
  umaskBefore = process.umask(0o022);
  // The real path, as the shell's `pwd` gives it where the temporary folder is reached through a link.
  temporary = realpathSync(mkdtempSync(join(tmpdir(), "politburo-init-")));
  root = join(temporary, "root");
  home = join(root, "user-home");
  repository = join(root, "repository");
  mkdirSync(home, { recursive: true });
  mkdirSync(join(repository, ".git"), { recursive: true });
  // A project folder of the test's own above the repository, so init's walk to npm's project never reads what lies above the temporary folder.
  // No test therefore reaches the walk's fallback, a folder with neither name anywhere above, which reads the start folder's own .npmrc.
  writeFileSync(join(root, "package.json"), "{}\n");
});
afterEach(() => {
  process.umask(umaskBefore);
  rmSync(temporary, { recursive: true, force: true });
});

type Ran = { readonly exit: number; readonly stdout: string; readonly stderr: string };

/** Runs the CLI in-process in the folder given, as the version given. */
async function cli(argv: readonly string[], given: { readonly cwd?: string; readonly version?: string } = {}) {
  let stdout = "";
  let stderr = "";
  const io: Io = {
    argv,
    env: {},
    stdinIsTerminal: false,
    stdin: () => Promise.reject(new Error("init never reads standard input")),
    stdout: (text) => {
      stdout += text;
    },
    print: (text) => {
      io.stdout(text);
      return Promise.resolve("written");
    },
    stderr: (text) => {
      stderr += text;
    },
    home,
    cwd: given.cwd ?? repository,
    repositorySearchRoot: root,
    sleep: () => Promise.resolve(),
    now: () => 0,
    interrupt: new AbortController().signal,
    cli: "node /checkout/packages/cli/src/main.ts",
    machine: thisMachine(),
    startDetached: () => {
      throw new Error("init starts nothing");
    },
    newCommandId: () => {
      throw new Error("init calls no server");
    },
  };
  const exit = await run(io, given.version ?? VERSION);
  return { exit, stdout, stderr } satisfies Ran;
}

const settingsFile = (): string => join(repository, ".claude", "settings.json");
/** The sentence every ending that reports on the top's hooks adds, run below the repository's top. */
const belowTopSentence = (version: string): string =>
  ` A session that runs in this folder, below the repository's top, runs none of them: for it, also run init --write --here --cli-version ${version} in this folder.`;
const kitText = (version = VERSION): string => `${JSON.stringify({ hooks: kitHooks(version) }, null, 2)}\n`;
/** The two events init writes for a CLI older than the prompt-submit hook, which 0.7.0 brought (#263). */
const olderKit = (version: string) => {
  const { SessionStart, PostToolUse } = kitHooks(version);
  return { SessionStart, PostToolUse };
};
/** The three events init writes for a CLI older than the stop hook, the first release after 0.25.0's (#538). */
const promptKit = (version: string) => {
  const { SessionStart, PostToolUse, UserPromptSubmit } = kitHooks(version);
  return { SessionStart, PostToolUse, UserPromptSubmit };
};
/** What a refusal of an earlier init's hooks adds for a CLI that has the stop hook, which they lack (#538). */
const ADDS_STOP =
  " That also adds the stop hook, which holds a session's turn once while its listener is not running, and which those hooks lack.";
/** What every ending that reports on the hooks says beside a person's own Stop hooks, none of init's joined (#538). */
const stopByHand = (version: string, here: "here" | "repository" = "repository"): string =>
  ` Its Stop hooks are a person's own, so init leaves them as they are: for a session to be held once at a turn's end while its listener is not running, join init's stop hook to them by hand, from the hooks init${here === "here" ? " --here" : ""} --cli-version ${version} prints in a new folder${here === "here" ? "" : " after git init there"}.`;

/** The line init adds where package.json pins no copy of the CLI, so it writes no allow rules. */
function noRules(version: string): string {
  // A version before 0.9.0 prints npx in its kit, which no rule matches, so init names 0.9.0 instead.
  const [major = 0, minor = 0] = version.split(".").map(Number);
  const pinned = major === 0 && minor < 9 ? `"0.9.0" or later` : `"${version}"`;
  return `\npolitburo: init writes no allow rules, so a harness's classifier may judge a session's commands: to have them allowed, add "@politburo/cli": ${pinned} to package.json's devDependencies, install it and run init again.`;
}

describe("init", () => {
  it("prints the settings it would write, and writes nothing, without --write", async () => {
    const ran = await cli(["init"]);

    expect(ran).toEqual({
      exit: EXIT.ok,
      stdout: kitText(),
      stderr: `politburo: this is what init --write --cli-version ${VERSION} would write to ${settingsFile()}. Nothing was written.${noRules(VERSION)}\n`,
    });
    expect(existsSync(join(repository, ".claude"))).toBe(false);
  });

  describe("in a repository whose .npmrc refuses young releases (#334)", () => {
    const WORKSPACE_ABOVE =
      " Where a workspace above names the folder that holds it, npm reads the workspace root's .npmrc instead, and the session-start hook gives the setting npm applies, if there is one, once npx has failed.";
    const guard = (days: string, file = ".npmrc"): string =>
      `\npolitburo: the .npmrc npm reads here (${file}) sets min-release-age to ${days}, so npm from 11.10 refuses a release of @politburo/cli younger than that, the hooks' own included: until the version the hooks run is that old, the session-start hook says it could not start the CLI, so where it is younger, name an older version with --cli-version.${WORKSPACE_ABOVE}`;

    // The repository is npm's project, so nothing above the temporary folder decides what these tests read.
    beforeEach(() => {
      writeFileSync(join(repository, "package.json"), "{}\n");
    });

    it("says so after everything else, in the preview and when it writes", async () => {
      writeFileSync(join(repository, ".npmrc"), "registry=https://registry.example/\nmin-release-age = 2\n");

      const previewed = await cli(["init"]);
      const ran = await cli(["init", "--write"]);

      expect(previewed).toEqual({
        exit: EXIT.ok,
        stdout: kitText(),
        stderr: `politburo: this is what init --write --cli-version ${VERSION} would write to ${settingsFile()}. Nothing was written.${noRules(VERSION)}${guard("2 days")}\n`,
      });
      expect(ran).toEqual({
        exit: EXIT.ok,
        stdout: `politburo: wrote the session kit's hooks to ${settingsFile()}, to run @politburo/cli@${VERSION}. Review it, and commit it so every session that runs at the repository's top runs them.${noRules(VERSION)}${guard("2 days")}\n`,
        stderr: "",
      });
    });

    it("says so where the hooks are already in place, in the preview and with --write", async () => {
      writeFileSync(join(repository, ".npmrc"), "min-release-age=2\n");
      expect((await cli(["init", "--write"])).exit).toBe(EXIT.ok);
      const current = `politburo: ${settingsFile()} already has the hooks init writes to run @politburo/cli@${VERSION}. Nothing was written.${noRules(VERSION)}${guard("2 days")}\n`;

      expect(await cli(["init"])).toEqual({ exit: EXIT.ok, stdout: kitText(), stderr: current });
      expect(await cli(["init", "--write"])).toEqual({ exit: EXIT.ok, stdout: current, stderr: "" });
    });

    it("names the pin to lower, and no --cli-version, where package.json pins the CLI", async () => {
      writeFileSync(join(repository, ".npmrc"), "min-release-age=2\n");
      writeFileSync(
        join(repository, "package.json"),
        JSON.stringify({ devDependencies: { "@politburo/cli": VERSION } }),
      );

      const ran = await cli(["init"]);

      expect(ran.exit).toBe(EXIT.ok);
      expect(ran.stderr).toMatch(
        new RegExp(
          `\\npolitburo: the \\.npmrc npm reads here \\(\\.npmrc\\) sets min-release-age to 2 days, so npm from 11\\.10 refuses a release of @politburo/cli younger than that, so it installs no @politburo/cli@${VERSION.replaceAll(".", "\\.")} until it is that old, and where none is installed, the session-start hook says it could not start the CLI: where it is younger, pin an older version in package\\.json and install it\\. Where a workspace above names the folder that holds it, npm reads the workspace root's \\.npmrc instead, and the session-start hook gives the setting npm applies, if there is one, once npx has failed\\.\\n$`,
        ),
      );
      expect(ran.stderr).not.toContain("with --cli-version.");
    });

    it("reads the .npmrc of the folder npm takes as its project, which --here may be below", async () => {
      writeFileSync(join(repository, ".npmrc"), "min-release-age=2\n");
      writeFileSync(join(repository, "package.json"), "{}\n");
      const docs = join(repository, "docs");
      const app = join(repository, "app");
      const modules = join(repository, "tool");
      mkdirSync(docs);
      mkdirSync(app);
      mkdirSync(join(modules, "node_modules"), { recursive: true });
      writeFileSync(join(app, "package.json"), "{}\n");

      expect((await cli(["init", "--here"], { cwd: docs })).stderr).toContain(
        `${guard("2 days", join(repository, ".npmrc"))}\n`,
      );
      // A folder of its own package, or of its own node_modules, is npm's project, and its .npmrc sets nothing.
      expect((await cli(["init", "--here"], { cwd: app })).stderr).not.toContain("min-release-age");
      expect((await cli(["init", "--here"], { cwd: modules })).stderr).not.toContain("min-release-age");
      writeFileSync(join(app, ".npmrc"), "min-release-age=3\n");
      expect((await cli(["init", "--here"], { cwd: app })).stderr).toContain(`${guard("3 days")}\n`);
    });

    it("leaves a workspace root above to the hook, whatever its patterns, and reads the folder's own .npmrc", async () => {
      writeFileSync(join(repository, ".npmrc"), "min-release-age=2\n");
      const member = join(repository, "packages", "a");
      mkdirSync(member, { recursive: true });
      writeFileSync(join(member, "package.json"), "{}\n");

      // An unpaired brace once stopped init writing anything; npm takes the pattern and matches nothing.
      for (const workspaces of [["packages/*"], ["{app"], { packages: ["packages/{a"] }]) {
        writeFileSync(join(repository, "package.json"), JSON.stringify({ workspaces }));

        const ran = await cli(["init", "--here", "--write"], { cwd: member });

        expect(ran.exit).toBe(EXIT.ok);
        expect(ran.stdout).toContain("politburo: wrote the session kit's hooks to");
        expect(`${ran.stdout}${ran.stderr}`).not.toContain("min-release-age");
        rmSync(join(member, ".claude"), { recursive: true });
      }
      // A package.json that is a link still makes the folder npm's project.
      rmSync(join(member, "package.json"));
      writeFileSync(join(repository, "member.json"), "{}\n");
      symlinkSync(join(repository, "member.json"), join(member, "package.json"));
      expect((await cli(["init", "--here"], { cwd: member })).stderr).not.toContain("min-release-age");
      writeFileSync(join(member, ".npmrc"), "min-release-age=3\n");
      expect((await cli(["init", "--here"], { cwd: member })).stderr).toContain(`${guard("3 days")}\n`);
    });

    it("passes over a package.json that is no file and a node_modules that is no folder, as npm does", async () => {
      writeFileSync(join(repository, ".npmrc"), "min-release-age=2\n");
      const rootGuard = `${guard("2 days", join(repository, ".npmrc"))}\n`;
      const stages: readonly ((folder: string) => void)[] = [
        (folder) => symlinkSync(join(folder, "gone.json"), join(folder, "package.json")),
        (folder) => symlinkSync(join(folder, "gone"), join(folder, "node_modules")),
        (folder) => writeFileSync(join(folder, "node_modules"), "\n"),
        (folder) => mkdirSync(join(folder, "package.json")),
      ];
      for (const [index, stage] of stages.entries()) {
        const folder = join(repository, `case-${index}`);
        mkdirSync(folder);
        stage(folder);

        expect((await cli(["init", "--here"], { cwd: folder })).stderr).toContain(rootGuard);
      }
    });

    it("reads the last setting, as npm does, and names one day as a day", async () => {
      for (const [text, days] of [
        ["min-release-age=1\n", "1 day"],
        ["min-release-age=0\r\nmin-release-age=3\r\n", "3 days"],
        ["min-release-age=0.5", "0.5 days"],
        // npm's ini cuts a value at its first ; or #, and unquotes one in matching quotes.
        ["min-release-age=2 ; the team's guard\n", "2 days"],
        ["min-release-age=4#wait\n", "4 days"],
        ['min-release-age="5"\n', "5 days"],
        ["min-release-age='6'\n", "6 days"],
      ] as const) {
        writeFileSync(join(repository, ".npmrc"), text);

        expect((await cli(["init"])).stderr).toContain(`${guard(days)}\n`);
      }
    });

    it("says nothing where the setting is absent, zero, commented out, overridden by 0 or not plain digits", async () => {
      for (const text of [
        "registry=https://registry.example/\n",
        "min-release-age=0\n",
        "; min-release-age=2\n# min-release-age=2\n",
        "min-release-age=2\nmin-release-age=0\n",
        "min-release-age=2d\n",
        "min-release-age=\n",
        "min-release-age=-1\n",
        "save-min-release-age=2\n",
        'min-release-age="2" ; quoted, then a comment\n',
        "min-release-age=;2\n",
      ]) {
        writeFileSync(join(repository, ".npmrc"), text);

        expect((await cli(["init"])).stderr).not.toContain("min-release-age");
      }
      rmSync(join(repository, ".npmrc"));
      mkdirSync(join(repository, ".npmrc"));
      expect((await cli(["init"])).stderr).not.toContain("min-release-age");
    });
    // Root reads through a file's mode, so the refusal can only be staged where the tests run as another user.
    it.skipIf(process.getuid?.() === 0)("says nothing, and still writes, where the .npmrc cannot be read", async () => {
      writeFileSync(join(repository, ".npmrc"), "min-release-age=2\n", { mode: 0o000 });

      const ran = await cli(["init", "--write"]);

      expect(ran.exit).toBe(EXIT.ok);
      expect(ran.stdout).not.toContain("min-release-age");
    });
  });

  it("writes the same settings with --write, from a folder inside the repository", async () => {
    const inside = join(repository, "packages", "app");
    mkdirSync(inside, { recursive: true });

    const previewed = await cli(["init"], { cwd: inside });
    const ran = await cli(["init", "--write"], { cwd: inside });

    // A session in that folder runs none of the hooks at the top, so both lines name the whole command that serves it.
    const belowTop = belowTopSentence(VERSION);
    expect(previewed).toEqual({
      exit: EXIT.ok,
      stdout: kitText(),
      stderr: `politburo: this is what init --write --cli-version ${VERSION} would write to ${settingsFile()}. Nothing was written.${belowTop}${noRules(VERSION)}\n`,
    });
    expect(ran).toEqual({
      exit: EXIT.ok,
      stdout: `politburo: wrote the session kit's hooks to ${settingsFile()}, to run @politburo/cli@${VERSION}. Review it, and commit it so every session that runs at the repository's top runs them.${belowTop}${noRules(VERSION)}\n`,
      stderr: "",
    });
    expect(readFileSync(settingsFile(), "utf8")).toBe(kitText());
    expect(readdirSync(join(repository, ".claude"))).toEqual(["settings.json"]);
    expect(statSync(settingsFile()).mode & 0o777).toBe(0o644);
  });

  it("writes hooks that run the pinned CLI through npx, with their timeouts, for every tool", () => {
    expect(kitHooks(VERSION)).toEqual({
      SessionStart: [{ hooks: [{ type: "command", command: hookCommands(VERSION).sessionStart, timeout: 120 }] }],
      PostToolUse: [
        { matcher: "*", hooks: [{ type: "command", command: hookCommands(VERSION).toolUse, timeout: 30 }] },
      ],
      UserPromptSubmit: [{ hooks: [{ type: "command", command: hookCommands(VERSION).promptSubmit, timeout: 30 }] }],
      Stop: [{ hooks: [{ type: "command", command: hookCommands(VERSION).stop, timeout: 30 }] }],
    });
    expect([SESSION_START_TIMEOUT, TOOL_USE_TIMEOUT, PROMPT_SUBMIT_TIMEOUT, STOP_TIMEOUT]).toEqual([120, 30, 30, 30]);
    expect(hookCommands(VERSION).sessionStart).toContain(
      "npx --prefer-offline -y @politburo/cli@1.4.2 hook session-start",
    );
    expect(hookCommands(VERSION).toolUse).toContain("npx --prefer-offline -y @politburo/cli@1.4.2 hook tool-use");
    expect(hookCommands(VERSION).promptSubmit).toContain(
      "npx --prefer-offline -y @politburo/cli@1.4.2 hook prompt-submit --hook-input",
    );
    // Always 0 at its end, as the repository's own line: a stop hook's exit 2 holds the turn with no answer (#538).
    expect(hookCommands(VERSION).stop).toBe(
      `[ -d "\${POLITBURO_HOME:-$HOME/.politburo}/sessions" ] || exit 0; command -v npx >/dev/null 2>&1 || exit 0; npx --prefer-offline -y @politburo/cli@1.4.2 hook stop --hook-input; exit 0`,
    );
  });

  it("adds the hooks to settings already there, keeping every other setting and other events' hooks", async () => {
    mkdirSync(join(repository, ".claude"));
    const before = {
      permissions: { allow: ["Bash(ls)"] },
      hooks: { Stop: [{ hooks: [{ type: "command", command: "true" }] }] },
      env: { A: "1" },
    };
    writeFileSync(settingsFile(), JSON.stringify(before));
    writeFileSync(join(repository, ".claude", "settings.local.json"), "local, not read");

    const ran = await cli(["init", "--write"]);

    // A person's own Stop hooks are left as they are, as their prompt-submit hooks are (#538).
    expect(ran).toEqual({
      exit: EXIT.ok,
      stdout: `politburo: wrote the session kit's hooks to ${settingsFile()}, to run @politburo/cli@${VERSION}. Review it, and commit it so every session that runs at the repository's top runs them.${stopByHand(VERSION)}${noRules(VERSION)}\n`,
      stderr: "",
    });
    const after = z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(settingsFile(), "utf8")));
    expect(after).toEqual({ ...before, hooks: { ...before.hooks, ...promptKit(VERSION) } });
    expect(Object.keys(after)).toEqual(["permissions", "hooks", "env"]);
    expect(readFileSync(join(repository, ".claude", "settings.local.json"), "utf8")).toBe("local, not read");
    expect(readdirSync(join(repository, ".claude")).sort()).toEqual(["settings.json", "settings.local.json"]);
    expect(statSync(settingsFile()).mode & 0o777).toBe(0o644);
  });

  it("keeps the mode of the settings it replaces, so settings kept private stay so", async () => {
    mkdirSync(join(repository, ".claude"));
    writeFileSync(settingsFile(), JSON.stringify({ env: { TOKEN: "private" } }), { mode: 0o600 });
    chmodSync(settingsFile(), 0o600);

    const ran = await cli(["init", "--write"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(statSync(settingsFile()).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(repository, ".claude"))).toEqual(["settings.json"]);
  });

  it("escapes DEL and C1 controls a settings file holds, in the preview and the file, which read back the same", async () => {
    mkdirSync(join(repository, ".claude"));
    const before = { env: { NOTE: "\u001b[2J \u009b2J \u007f" } };
    writeFileSync(settingsFile(), JSON.stringify(before));

    const previewed = await cli(["init"]);

    expect(previewed.exit).toBe(EXIT.ok);
    expect(previewed.stdout).not.toMatch(/\p{Cc}(?<!\n)/u);
    expect(previewed.stdout).toContain("\\u009b2J \\u007f");
    expect(JSON.parse(previewed.stdout)).toEqual({ ...before, hooks: kitHooks(VERSION) });

    expect((await cli(["init", "--write"])).exit).toBe(EXIT.ok);
    expect(readFileSync(settingsFile(), "utf8")).toBe(previewed.stdout);
  });

  it("refuses a file that already has hooks for either event, never merging, and changes nothing", async () => {
    mkdirSync(join(repository, ".claude"));
    for (const [hooks, named] of [
      [{ SessionStart: [] }, "SessionStart"],
      [{ PostToolUse: [] }, "PostToolUse"],
      [{ SessionStart: [], PostToolUse: [] }, "SessionStart and PostToolUse"],
    ] as const) {
      const text = JSON.stringify({ hooks });
      writeFileSync(settingsFile(), text);

      for (const args of [["init"], ["init", "--write"]]) {
        const ran = await cli(args);

        expect(ran).toEqual({
          exit: EXIT.usage,
          stdout: "",
          stderr: `politburo: ${settingsFile()} already has hooks for ${named}, and init never merges into them. To join them by hand, see the hooks init would write by running init --cli-version ${VERSION} in a new folder after git init there; or remove them and run init --cli-version ${VERSION} again.\n`,
        });
        expect(readFileSync(settingsFile(), "utf8")).toBe(text);
      }
    }
  });

  it("writes the other two events beside a person's own prompt-submit hooks, leaving those as they are, and says to join that one by hand (#255)", async () => {
    mkdirSync(join(repository, ".claude"));
    const own = [{ hooks: [{ type: "command", command: "echo mine" }] }];
    writeFileSync(settingsFile(), JSON.stringify({ hooks: { UserPromptSubmit: own } }));
    const byHand = ` Its UserPromptSubmit hooks are a person's own, so init leaves them as they are: for a session to be told when its listener stops, join init's prompt-submit hook to them by hand, from the hooks init --cli-version ${VERSION} prints in a new folder after git init there.`;
    const expected = {
      hooks: {
        UserPromptSubmit: own,
        SessionStart: kitHooks(VERSION).SessionStart,
        PostToolUse: kitHooks(VERSION).PostToolUse,
        Stop: kitHooks(VERSION).Stop,
      },
    };

    const previewed = await cli(["init"]);

    expect(previewed).toEqual({
      exit: EXIT.ok,
      stdout: `${JSON.stringify(expected, null, 2)}\n`,
      stderr: `politburo: this is what init --write --cli-version ${VERSION} would write to ${settingsFile()}. Nothing was written.${byHand}${noRules(VERSION)}\n`,
    });

    const written = await cli(["init", "--write"]);

    expect(written).toEqual({
      exit: EXIT.ok,
      stdout: `politburo: wrote the session kit's hooks to ${settingsFile()}, to run @politburo/cli@${VERSION}. Review it, and commit it so every session that runs at the repository's top runs them.${byHand}${noRules(VERSION)}\n`,
      stderr: "",
    });
    expect(JSON.parse(readFileSync(settingsFile(), "utf8"))).toEqual(expected);

    for (const args of [
      ["init", "--write"],
      ["init", "--write", "--replace"],
    ]) {
      expect(await cli(args)).toEqual({
        exit: EXIT.ok,
        stdout: `politburo: ${settingsFile()} already has the hooks init writes to run @politburo/cli@${VERSION}. Nothing was written.${byHand}${noRules(VERSION)}\n`,
        stderr: "",
      });
    }
  });

  it("still refuses a person's own session-start or tool-use hooks beside a person's own prompt-submit hooks", async () => {
    mkdirSync(join(repository, ".claude"));
    const mine = [{ hooks: [{ type: "command", command: "true" }] }];
    const text = JSON.stringify({ hooks: { SessionStart: mine, UserPromptSubmit: mine } });
    writeFileSync(settingsFile(), text);

    const ran = await cli(["init", "--write"]);

    expect(ran).toEqual({
      exit: EXIT.usage,
      stdout: "",
      stderr: `politburo: ${settingsFile()} already has hooks for SessionStart, and init never merges into them. To join them by hand, see the hooks init would write by running init --cli-version ${VERSION} in a new folder after git init there; or remove them and run init --cli-version ${VERSION} again.\n`,
    });
    expect(readFileSync(settingsFile(), "utf8")).toBe(text);
  });

  it("refuses settings that are not a JSON object, or hooks that are not one", async () => {
    mkdirSync(join(repository, ".claude"));
    for (const [text, message] of [
      ["{ not json", "does not read as a JSON object of settings"],
      ["[]", "does not read as a JSON object of settings"],
      ["null", "does not read as a JSON object of settings"],
      [Buffer.from([0x7b, 0xff, 0x7d]), "does not read as a JSON object of settings"],
      [JSON.stringify({ hooks: [] }), "has hooks that are not an object"],
    ] as const) {
      writeFileSync(settingsFile(), text);

      const ran = await cli(["init", "--write"]);

      expect([ran.exit, ran.stdout]).toEqual([EXIT.usage, ""]);
      expect(ran.stderr).toContain(message);
      expect(readFileSync(settingsFile())).toEqual(Buffer.from(text));
    }
  });

  it("names a settings file whose path holds the word politburo as it is", async () => {
    // A usage error is printed as written, so a folder named with the word after a space keeps its name (#373).
    repository = join(root, "my politburo topology");
    mkdirSync(join(repository, ".git"), { recursive: true });
    mkdirSync(join(repository, ".claude"));
    writeFileSync(settingsFile(), "[]");

    const ran = await cli(["init", "--write"]);

    expect([ran.exit, ran.stdout]).toEqual([EXIT.usage, ""]);
    expect(ran.stderr).toBe(
      `politburo: ${settingsFile()} does not read as a JSON object of settings: put it right, or add the hooks init prints to it by hand.\n`,
    );
  });

  it("refuses a settings folder or file that is a link, writing nothing through it", async () => {
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(repository, ".claude"));

    const folderLink = await cli(["init", "--write"]);

    expect([folderLink.exit, folderLink.stdout]).toEqual([EXIT.usage, ""]);
    expect(folderLink.stderr).toContain(
      "is not a plain folder (it is a link): init writes only into a folder of the repository's own.",
    );
    expect(existsSync(join(elsewhere, "settings.json"))).toBe(false);

    rmSync(join(repository, ".claude"));
    mkdirSync(join(repository, ".claude"));
    writeFileSync(join(elsewhere, "settings.json"), "{}");
    symlinkSync(join(elsewhere, "settings.json"), settingsFile());

    const fileLink = await cli(["init", "--write"]);

    expect([fileLink.exit, fileLink.stdout]).toEqual([EXIT.usage, ""]);
    expect(fileLink.stderr).toContain(
      "is not a plain file (it is a link): init writes only a file of the repository's own.",
    );
    expect(readFileSync(join(elsewhere, "settings.json"), "utf8")).toBe("{}");
  });

  it("refuses a settings path that is a file where the folder goes, or a folder where the file goes", async () => {
    writeFileSync(join(repository, ".claude"), "");
    expect((await cli(["init", "--write"])).stderr).toContain("is not a plain folder (it is file)");

    rmSync(join(repository, ".claude"));
    mkdirSync(settingsFile(), { recursive: true });
    expect((await cli(["init", "--write"])).stderr).toContain("is not a plain file (it is folder)");
  });

  it("refuses outside a repository even with a .git above the test root", async () => {
    mkdirSync(join(temporary, ".git"));
    const outside = join(root, "outside");
    mkdirSync(outside);
    const noRepository = await cli(["init", "--write"], { cwd: outside });

    expect(noRepository).toEqual({
      exit: EXIT.usage,
      stdout: "",
      stderr:
        "politburo: No repository here: run init inside the repository whose sessions are to run the hooks, or give --here to write into this folder, for the sessions that run in it.\n",
    });
    expect(existsSync(join(temporary, ".claude"))).toBe(false);

    mkdirSync(join(root, ".git"));
    expect((await cli(["init", "--write"], { cwd: outside })).exit).toBe(EXIT.ok);
    expect(readFileSync(join(root, ".claude", "settings.json"), "utf8")).toBe(kitText());
  });

  it("refuses a repository at the top of the home folder", async () => {
    mkdirSync(join(home, ".git"));
    mkdirSync(join(home, "project"));
    const atHome = await cli(["init", "--write"], { cwd: join(home, "project") });
    // A folder below a home that is a repository, as for dotfiles, is one --here serves; the home's own top is not.
    const atHomeTop = await cli(["init", "--write"], { cwd: home });
    const refusal =
      "politburo: The repository here is the home folder, whose .claude/settings.json holds the person's own settings for every project: init writes only a project's. Run it in a repository of its own";
    expect(atHome).toEqual({
      exit: EXIT.usage,
      stdout: "",
      stderr: `${refusal}, or give --here to write into this folder, for the sessions that run in it.\n`,
    });
    expect(atHomeTop).toEqual({ exit: EXIT.usage, stdout: "", stderr: `${refusal}.\n` });
    expect(existsSync(join(home, ".claude"))).toBe(false);

    const here = await cli(["init", "--write", "--here"], { cwd: join(home, "project") });
    expect(here.exit).toBe(EXIT.ok);
    expect(readFileSync(join(home, "project", ".claude", "settings.json"), "utf8")).toBe(kitText());
  });

  it("writes into the folder it runs in with --here, which need not be a repository, and says what it wrote for", async () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    const file = join(outside, ".claude", "settings.json");

    const preview = await cli(["init", "--here"], { cwd: outside });
    const written = await cli(["init", "--write", "--here"], { cwd: outside });

    expect(preview).toEqual({
      exit: EXIT.ok,
      stdout: kitText(),
      stderr: `politburo: this is what init --write --here --cli-version ${VERSION} would write to ${file}. Nothing was written.${noRules(VERSION)}\n`,
    });
    expect(written).toEqual({
      exit: EXIT.ok,
      stdout: `politburo: wrote the session kit's hooks to ${file}, to run @politburo/cli@${VERSION}. Review it: a harness runs the hooks of the folder a session runs in, so every session that runs in this folder runs them.${noRules(VERSION)}\n`,
      stderr: "",
    });
    expect(readFileSync(file, "utf8")).toBe(kitText());
    // In a repository, --here writes into the folder it runs in, not at the repository's top.
    const inside = join(repository, "packages", "app");
    mkdirSync(inside, { recursive: true });
    expect((await cli(["init", "--write", "--here"], { cwd: inside })).exit).toBe(EXIT.ok);
    expect(readFileSync(join(inside, ".claude", "settings.json"), "utf8")).toBe(kitText());
    expect(existsSync(join(repository, ".claude"))).toBe(false);
  });

  it("refuses with --here what it refuses without it, and names --here in the commands it gives", async () => {
    const outside = join(root, "outside");
    mkdirSync(join(outside, ".claude"), { recursive: true });
    const file = join(outside, ".claude", "settings.json");
    const own = { hooks: { SessionStart: [{ hooks: [{ type: "command", command: "true" }] }] } };
    writeFileSync(file, JSON.stringify(own));

    const person = await cli(["init", "--write", "--here"], { cwd: outside });
    expect(readFileSync(file, "utf8")).toBe(JSON.stringify(own));
    writeFileSync(file, kitText("1.0.0"));
    const older = await cli(["init", "--write", "--here"], { cwd: outside });
    const atHome = await cli(["init", "--write", "--here"], { cwd: home });

    expect([person.exit, person.stdout]).toEqual([EXIT.usage, ""]);
    expect(person.stderr).toContain("already has hooks for SessionStart, and init never merges into them");
    expect(person.stderr).toContain(
      `To join them by hand, see the hooks init would write by running init --here --cli-version ${VERSION} in a new folder; or remove them and run init --here --cli-version ${VERSION} again.`,
    );
    expect(person.stderr).not.toContain("git init");
    expect([older.exit, older.stdout]).toEqual([EXIT.usage, ""]);
    expect(older.stderr).toContain(
      `Run init --replace --here --cli-version ${VERSION} to see the hooks for @politburo/cli@${VERSION}`,
    );
    expect(readFileSync(file, "utf8")).toBe(kitText("1.0.0"));
    expect([atHome.exit, atHome.stdout]).toEqual([EXIT.usage, ""]);
    expect(atHome.stderr).toBe(
      "politburo: This folder is the home folder, whose .claude/settings.json holds the person's own settings for every project: init writes only a project's. Run it in a folder of its own.\n",
    );
    expect(existsSync(join(home, ".claude"))).toBe(false);

    // A link is refused as it is in a repository, in words of the folder init runs in.
    const linked = join(root, "linked");
    mkdirSync(linked);
    symlinkSync(join(outside, ".claude"), join(linked, ".claude"));
    const folderLink = await cli(["init", "--write", "--here"], { cwd: linked });
    rmSync(join(linked, ".claude"));
    mkdirSync(join(linked, ".claude"));
    symlinkSync(file, join(linked, ".claude", "settings.json"));
    const fileLink = await cli(["init", "--write", "--here"], { cwd: linked });
    expect([folderLink.exit, folderLink.stdout]).toEqual([EXIT.usage, ""]);
    expect(folderLink.stderr).toContain(
      "is not a plain folder (it is a link): init writes only through plain folders in the folder it runs in.",
    );
    expect([fileLink.exit, fileLink.stdout]).toEqual([EXIT.usage, ""]);
    expect(fileLink.stderr).toContain(
      "is not a plain file (it is a link): init writes only plain files in the folder it runs in.",
    );
  });

  it("refuses the home folder's top when the home is named through a link or with a trailing separator", async () => {
    const realHome = join(root, "real-home");
    mkdirSync(join(realHome, ".git"), { recursive: true });
    symlinkSync(realHome, join(root, "linked-home"));

    for (const named of [join(root, "linked-home"), `${realHome}/`]) {
      home = named;
      const ran = await cli(["init", "--write"], { cwd: realHome });

      expect([ran.exit, ran.stdout]).toEqual([EXIT.usage, ""]);
      expect(ran.stderr).toContain("is the home folder");
    }
    expect(existsSync(join(realHome, ".claude"))).toBe(false);
  });

  it("takes a .git file, as a worktree or a submodule has, as the repository's top", async () => {
    const worktree = join(root, "worktree");
    mkdirSync(worktree);
    writeFileSync(join(worktree, ".git"), "gitdir: elsewhere\n");

    const ran = await cli(["init", "--write"], { cwd: worktree });

    expect(ran.exit).toBe(EXIT.ok);
    expect(readFileSync(join(worktree, ".claude", "settings.json"), "utf8")).toBe(kitText());
  });

  it("uses --cli-version over its own, and asks for one when it runs from source", async () => {
    const named = await cli(["init", "--cli-version", "2.0.0-rc.1"]);
    const source = await cli(["init"], { version: "0.0.0" });
    const sourceNamed = await cli(["init", "--cli-version", "0.3.1"], { version: "0.0.0" });

    expect(named.stdout).toBe(kitText("2.0.0-rc.1"));
    expect(source).toEqual({
      exit: EXIT.usage,
      stdout: "",
      stderr:
        "politburo: This CLI runs from source, with no published version: give the version the hooks are to run with --cli-version <version>.\n",
    });
    expect(sourceNamed.stdout).toBe(`${JSON.stringify({ hooks: olderKit("0.3.1") }, null, 2)}\n`);
  });

  it("refuses a version that is not exact, without repeating it", async () => {
    for (const given of ["^1.2.3", "latest", "1.2", "1.2.3; rm -rf ~", "pasted-secret-0123456789abcdef"]) {
      const ran = await cli(["init", "--cli-version", given]);

      expect(ran).toEqual({
        exit: EXIT.usage,
        stdout: "",
        stderr: "politburo: --cli-version takes an exact published version, such as 1.2.3.\n",
      });
    }
  });

  it("is a usage error for an argument it does not take, without repeating it", async () => {
    const ran = await cli(["init", "pasted.secret"]);

    expect([ran.exit, ran.stdout]).toEqual([EXIT.usage, ""]);
    expect(ran.stderr).not.toContain("pasted");
  });
});

/** Runs a hook's command line through a shell, with a fake `npx` that records its arguments, in an environment of the test's own. */
function shell(
  command: string,
  env: Readonly<Record<string, string>>,
  cwd?: string,
): Promise<{ readonly exit: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve) => {
    execFile("/bin/sh", ["-c", command], { env, ...(cwd === undefined ? {} : { cwd }) }, (error, stdout, stderr) => {
      resolve({ exit: error === null ? 0 : typeof error.code === "number" ? error.code : -1, stdout, stderr });
    });
  });
}

// The settings files `init --write` in the published CLIs 0.1.0, 0.2.0, 0.10.0 and 0.14.0 wrote
// into an empty repository, copied byte for byte, so `--replace` is held to
// what each release wrote and not to what this code thinks it wrote.
const WRITTEN_BY_0_1_0 = `{\n  "hooks": {\n    "SessionStart": [\n      {\n        "hooks": [\n          {\n            "type": "command",\n            "command": "[ -d \\"$\{POLITBURO_HOME:-$HOME/.politburo}/sessions\\" ] || exit 0; command -v npx >/dev/null 2>&1 || { echo \\"politburo: the session kit cannot run: it needs Node, with npx, on the PATH.\\"; exit 0; }; npx --prefer-offline -y @politburo/cli@0.1.0 hook session-start; s=$?; case \\"$s\\" in 0|2) exit \\"$s\\";; esac; echo \\"politburo: the session kit could not start the CLI through npx (exit $s).\\"; exit 0",\n            "timeout": 120\n          }\n        ]\n      }\n    ],\n    "PostToolUse": [\n      {\n        "matcher": "*",\n        "hooks": [\n          {\n            "type": "command",\n            "command": "[ -d \\"$\{POLITBURO_HOME:-$HOME/.politburo}/sessions\\" ] || exit 0; command -v npx >/dev/null 2>&1 || exit 0; npx --prefer-offline -y @politburo/cli@0.1.0 hook tool-use; s=$?; case \\"$s\\" in 0|2) exit \\"$s\\";; esac; exit 0",\n            "timeout": 30\n          }\n        ]\n      }\n    ]\n  }\n}\n`;
const WRITTEN_BY_0_2_0 = `{\n  "hooks": {\n    "SessionStart": [\n      {\n        "hooks": [\n          {\n            "type": "command",\n            "command": "[ -d \\"$\{POLITBURO_HOME:-$HOME/.politburo}/sessions\\" ] || exit 0; command -v npx >/dev/null 2>&1 || { echo \\"politburo: the session kit cannot run: it needs Node, with npx, on the PATH.\\"; exit 0; }; npx --prefer-offline -y @politburo/cli@0.2.0 hook session-start; s=$?; case \\"$s\\" in 0|2) exit \\"$s\\";; esac; echo \\"politburo: the session kit could not start the CLI through npx (exit $s).\\"; exit 0",\n            "timeout": 120\n          }\n        ]\n      }\n    ],\n    "PostToolUse": [\n      {\n        "matcher": "*",\n        "hooks": [\n          {\n            "type": "command",\n            "command": "[ -d \\"$\{POLITBURO_HOME:-$HOME/.politburo}/sessions\\" ] || exit 0; d=\\"$\{POLITBURO_HOME:-$HOME/.politburo}/sessions\\"; if [ -n \\"$POLITBURO_POSITION\\" ]; then set -- \\"$d\\"/*/\\"$POLITBURO_POSITION\\".json; else set -- \\"$d\\"/*/*.json; fi; n=0; k=; for f in \\"$@\\"; do case \\"$\{f##*/}\\" in *.*.json) ;; *) if [ -f \\"$f\\" ]; then n=$((n+1)); k=\\"$\{f%.json}\\"; fi ;; esac; done; if [ \\"$n\\" = 1 ] && [ ! -e \\"$k.stop.json\\" ] && [ -f \\"$k.heartbeat.window\\" ] && [ ! \\"$k.json\\" -nt \\"$k.heartbeat.window\\" ] && read a b < \\"$k.heartbeat.window\\" && t=$(date +%s) && [ \\"$a\\" -le \\"$t\\" ] 2>/dev/null && [ \\"$t\\" -lt \\"$b\\" ] 2>/dev/null; then exit 0; fi; command -v npx >/dev/null 2>&1 || exit 0; npx --prefer-offline -y @politburo/cli@0.2.0 hook tool-use; s=$?; case \\"$s\\" in 0|2) exit \\"$s\\";; esac; exit 0",\n            "timeout": 30\n          }\n        ]\n      }\n    ]\n  }\n}\n`;

const WRITTEN_BY_0_10_0 = `{\n  "hooks": {\n    "SessionStart": [\n      {\n        "hooks": [\n          {\n            "type": "command",\n            "command": "[ -d \\"$\{POLITBURO_HOME:-$HOME/.politburo}/sessions\\" ] || exit 0; command -v npx >/dev/null 2>&1 || { echo \\"politburo: the session kit cannot run: it needs Node, with npx, on the PATH.\\"; exit 0; }; npx --prefer-offline -y @politburo/cli@0.10.0 hook session-start --hook-input; s=$?; case \\"$s\\" in 0|2) exit \\"$s\\";; esac; echo \\"politburo: the session kit could not start the CLI through npx (exit $s).\\"; exit 0",\n            "timeout": 120\n          }\n        ]\n      }\n    ],\n    "PostToolUse": [\n      {\n        "matcher": "*",\n        "hooks": [\n          {\n            "type": "command",\n            "command": "[ -d \\"$\{POLITBURO_HOME:-$HOME/.politburo}/sessions\\" ] || exit 0; d=\\"$\{POLITBURO_HOME:-$HOME/.politburo}/sessions\\"; if [ -n \\"$POLITBURO_POSITION\\" ]; then set -- \\"$d\\"/*/\\"$POLITBURO_POSITION\\".json; else set -- \\"$d\\"/*/*.json; fi; n=0; k=; for f in \\"$@\\"; do case \\"$\{f##*/}\\" in *.*.json) ;; *) if [ -f \\"$f\\" ]; then n=$((n+1)); k=\\"$\{f%.json}\\"; fi ;; esac; done; if [ \\"$n\\" = 1 ] && [ ! -e \\"$k.stop.json\\" ] && [ ! -e \\"$k.binding-claim.json\\" ] && [ ! -e \\"$k.binding-moved.json\\" ] && [ -f \\"$k.heartbeat.window\\" ] && [ ! \\"$k.json\\" -nt \\"$k.heartbeat.window\\" ] && read a b < \\"$k.heartbeat.window\\" && t=$(date +%s) && [ \\"$a\\" -le \\"$t\\" ] 2>/dev/null && [ \\"$t\\" -lt \\"$b\\" ] 2>/dev/null; then exit 0; fi; command -v npx >/dev/null 2>&1 || exit 0; npx --prefer-offline -y @politburo/cli@0.10.0 hook tool-use --hook-input; s=$?; case \\"$s\\" in 0|2) exit \\"$s\\";; esac; exit 0",\n            "timeout": 30\n          }\n        ]\n      }\n    ],\n    "UserPromptSubmit": [\n      {\n        "hooks": [\n          {\n            "type": "command",\n            "command": "[ -d \\"$\{POLITBURO_HOME:-$HOME/.politburo}/sessions\\" ] || exit 0; d=\\"$\{POLITBURO_HOME:-$HOME/.politburo}/sessions\\"; set -- \\"$d\\"/*/*.listener.json; [ -e \\"$1\\" ] || exit 0; t=$(date +%s 2>/dev/null) || exit 0; if [ -f \\"$d/prompt-submit.window\\" ] && { read a b < \\"$d/prompt-submit.window\\"; } 2>/dev/null && [ \\"$a\\" -le \\"$t\\" ] 2>/dev/null && [ \\"$t\\" -lt \\"$b\\" ] 2>/dev/null; then exit 0; fi; { printf '%s %s\\\\n' \\"$t\\" \\"$((t+60))\\" > \\"$d/prompt-submit.window\\"; } 2>/dev/null || exit 0; command -v npx >/dev/null 2>&1 || exit 0; npx --prefer-offline -y @politburo/cli@0.10.0 hook prompt-submit --hook-input; exit 0",\n            "timeout": 30\n          }\n        ]\n      }\n    ]\n  }\n}\n`;

const WRITTEN_BY_0_14_0 = `{\n  "hooks": {\n    "SessionStart": [\n      {\n        "hooks": [\n          {\n            "type": "command",\n            "command": "[ -d \\"$\{POLITBURO_HOME:-$HOME/.politburo}/sessions\\" ] || exit 0; command -v npx >/dev/null 2>&1 || { echo \\"politburo: the session kit cannot run: it needs Node, with npx, on the PATH.\\"; exit 0; }; npx --prefer-offline -y @politburo/cli@0.14.0 hook session-start --hook-input; s=$?; case \\"$s\\" in 0|2) exit \\"$s\\";; esac; a=; case \\"$(npm --version 2>/dev/null)\\" in \\"\\"|[0-9].*|10.*|11.[0-9].*) ;; *) a=$(p=$(npm prefix 2>/dev/null) && [ -n \\"$p\\" ] && cd \\"$p\\" 2>/dev/null && npm config get min-release-age 2>/dev/null);; esac; case \\"$a\\" in \\"\\"|*[!0-9.]*) ;; *[1-9]*) u=days; [ \\"$a\\" = 1 ] && u=day; echo \\"politburo: the session kit could not start @politburo/cli@0.14.0 through npx (exit $s). This folder's npm settings refuse releases younger than $a $u (min-release-age): if that version is younger, that is why, even from npm's cache. Ask your person whether to wait until it is that old or, with their word, run npx --min-release-age=0 -y @politburo/cli@0.14.0 join --again$\{POLITBURO_POSITION:+ --position $POLITBURO_POSITION} for what this hook prints, and each command that prints with --min-release-age=0 after npx too.\\"; exit 0;; esac; echo \\"politburo: the session kit could not start the CLI through npx (exit $s).\\"; exit 0",\n            "timeout": 120\n          }\n        ]\n      }\n    ],\n    "PostToolUse": [\n      {\n        "matcher": "*",\n        "hooks": [\n          {\n            "type": "command",\n            "command": "[ -d \\"$\{POLITBURO_HOME:-$HOME/.politburo}/sessions\\" ] || exit 0; d=\\"$\{POLITBURO_HOME:-$HOME/.politburo}/sessions\\"; if [ -n \\"$POLITBURO_POSITION\\" ]; then set -- \\"$d\\"/*/\\"$POLITBURO_POSITION\\".json; else set -- \\"$d\\"/*/*.json; fi; n=0; k=; for f in \\"$@\\"; do case \\"$\{f##*/}\\" in *.*.json) ;; *) if [ -f \\"$f\\" ]; then n=$((n+1)); k=\\"$\{f%.json}\\"; fi ;; esac; done; if [ \\"$n\\" = 1 ] && [ ! -e \\"$k.stop.json\\" ] && [ ! -e \\"$k.binding-claim.json\\" ] && [ ! -e \\"$k.binding-moved.json\\" ] && [ -f \\"$k.heartbeat.window\\" ] && [ ! \\"$k.json\\" -nt \\"$k.heartbeat.window\\" ] && read a b < \\"$k.heartbeat.window\\" && t=$(date +%s) && [ \\"$a\\" -le \\"$t\\" ] 2>/dev/null && [ \\"$t\\" -lt \\"$b\\" ] 2>/dev/null; then exit 0; fi; command -v npx >/dev/null 2>&1 || exit 0; npx --prefer-offline -y @politburo/cli@0.14.0 hook tool-use --hook-input; s=$?; case \\"$s\\" in 0|2) exit \\"$s\\";; esac; exit 0",\n            "timeout": 30\n          }\n        ]\n      }\n    ],\n    "UserPromptSubmit": [\n      {\n        "hooks": [\n          {\n            "type": "command",\n            "command": "[ -d \\"$\{POLITBURO_HOME:-$HOME/.politburo}/sessions\\" ] || exit 0; d=\\"$\{POLITBURO_HOME:-$HOME/.politburo}/sessions\\"; set -- \\"$d\\"/*/*.listener.json; [ -e \\"$1\\" ] || exit 0; t=$(date +%s 2>/dev/null) || exit 0; if [ -f \\"$d/prompt-submit.window\\" ] && { read a b < \\"$d/prompt-submit.window\\"; } 2>/dev/null && [ \\"$a\\" -le \\"$t\\" ] 2>/dev/null && [ \\"$t\\" -lt \\"$b\\" ] 2>/dev/null; then exit 0; fi; { printf '%s %s\\\\n' \\"$t\\" \\"$((t+60))\\" > \\"$d/prompt-submit.window\\"; } 2>/dev/null || exit 0; command -v npx >/dev/null 2>&1 || exit 0; npx --prefer-offline -y @politburo/cli@0.14.0 hook prompt-submit --hook-input; exit 0",\n            "timeout": 30\n          }\n        ]\n      }\n    ]\n  }\n}\n`;

const hooksIn = (text: string): Record<string, unknown> =>
  z.object({ hooks: z.record(z.string(), z.unknown()) }).parse(JSON.parse(text)).hooks;

describe("init --replace", () => {
  const replaced = (versions: string): string => `in place of the hooks it wrote to run @politburo/cli@${versions}`;

  for (const [published, text] of [
    ["0.1.0", WRITTEN_BY_0_1_0],
    ["0.2.0", WRITTEN_BY_0_2_0],
    ["0.10.0", WRITTEN_BY_0_10_0],
    ["0.14.0", WRITTEN_BY_0_14_0],
  ] as const) {
    it(`puts the hooks for the version given in place of the hooks ${published} wrote, keeping everything else`, async () => {
      mkdirSync(join(repository, ".claude"));
      const before = {
        permissions: { allow: ["Bash(ls)"] },
        hooks: { Stop: [{ hooks: [{ type: "command", command: "true" }] }], ...hooksIn(text) },
        env: { A: "1" },
      };
      writeFileSync(settingsFile(), JSON.stringify(before));

      const ran = await cli(["init", "--write", "--replace"]);

      expect(ran).toEqual({
        exit: EXIT.ok,
        stdout: `politburo: wrote the session kit's hooks to ${settingsFile()}, to run @politburo/cli@${VERSION}, ${replaced(published)}. Review it, and commit it so every session that runs at the repository's top runs them.${stopByHand(VERSION)}${noRules(VERSION)}\n`,
        stderr: "",
      });
      const after = z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(settingsFile(), "utf8")));
      expect(after).toEqual({ ...before, hooks: { Stop: before.hooks.Stop, ...promptKit(VERSION) } });
      expect(Object.keys(after)).toEqual(["permissions", "hooks", "env"]);
    });
  }

  it("knows its own hooks with their keys reordered and reindented, and says in the preview what it would replace", async () => {
    mkdirSync(join(repository, ".claude"));
    const [entry] = z
      .array(z.object({ matcher: z.string(), hooks: z.array(z.unknown()) }))
      .parse(hooksIn(WRITTEN_BY_0_2_0).PostToolUse);
    if (entry === undefined) throw new Error("0.2.0 wrote no PostToolUse entry");
    const reordered = {
      hooks: {
        PostToolUse: [{ hooks: entry.hooks, matcher: entry.matcher }],
        SessionStart: hooksIn(WRITTEN_BY_0_2_0).SessionStart,
      },
    };
    const text = JSON.stringify(reordered, null, 4);
    writeFileSync(settingsFile(), text);

    const ran = await cli(["init", "--replace"]);

    expect(ran).toEqual({
      exit: EXIT.ok,
      // The file's order of events is kept, so PostToolUse stays first, and the event 0.2.0 did not write follows.
      stdout: `${JSON.stringify({ hooks: { PostToolUse: kitHooks(VERSION).PostToolUse, SessionStart: kitHooks(VERSION).SessionStart, UserPromptSubmit: kitHooks(VERSION).UserPromptSubmit, Stop: kitHooks(VERSION).Stop } }, null, 2)}\n`,
      stderr: `politburo: this is what init --write --replace --cli-version ${VERSION} would write to ${settingsFile()}, ${replaced("0.2.0")}. Nothing was written.${noRules(VERSION)}\n`,
    });
    expect(readFileSync(settingsFile(), "utf8")).toBe(text);
  });

  it("names each version it replaces once, when the two events ran different ones", async () => {
    mkdirSync(join(repository, ".claude"));
    const hooks = {
      SessionStart: hooksIn(WRITTEN_BY_0_1_0).SessionStart,
      PostToolUse: hooksIn(WRITTEN_BY_0_2_0).PostToolUse,
    };
    writeFileSync(settingsFile(), JSON.stringify({ hooks }));

    const ran = await cli(["init", "--write", "--replace"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(ran.stdout).toContain(replaced("0.1.0 and @politburo/cli@0.2.0"));
    expect(hooksIn(readFileSync(settingsFile(), "utf8"))).toEqual(kitHooks(VERSION));
  });

  it("without --replace, refuses init's own hooks, names the option, and changes nothing", async () => {
    mkdirSync(join(repository, ".claude"));
    writeFileSync(settingsFile(), WRITTEN_BY_0_1_0);

    for (const args of [["init"], ["init", "--write"]]) {
      const ran = await cli(args);

      expect(ran).toEqual({
        exit: EXIT.usage,
        stdout: "",
        stderr: `politburo: ${settingsFile()} already has the hooks init writes, to run @politburo/cli@0.1.0. Run init --replace --cli-version ${VERSION} to see the hooks for @politburo/cli@${VERSION} it would put in their place, keeping every other setting, then the same with --write to write them.${ADDS_STOP}\n`,
      });
      expect(readFileSync(settingsFile(), "utf8")).toBe(WRITTEN_BY_0_1_0);
    }
  });

  it("leaves alone, and names, an event whose hooks are not exactly init's own, and writes nothing", async () => {
    const own = hooksIn(WRITTEN_BY_0_2_0);
    const toolUse = JSON.stringify(own.PostToolUse);
    const edited: readonly (readonly [string, unknown])[] = [
      // One character of the command changed.
      ["a command edited", JSON.parse(toolUse.replace('exit 0"', 'exit 1"'))],
      // Another timeout.
      ["a timeout changed", JSON.parse(toolUse.replace('"timeout":30', '"timeout":31'))],
      // Another matcher.
      ["a matcher changed", JSON.parse(toolUse.replace('"matcher":"*"', '"matcher":"Bash"'))],
      // A person's own hook beside init's.
      [
        "an entry added",
        [...z.array(z.unknown()).parse(own.PostToolUse), { hooks: [{ type: "command", command: "true" }] }],
      ],
      // A key init never writes.
      ["a key added", JSON.parse(toolUse.replace('"matcher":"*"', '"matcher":"*","note":"mine"'))],
      // The lines of a version that is not exact.
      ["a version that is not exact", JSON.parse(toolUse.replaceAll("@politburo/cli@0.2.0", "@politburo/cli@latest"))],
    ];
    mkdirSync(join(repository, ".claude"));
    for (const [what, postToolUse] of edited) {
      const text = JSON.stringify({ hooks: { SessionStart: own.SessionStart, PostToolUse: postToolUse } });
      writeFileSync(settingsFile(), text);

      const ran = await cli(["init", "--write", "--replace"]);

      expect({ what, ran }).toEqual({
        what,
        ran: {
          exit: EXIT.usage,
          stdout: "",
          stderr: `politburo: ${settingsFile()} already has hooks for PostToolUse that are not exactly the ones init writes, so init --replace leaves them alone and writes nothing. To join them by hand, see the hooks init would write by running init --cli-version ${VERSION} in a new folder after git init there; or remove them and run init --replace --cli-version ${VERSION} again.\n`,
        },
      });
      expect(readFileSync(settingsFile(), "utf8")).toBe(text);
    }
  });

  it("without --replace, names both events when one holds init's own hooks and the other a person's", async () => {
    mkdirSync(join(repository, ".claude"));
    const own = hooksIn(WRITTEN_BY_0_2_0);
    const text = JSON.stringify({
      hooks: { SessionStart: own.SessionStart, PostToolUse: [{ hooks: [{ type: "command", command: "true" }] }] },
    });
    writeFileSync(settingsFile(), text);

    const ran = await cli(["init", "--write"]);

    expect(ran).toEqual({
      exit: EXIT.usage,
      stdout: "",
      stderr: `politburo: ${settingsFile()} already has hooks for SessionStart and PostToolUse, and init never merges into them. To join them by hand, see the hooks init would write by running init --cli-version ${VERSION} in a new folder after git init there; or remove them and run init --cli-version ${VERSION} again.\n`,
    });
    expect(readFileSync(settingsFile(), "utf8")).toBe(text);
  });

  it("replaces a released init's two events beside a person's own prompt-submit hooks, which it leaves as they are (#255)", async () => {
    mkdirSync(join(repository, ".claude"));
    const own = [{ hooks: [{ type: "command", command: "echo mine" }] }];
    writeFileSync(settingsFile(), JSON.stringify({ hooks: { ...hooksIn(WRITTEN_BY_0_2_0), UserPromptSubmit: own } }));

    const ran = await cli(["init", "--write", "--replace"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(ran.stdout).toContain(replaced("0.2.0"));
    expect(ran.stdout).toContain("Its UserPromptSubmit hooks are a person's own, so init leaves them as they are");
    expect(hooksIn(readFileSync(settingsFile(), "utf8"))).toEqual({
      SessionStart: kitHooks(VERSION).SessionStart,
      PostToolUse: kitHooks(VERSION).PostToolUse,
      UserPromptSubmit: own,
      Stop: kitHooks(VERSION).Stop,
    });
  });

  it("does not take one event's hooks for the other's", async () => {
    mkdirSync(join(repository, ".claude"));
    const own = hooksIn(WRITTEN_BY_0_2_0);
    const text = JSON.stringify({ hooks: { SessionStart: own.PostToolUse, PostToolUse: own.SessionStart } });
    writeFileSync(settingsFile(), text);

    const ran = await cli(["init", "--write", "--replace"]);

    expect(ran.exit).toBe(EXIT.usage);
    expect(ran.stderr).toContain("already has hooks for SessionStart and PostToolUse that are not exactly");
    expect(readFileSync(settingsFile(), "utf8")).toBe(text);
  });

  it("says the hooks are already in place, and writes nothing, when the file holds what it would write", async () => {
    mkdirSync(join(repository, ".claude"));
    expect((await cli(["init", "--write"])).exit).toBe(EXIT.ok);
    const text = readFileSync(settingsFile(), "utf8");

    const current = `politburo: ${settingsFile()} already has the hooks init writes to run @politburo/cli@${VERSION}. Nothing was written.${noRules(VERSION)}\n`;

    // A preview prints the settings as they stand, as every preview prints what it would write; --write reports on standard output.
    for (const [args, stdout, stderr] of [
      [["init"], text, current],
      [["init", "--replace"], text, current],
      [["init", "--write"], current, ""],
      [["init", "--replace", "--write"], current, ""],
    ] as const) {
      const ran = await cli([...args]);

      expect({ args, ran }).toEqual({ args, ran: { exit: EXIT.ok, stdout, stderr } });
      expect(readFileSync(settingsFile(), "utf8")).toBe(text);
    }
  });

  it("below the repository's top, names --here when the top's hooks are already in place or are another version's", async () => {
    const inside = join(repository, "packages", "app");
    mkdirSync(inside, { recursive: true });
    expect((await cli(["init", "--write"])).exit).toBe(EXIT.ok);
    const text = readFileSync(settingsFile(), "utf8");

    const current = `politburo: ${settingsFile()} already has the hooks init writes to run @politburo/cli@${VERSION}. Nothing was written.${belowTopSentence(VERSION)}${noRules(VERSION)}\n`;
    expect(await cli(["init", "--write"], { cwd: inside })).toEqual({ exit: EXIT.ok, stdout: current, stderr: "" });
    expect(await cli(["init"], { cwd: inside })).toEqual({ exit: EXIT.ok, stdout: text, stderr: current });

    // Another version's hooks at the top: --replace changes only the top, so the refusal names --here too.
    for (const args of [
      ["init", "--cli-version", "0.4.1"],
      ["init", "--write", "--cli-version", "0.4.1"],
    ]) {
      const ran = await cli(args, { cwd: inside });

      expect(ran).toEqual({
        exit: EXIT.usage,
        stdout: "",
        stderr: `politburo: ${settingsFile()} already has the hooks init writes, to run @politburo/cli@${VERSION}. Run init --replace --cli-version 0.4.1 to see the hooks for @politburo/cli@0.4.1 it would put in their place, keeping every other setting, then the same with --write to write them. @politburo/cli@0.4.1 has neither a prompt-submit hook nor a stop hook, so that takes away the ones init wrote.${belowTopSentence("0.4.1")}\n`,
      });
    }
    expect(readFileSync(settingsFile(), "utf8")).toBe(text);
  });

  it("below the repository's top, names --here when it refuses a person's own hooks at the top", async () => {
    const inside = join(repository, "packages", "app");
    mkdirSync(inside, { recursive: true });
    mkdirSync(join(repository, ".claude"));
    const text = JSON.stringify({ hooks: { SessionStart: [] } });
    writeFileSync(settingsFile(), text);

    // Putting the top right would change hooks the whole team shares, for a session that never runs them.
    for (const args of [["init"], ["init", "--write"]]) {
      expect(await cli(args, { cwd: inside })).toEqual({
        exit: EXIT.usage,
        stdout: "",
        stderr: `politburo: ${settingsFile()} already has hooks for SessionStart, and init never merges into them. To join them by hand, see the hooks init would write by running init --cli-version ${VERSION} in a new folder after git init there; or remove them and run init --cli-version ${VERSION} again. A session that runs in this folder, below the repository's top, runs none of them: to serve it alone, leave those hooks as they are and run init --write --here --cli-version ${VERSION} in this folder instead.\n`,
      });
    }
    expect(readFileSync(settingsFile(), "utf8")).toBe(text);

    // Run as the sentence says, it serves the folder and leaves the top alone.
    expect((await cli(["init", "--write", "--here", "--cli-version", VERSION], { cwd: inside })).exit).toBe(EXIT.ok);
    expect(hooksIn(readFileSync(join(inside, ".claude", "settings.json"), "utf8"))).toEqual(kitHooks(VERSION));
    expect(readFileSync(settingsFile(), "utf8")).toBe(text);
  });

  it("names the version given in the command its preview says would write, which writes that version's hooks", async () => {
    const previewed = await cli(["init", "--cli-version", "0.4.1"], { version: "0.0.0" });
    expect(previewed.stderr).toBe(
      `politburo: this is what init --write --cli-version 0.4.1 would write to ${settingsFile()}. Nothing was written.${noRules("0.4.1")}\n`,
    );

    // Run as the preview names it, from a checkout, it writes what the preview printed.
    const told = await cli(["init", "--write", "--cli-version", "0.4.1"], { version: "0.0.0" });
    expect(told.exit).toBe(EXIT.ok);
    expect(readFileSync(settingsFile(), "utf8")).toBe(previewed.stdout);
    expect(hooksIn(previewed.stdout)).toEqual(olderKit("0.4.1"));
  });

  it("below the repository's top, names a command that serves the folder as told, with the version given", async () => {
    const inside = join(repository, "packages", "app");
    mkdirSync(inside, { recursive: true });

    const ran = await cli(["init", "--write", "--cli-version", "0.4.1"], { cwd: inside, version: "0.0.0" });
    expect(ran.stdout).toContain(belowTopSentence("0.4.1"));

    // Run as the sentence says, from a checkout, it writes the folder's own hooks for that version.
    const told = await cli(["init", "--write", "--here", "--cli-version", "0.4.1"], { cwd: inside, version: "0.0.0" });
    expect(told.exit).toBe(EXIT.ok);
    expect(hooksIn(readFileSync(join(inside, ".claude", "settings.json"), "utf8"))).toEqual(olderKit("0.4.1"));
  });

  it("replaces the hooks today's init wrote with another version's", async () => {
    expect((await cli(["init", "--write"])).exit).toBe(EXIT.ok);

    const ran = await cli(["init", "--write", "--replace", "--cli-version", "9.9.9"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(ran.stdout).toContain(replaced(VERSION));
    expect(hooksIn(readFileSync(settingsFile(), "utf8"))).toEqual(kitHooks("9.9.9"));
  });

  it("is not in place while one event lacks what it would write, and --replace then writes it", async () => {
    mkdirSync(join(repository, ".claude"));
    writeFileSync(settingsFile(), JSON.stringify({ hooks: { SessionStart: kitHooks(VERSION).SessionStart } }));

    expect((await cli(["init", "--write"])).exit).toBe(EXIT.usage);
    // The event already in place is kept, not replaced, so neither line names a version moved from.
    expect((await cli(["init", "--replace"])).stderr).toBe(
      `politburo: this is what init --write --replace --cli-version ${VERSION} would write to ${settingsFile()}. Nothing was written.${noRules(VERSION)}\n`,
    );
    const ran = await cli(["init", "--write", "--replace"]);

    expect(ran).toEqual({
      exit: EXIT.ok,
      stdout: `politburo: wrote the session kit's hooks to ${settingsFile()}, to run @politburo/cli@${VERSION}. Review it, and commit it so every session that runs at the repository's top runs them.${noRules(VERSION)}\n`,
      stderr: "",
    });
    expect(hooksIn(readFileSync(settingsFile(), "utf8"))).toEqual(kitHooks(VERSION));
  });

  it("writes the hooks as plain init does when the file has none", async () => {
    const ran = await cli(["init", "--write", "--replace"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(ran.stdout).not.toContain("in place of");
    expect(readFileSync(settingsFile(), "utf8")).toBe(kitText());
  });
});

describe("init and the stop hook (#538)", () => {
  const mine = { type: "command", command: "echo mine" };
  /** A person's own stop hooks, with init's for the version given joined among them by hand. */
  const joinedStop = (version: string) => [{ hooks: [mine, kitHooks(version).Stop[0].hooks[0]] }];
  const write = (hooks: unknown): string => {
    mkdirSync(join(repository, ".claude"), { recursive: true });
    const text = JSON.stringify({ hooks });
    writeFileSync(settingsFile(), text);
    return text;
  };
  const current = (version: string, sentence: string): string =>
    `politburo: ${settingsFile()} already has the hooks init writes to run @politburo/cli@${version}. Nothing was written.${sentence}${noRules(version)}\n`;

  it("counts any release after 0.25.0 as having the hook, and a pre-release of 0.25.1 as before it", () => {
    for (const [version, has] of [
      ["0.25.0", false],
      ["0.25.1-rc.1", false],
      ["0.7.0", false],
      ["0.25.1", true],
      ["0.26.0", true],
      ["1.0.0", true],
    ] as const) {
      expect({ version, has: hasStopHook(version) }).toEqual({ version, has });
    }
  });

  it("writes the other three events for a CLI without it, and all four from the first release with it", async () => {
    for (const version of ["0.25.0", "0.25.1-rc.1"]) {
      expect((await cli(["init", "--cli-version", version])).stdout).toBe(
        `${JSON.stringify({ hooks: promptKit(version) }, null, 2)}\n`,
      );
    }
    expect((await cli(["init", "--cli-version", "0.25.1"])).stdout).toBe(kitText("0.25.1"));
  });

  it("tells a kit an earlier init wrote that --replace adds the stop hook, and adds it", async () => {
    write(hooksIn(WRITTEN_BY_0_14_0));

    const refused = await cli(["init", "--write"]);

    expect(refused).toEqual({
      exit: EXIT.usage,
      stdout: "",
      stderr: `politburo: ${settingsFile()} already has the hooks init writes, to run @politburo/cli@0.14.0. Run init --replace --cli-version ${VERSION} to see the hooks for @politburo/cli@${VERSION} it would put in their place, keeping every other setting, then the same with --write to write them.${ADDS_STOP}\n`,
    });
    expect(await cli(["init", "--write", "--replace"])).toEqual({
      exit: EXIT.ok,
      stdout: `politburo: wrote the session kit's hooks to ${settingsFile()}, to run @politburo/cli@${VERSION}, in place of the hooks it wrote to run @politburo/cli@0.14.0. Review it, and commit it so every session that runs at the repository's top runs them.${noRules(VERSION)}\n`,
      stderr: "",
    });
    expect(hooksIn(readFileSync(settingsFile(), "utf8"))).toEqual(kitHooks(VERSION));
    expect((await cli(["init", "--write"])).stdout).toBe(current(VERSION, ""));
  });

  it("tells three events written for the version given that --replace adds the stop hook, naming no version replaced", async () => {
    write(promptKit(VERSION));

    const refused = await cli(["init", "--write"]);

    expect(refused.exit).toBe(EXIT.usage);
    expect(refused.stderr).toContain(
      `already has the hooks init writes, to run @politburo/cli@${VERSION}. Run init --replace`,
    );
    expect(refused.stderr).toContain(ADDS_STOP);
    expect((await cli(["init", "--write", "--replace"])).stdout).toBe(
      `politburo: wrote the session kit's hooks to ${settingsFile()}, to run @politburo/cli@${VERSION}. Review it, and commit it so every session that runs at the repository's top runs them.${noRules(VERSION)}\n`,
    );
    expect(hooksIn(readFileSync(settingsFile(), "utf8"))).toEqual(kitHooks(VERSION));
  });

  it("says nothing of adding the stop hook for a CLI without it, or where a person's own Stop hooks are", async () => {
    write(hooksIn(WRITTEN_BY_0_10_0));
    const older = await cli(["init", "--write", "--cli-version", "0.20.0"]);
    expect(older.exit).toBe(EXIT.usage);
    expect(older.stderr).toContain("Run init --replace --cli-version 0.20.0");
    expect(older.stderr).not.toContain("stop hook");

    write({ ...hooksIn(WRITTEN_BY_0_10_0), Stop: [{ hooks: [mine] }] });
    const own = await cli(["init", "--write"]);
    expect(own.exit).toBe(EXIT.usage);
    expect(own.stderr).toContain(`Run init --replace --cli-version ${VERSION}`);
    expect(own.stderr).not.toContain("adds the stop hook");
  });

  it("leaves a person's own Stop hooks as they are, writes the other three events and says to join init's by hand", async () => {
    const own = [{ hooks: [mine] }];
    write({ Stop: own });

    const previewed = await cli(["init"]);
    expect(previewed).toEqual({
      exit: EXIT.ok,
      stdout: `${JSON.stringify({ hooks: { Stop: own, ...promptKit(VERSION) } }, null, 2)}\n`,
      stderr: `politburo: this is what init --write --cli-version ${VERSION} would write to ${settingsFile()}. Nothing was written.${stopByHand(VERSION)}${noRules(VERSION)}\n`,
    });
    expect((await cli(["init", "--write"])).exit).toBe(EXIT.ok);
    const text = readFileSync(settingsFile(), "utf8");

    for (const args of [
      ["init", "--write"],
      ["init", "--write", "--replace"],
    ]) {
      expect(await cli(args)).toEqual({ exit: EXIT.ok, stdout: current(VERSION, stopByHand(VERSION)), stderr: "" });
      expect(readFileSync(settingsFile(), "utf8")).toBe(text);
    }
  });

  it("names --here in the command that prints the hook to join, for a folder that is no repository", async () => {
    const outside = join(root, "outside");
    mkdirSync(join(outside, ".claude"), { recursive: true });
    writeFileSync(join(outside, ".claude", "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [mine] }] } }));

    const ran = await cli(["init", "--write", "--here"], { cwd: outside });

    expect(ran.exit).toBe(EXIT.ok);
    expect(ran.stdout).toContain(stopByHand(VERSION, "here"));
  });

  it("says init's stop hook joined by hand for the version given is in place, and names one of another version without moving it", async () => {
    write({ ...promptKit(VERSION), Stop: joinedStop(VERSION) });
    expect(await cli(["init", "--write"])).toEqual({
      exit: EXIT.ok,
      stdout: current(
        VERSION,
        ` Its Stop hooks are a person's own, with init's stop hook to run @politburo/cli@${VERSION} joined among them, so init leaves them as they are.`,
      ),
      stderr: "",
    });

    const text = write({ ...promptKit(VERSION), Stop: joinedStop("0.26.0") });
    for (const args of [
      ["init", "--write"],
      ["init", "--write", "--replace"],
    ]) {
      expect(await cli(args)).toEqual({
        exit: EXIT.ok,
        stdout: current(
          VERSION,
          ` Its Stop hooks are a person's own, so init leaves them as they are, its stop hook joined among them to run @politburo/cli@0.26.0 included: for a session to run @politburo/cli@${VERSION}'s, put the one from the hooks init --cli-version ${VERSION} prints in a new folder after git init there in its place by hand.`,
        ),
        stderr: "",
      });
      expect(readFileSync(settingsFile(), "utf8")).toBe(text);
    }
  });

  it("names a spare copy of init's stop hook, and one for another version beside the version given, for a person to take away", async () => {
    const both = [{ hooks: [mine, kitHooks(VERSION).Stop[0].hooks[0], kitHooks("0.26.0").Stop[0].hooks[0]] }];
    write({ ...promptKit(VERSION), Stop: both });
    expect((await cli(["init", "--write"])).stdout).toBe(
      current(
        VERSION,
        ` Its Stop hooks are a person's own, with init's stop hook to run @politburo/cli@${VERSION} joined among them, so init leaves them as they are, its stop hook to run @politburo/cli@0.26.0 joined among them too: take that one away by hand, since each holds the turn.`,
      ),
    );

    const twice = [
      { hooks: [kitHooks(VERSION).Stop[0].hooks[0], mine] },
      { hooks: [kitHooks(VERSION).Stop[0].hooks[0]] },
    ];
    const text = write({ ...promptKit(VERSION), Stop: twice });
    expect((await cli(["init", "--write", "--replace"])).stdout).toBe(
      current(
        VERSION,
        ` Its Stop hooks are a person's own, with init's stop hook to run @politburo/cli@${VERSION} joined among them 2 times, so init leaves them as they are: take away the other by hand, since each holds the turn.`,
      ),
    );
    expect(readFileSync(settingsFile(), "utf8")).toBe(text);
  });

  it("takes a stop line written out for a CLI without the hook for a person's own, since no init wrote one", async () => {
    write(kitHooks("0.20.0"));

    const ran = await cli(["init", "--write", "--replace", "--cli-version", "0.20.0"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(ran.stdout).toContain(
      " Its Stop hooks are a person's own, which init leaves as they are: @politburo/cli@0.20.0 has no stop hook to join to them.",
    );
    expect(hooksIn(readFileSync(settingsFile(), "utf8"))).toEqual(kitHooks("0.20.0"));
  });

  it("for a CLI without the hook, keeps a person's own Stop hooks and other events' hooks, init's joined among them", async () => {
    const other = [{ hooks: [{ type: "command", command: "true" }] }];
    write({ ...kitHooks(VERSION), Notification: other });
    expect((await cli(["init", "--write", "--replace", "--cli-version", "0.20.0"])).exit).toBe(EXIT.ok);
    expect(hooksIn(readFileSync(settingsFile(), "utf8"))).toEqual({ ...promptKit("0.20.0"), Notification: other });

    write({ ...promptKit("0.20.0"), Stop: [{ hooks: [mine] }] });
    expect(await cli(["init", "--write", "--cli-version", "0.20.0"])).toEqual({
      exit: EXIT.ok,
      stdout: current(
        "0.20.0",
        " Its Stop hooks are a person's own, which init leaves as they are: @politburo/cli@0.20.0 has no stop hook to join to them.",
      ),
      stderr: "",
    });

    write({ ...kitHooks(VERSION), Stop: joinedStop(VERSION) });
    const ran = await cli(["init", "--write", "--replace", "--cli-version", "0.20.0"]);
    expect(ran.exit).toBe(EXIT.ok);
    expect(ran.stdout).toContain(
      ` Its Stop hooks are a person's own, and init's stop hook to run @politburo/cli@${VERSION} is joined among them: @politburo/cli@0.20.0 has no stop hook, so init leaves it as it is, for a person to take away by hand.`,
    );
    expect(hooksIn(readFileSync(settingsFile(), "utf8"))).toEqual({
      ...promptKit("0.20.0"),
      Stop: joinedStop(VERSION),
    });
  });
});

describe("init for a CLI before the prompt-submit hook (#263)", () => {
  it("knows the hook from 0.7.0 on, a pre-release of 0.7.0 counting before it", () => {
    for (const [version, has] of [
      ["0.6.0", false],
      ["0.6.99", false],
      ["0.7.0-rc.1", false],
      ["0.7.0", true],
      ["0.7.1", true],
      ["0.7.1-rc.1", true],
      ["0.8.0", true],
      ["0.10.0", true],
      ["1.0.0", true],
      ["1.0.0-rc.1", true],
      ["0.0.9", false],
    ] as const) {
      expect({ version, has: hasPromptHook(version) }).toEqual({ version, has });
    }
  });

  it("writes only the other two events for a CLI without it, and all three from 0.7.0", async () => {
    for (const version of ["0.6.0", "0.7.0-rc.1"]) {
      expect((await cli(["init", "--cli-version", version])).stdout).toBe(
        `${JSON.stringify({ hooks: olderKit(version) }, null, 2)}\n`,
      );
    }
    expect((await cli(["init", "--cli-version", "0.7.0"])).stdout).toBe(
      `${JSON.stringify({ hooks: promptKit("0.7.0") }, null, 2)}\n`,
    );
  });

  it("with --replace, takes away the prompt-submit hook an init wrote, and is then in place", async () => {
    expect((await cli(["init", "--write"])).exit).toBe(EXIT.ok);

    const ran = await cli(["init", "--write", "--replace", "--cli-version", "0.6.0"]);

    expect(ran).toEqual({
      exit: EXIT.ok,
      stdout: `politburo: wrote the session kit's hooks to ${settingsFile()}, to run @politburo/cli@0.6.0, in place of the hooks it wrote to run @politburo/cli@${VERSION}. It took away the prompt-submit hook it wrote to run @politburo/cli@${VERSION} and the stop hook it wrote to run @politburo/cli@${VERSION}, since @politburo/cli@0.6.0 has neither. Review it, and commit it so every session that runs at the repository's top runs them.${noRules("0.6.0")}\n`,
      stderr: "",
    });
    expect(hooksIn(readFileSync(settingsFile(), "utf8"))).toEqual(olderKit("0.6.0"));
    expect((await cli(["init", "--write", "--cli-version", "0.6.0"])).stdout).toBe(
      `politburo: ${settingsFile()} already has the hooks init writes to run @politburo/cli@0.6.0. Nothing was written.${noRules("0.6.0")}\n`,
    );
  });

  it("with --replace, takes away the stop hook alone for a CLI with a prompt-submit hook but no stop hook", async () => {
    expect((await cli(["init", "--write"])).exit).toBe(EXIT.ok);

    const refused = await cli(["init", "--write", "--cli-version", "0.20.0"]);
    const previewed = await cli(["init", "--replace", "--cli-version", "0.20.0"]);
    const ran = await cli(["init", "--write", "--replace", "--cli-version", "0.20.0"]);

    expect(refused.stderr).toContain("@politburo/cli@0.20.0 has no stop hook, so that takes away the one init wrote.");
    expect(previewed.stderr).toBe(
      `politburo: this is what init --write --replace --cli-version 0.20.0 would write to ${settingsFile()}, in place of the hooks it wrote to run @politburo/cli@${VERSION}. It would take away the stop hook it wrote to run @politburo/cli@${VERSION}, since @politburo/cli@0.20.0 has none. Nothing was written.${noRules("0.20.0")}\n`,
    );
    expect(ran.stdout).toBe(
      `politburo: wrote the session kit's hooks to ${settingsFile()}, to run @politburo/cli@0.20.0, in place of the hooks it wrote to run @politburo/cli@${VERSION}. It took away the stop hook it wrote to run @politburo/cli@${VERSION}, since @politburo/cli@0.20.0 has none. Review it, and commit it so every session that runs at the repository's top runs them.${noRules("0.20.0")}\n`,
    );
    expect(hooksIn(readFileSync(settingsFile(), "utf8"))).toEqual(promptKit("0.20.0"));
  });

  it("with --replace, takes away alone a prompt-submit hook written for that very version, naming no version replaced", async () => {
    mkdirSync(join(repository, ".claude"));
    // init in 0.7.0 wrote all three events for an older version too.
    writeFileSync(settingsFile(), JSON.stringify({ hooks: promptKit("0.6.0") }));

    const previewed = await cli(["init", "--replace", "--cli-version", "0.6.0"]);
    const ran = await cli(["init", "--write", "--replace", "--cli-version", "0.6.0"]);

    expect(previewed.stderr).toBe(
      `politburo: this is what init --write --replace --cli-version 0.6.0 would write to ${settingsFile()}. It would take away the prompt-submit hook it wrote to run @politburo/cli@0.6.0, since @politburo/cli@0.6.0 has none. Nothing was written.${noRules("0.6.0")}\n`,
    );
    expect(ran.stdout).toBe(
      `politburo: wrote the session kit's hooks to ${settingsFile()}, to run @politburo/cli@0.6.0. It took away the prompt-submit hook it wrote to run @politburo/cli@0.6.0, since @politburo/cli@0.6.0 has none. Review it, and commit it so every session that runs at the repository's top runs them.${noRules("0.6.0")}\n`,
    );
    expect(hooksIn(readFileSync(settingsFile(), "utf8"))).toEqual(olderKit("0.6.0"));
  });

  it("without --replace, refuses the prompt-submit hook an init wrote, which the older CLI has none of", async () => {
    expect((await cli(["init", "--write"])).exit).toBe(EXIT.ok);
    const text = readFileSync(settingsFile(), "utf8");

    const ran = await cli(["init", "--write", "--cli-version", "0.6.0"]);

    expect(ran.exit).toBe(EXIT.usage);
    expect(ran.stderr).toContain(
      `already has the hooks init writes, to run @politburo/cli@${VERSION}. Run init --replace`,
    );
    expect(ran.stderr).toContain(
      " @politburo/cli@0.6.0 has neither a prompt-submit hook nor a stop hook, so that takes away the ones init wrote.",
    );
    expect(readFileSync(settingsFile(), "utf8")).toBe(text);
  });
});

describe("init's prompt-submit hook joined by hand among a person's own (#263)", () => {
  const mine = { type: "command", command: "echo mine" };
  /** A person's own prompt-submit hooks, with init's for the version given joined among them as init says to. */
  const joinedFor = (version: string) => [
    { hooks: [mine, kitHooks(version).UserPromptSubmit[0].hooks[0]] },
    { matcher: "x", hooks: [mine] },
  ];
  const write = (prompt: unknown): void => {
    mkdirSync(join(repository, ".claude"), { recursive: true });
    writeFileSync(
      settingsFile(),
      JSON.stringify({ hooks: { ...olderKit(VERSION), UserPromptSubmit: prompt, Stop: kitHooks(VERSION).Stop } }),
    );
  };
  const written = (sentence: string): string =>
    `politburo: wrote the session kit's hooks to ${settingsFile()}, to run @politburo/cli@${VERSION}. Review it, and commit it so every session that runs at the repository's top runs them.${sentence}${noRules(VERSION)}\n`;
  const current = (sentence: string): string =>
    `politburo: ${settingsFile()} already has the hooks init writes to run @politburo/cli@${VERSION}. Nothing was written.${sentence}${noRules(VERSION)}\n`;

  it("without --replace, leaves one of another version as it is and names it, with the command that moves it", async () => {
    write(joinedFor("0.7.0"));
    const text = readFileSync(settingsFile(), "utf8");
    const left = ` Its UserPromptSubmit hooks are a person's own, so init leaves them as they are, its prompt-submit hook joined among them to run @politburo/cli@0.7.0 included: init --replace --cli-version ${VERSION} shows that one moved to @politburo/cli@${VERSION}, and the same with --write moves it.`;

    expect(await cli(["init", "--write"])).toEqual({ exit: EXIT.ok, stdout: current(left), stderr: "" });
    expect(readFileSync(settingsFile(), "utf8")).toBe(text);

    // Writing the other two events into a file without them, it still moves nothing.
    writeFileSync(settingsFile(), JSON.stringify({ hooks: { UserPromptSubmit: joinedFor("0.7.0") } }));
    expect(await cli(["init", "--write"])).toEqual({ exit: EXIT.ok, stdout: written(left), stderr: "" });
    expect(hooksIn(readFileSync(settingsFile(), "utf8"))).toEqual({
      UserPromptSubmit: joinedFor("0.7.0"),
      ...olderKit(VERSION),
      Stop: kitHooks(VERSION).Stop,
    });
  });

  it("with --replace, moves it to the version given, leaving the person's own hooks and entries as they are", async () => {
    write(joinedFor("0.7.0"));

    const ran = await cli(["init", "--write", "--replace"]);

    expect(ran).toEqual({
      exit: EXIT.ok,
      stdout: written(
        ` Its UserPromptSubmit hooks are a person's own, which init leaves as they are, but for its prompt-submit hook joined among them, which it moves from @politburo/cli@0.7.0 to @politburo/cli@${VERSION}.`,
      ),
      stderr: "",
    });
    expect(hooksIn(readFileSync(settingsFile(), "utf8"))).toEqual({
      ...olderKit(VERSION),
      Stop: kitHooks(VERSION).Stop,
      UserPromptSubmit: joinedFor(VERSION),
    });

    // Moved, it is in place: init says so, and no longer says to join it by hand.
    const again = ` Its UserPromptSubmit hooks are a person's own, with init's prompt-submit hook to run @politburo/cli@${VERSION} joined among them, so init leaves them as they are.`;
    for (const args of [
      ["init", "--write"],
      ["init", "--write", "--replace"],
    ]) {
      expect(await cli(args)).toEqual({ exit: EXIT.ok, stdout: current(again), stderr: "" });
    }
  });

  it("moves the first joined hook and drops a second, a spare copy", async () => {
    const own = kitHooks(VERSION).UserPromptSubmit[0].hooks[0];
    write([
      { hooks: [mine, kitHooks("0.7.0").UserPromptSubmit[0].hooks[0]] },
      { matcher: "x", hooks: [own] },
      { hooks: [] },
    ]);

    expect((await cli(["init", "--write", "--replace"])).exit).toBe(EXIT.ok);

    expect(hooksIn(readFileSync(settingsFile(), "utf8")).UserPromptSubmit).toEqual([
      { hooks: [mine, own] },
      { hooks: [] },
    ]);
  });

  it("for a CLI without the hook, leaves one joined as it is, and says the CLI has none", async () => {
    write(joinedFor(VERSION));

    const ran = await cli(["init", "--write", "--replace", "--cli-version", "0.6.0"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(ran.stdout).toContain(
      ` Its UserPromptSubmit hooks are a person's own, and init's prompt-submit hook to run @politburo/cli@${VERSION} is joined among them: @politburo/cli@0.6.0 has no prompt-submit hook, so init leaves it as it is, for a person to take away by hand.\n`,
    );
    expect(hooksIn(readFileSync(settingsFile(), "utf8"))).toEqual({
      ...olderKit("0.6.0"),
      UserPromptSubmit: joinedFor(VERSION),
    });
  });

  it("on an ordinary upgrade without --replace, says what --replace does to one joined, for a CLI with the hook and one without", async () => {
    mkdirSync(join(repository, ".claude"), { recursive: true });
    writeFileSync(
      settingsFile(),
      JSON.stringify({ hooks: { ...olderKit("0.7.0"), UserPromptSubmit: joinedFor("0.7.0") } }),
    );
    const text = readFileSync(settingsFile(), "utf8");

    const up = await cli(["init", "--write"]);
    const down = await cli(["init", "--write", "--cli-version", "0.6.0"]);

    expect(up.exit).toBe(EXIT.usage);
    expect(up.stderr).toContain(
      ` That also moves init's prompt-submit hook joined among a person's own UserPromptSubmit hooks from @politburo/cli@0.7.0 to @politburo/cli@${VERSION}.`,
    );
    expect(down.exit).toBe(EXIT.usage);
    expect(down.stderr).toContain(
      " That leaves init's prompt-submit hook to run @politburo/cli@0.7.0, joined among a person's own UserPromptSubmit hooks, as it is, since @politburo/cli@0.6.0 has none, for a person to take away by hand.",
    );
    expect(readFileSync(settingsFile(), "utf8")).toBe(text);

    // Two copies, one already at the version given: --replace keeps one and says so.
    writeFileSync(
      settingsFile(),
      JSON.stringify({
        hooks: {
          ...olderKit("0.7.0"),
          UserPromptSubmit: [...joinedFor(VERSION), { hooks: [kitHooks("0.7.0").UserPromptSubmit[0].hooks[0]] }],
        },
      }),
    );
    expect((await cli(["init", "--write"])).stderr).toContain(
      ` That also keeps one of the 2 copies of init's prompt-submit hook joined among a person's own UserPromptSubmit hooks, to run @politburo/cli@${VERSION}, and takes away the other.`,
    );

    // Three copies: one kept and the other two taken away, for a CLI with the hook; every copy left, for one without.
    const three = [
      ...joinedFor(VERSION),
      { hooks: [kitHooks("0.7.0").UserPromptSubmit[0].hooks[0]] },
      { hooks: [kitHooks(VERSION).UserPromptSubmit[0].hooks[0]] },
    ];
    writeFileSync(settingsFile(), JSON.stringify({ hooks: { ...olderKit("0.7.0"), UserPromptSubmit: three } }));
    expect((await cli(["init", "--write"])).stderr).toContain(
      ` That also keeps one of the 3 copies of init's prompt-submit hook joined among a person's own UserPromptSubmit hooks, to run @politburo/cli@${VERSION}, and takes away the other 2.`,
    );
    expect((await cli(["init", "--write", "--cli-version", "0.6.0"])).stderr).toContain(
      ` That leaves init's prompt-submit hook to run @politburo/cli@${VERSION} and @politburo/cli@0.7.0, joined among a person's own UserPromptSubmit hooks 3 times, every copy as it is, since @politburo/cli@0.6.0 has none, for a person to take away by hand.`,
    );
  });

  it("names three or more copies as such, and takes away every spare one", async () => {
    const own = kitHooks(VERSION).UserPromptSubmit[0].hooks[0];
    const older = kitHooks("0.7.0").UserPromptSubmit[0].hooks[0];
    const three = [{ hooks: [mine, own] }, { hooks: [older] }, { matcher: "x", hooks: [own, mine] }];
    write(three);
    const versions = `@politburo/cli@${VERSION} and @politburo/cli@0.7.0`;

    const plain = await cli(["init", "--write"]);
    const previewed = await cli(["init", "--replace"]);
    const ran = await cli(["init", "--write", "--replace"]);

    expect(plain.stdout).toBe(
      current(
        ` Its UserPromptSubmit hooks are a person's own, so init leaves them as they are, its prompt-submit hook joined among them 3 times to run ${versions} included: init --replace --cli-version ${VERSION} shows one kept, to run @politburo/cli@${VERSION}, and the other 2 taken away, and the same with --write does it.`,
      ),
    );
    expect(previewed.stderr).toContain(
      ` but for its prompt-submit hook joined among them 3 times to run ${versions}: it would keep one, to run @politburo/cli@${VERSION}, and would take away the other 2.\n`,
    );
    expect(ran.stdout).toBe(
      written(
        ` Its UserPromptSubmit hooks are a person's own, which init leaves as they are, but for its prompt-submit hook joined among them 3 times to run ${versions}: it keeps one, to run @politburo/cli@${VERSION}, and takes away the other 2.`,
      ),
    );
    expect(hooksIn(readFileSync(settingsFile(), "utf8")).UserPromptSubmit).toEqual([
      { hooks: [mine, own] },
      { matcher: "x", hooks: [mine] },
    ]);
  });

  it("for a CLI without the hook, names how many copies are joined, and leaves every one", async () => {
    const older = kitHooks("0.7.0").UserPromptSubmit[0].hooks[0];
    const prompt = [{ hooks: [mine, older] }, { hooks: [older] }];
    write(prompt);

    const ran = await cli(["init", "--write", "--replace", "--cli-version", "0.6.0"]);

    expect(ran.stdout).toContain(
      " Its UserPromptSubmit hooks are a person's own, and init's prompt-submit hook to run @politburo/cli@0.7.0 is joined among them 2 times: @politburo/cli@0.6.0 has no prompt-submit hook, so init leaves every copy as it is, for a person to take away by hand.\n",
    );
    expect(hooksIn(readFileSync(settingsFile(), "utf8")).UserPromptSubmit).toEqual(prompt);
  });

  it("names --here in the command that moves a joined hook, for a folder that is no repository", async () => {
    const outside = join(root, "outside");
    mkdirSync(join(outside, ".claude"), { recursive: true });
    const file = join(outside, ".claude", "settings.json");
    for (const prompt of [
      joinedFor("0.7.0"),
      [...joinedFor(VERSION), { hooks: [mine, kitHooks(VERSION).UserPromptSubmit[0].hooks[0]] }],
    ]) {
      writeFileSync(
        file,
        JSON.stringify({ hooks: { ...olderKit(VERSION), UserPromptSubmit: prompt, Stop: kitHooks(VERSION).Stop } }),
      );

      const ran = await cli(["init", "--write", "--here"], { cwd: outside });

      expect(ran.exit).toBe(EXIT.ok);
      expect(ran.stdout).toContain(` init --replace --here --cli-version ${VERSION} shows `);
    }
  });

  it("with --replace, says in a preview what it would move, and nothing it has not done", async () => {
    write(joinedFor("0.7.0"));
    const text = readFileSync(settingsFile(), "utf8");

    const ran = await cli(["init", "--replace"]);

    expect(ran.stderr).toBe(
      `politburo: this is what init --write --replace --cli-version ${VERSION} would write to ${settingsFile()}. Nothing was written. Its UserPromptSubmit hooks are a person's own, which init leaves as they are, but for its prompt-submit hook joined among them, which it would move from @politburo/cli@0.7.0 to @politburo/cli@${VERSION}.${noRules(VERSION)}\n`,
    );
    expect(readFileSync(settingsFile(), "utf8")).toBe(text);
  });

  it("with --replace, says it takes away a second copy, of another version or of the version given", async () => {
    const own = kitHooks(VERSION).UserPromptSubmit[0].hooks[0];
    for (const second of ["0.7.0", VERSION]) {
      write([{ hooks: [mine, own] }, { hooks: [kitHooks(second).UserPromptSubmit[0].hooks[0]] }]);
      const versions =
        second === VERSION ? `@politburo/cli@${VERSION}` : `@politburo/cli@${VERSION} and @politburo/cli@0.7.0`;

      const previewed = await cli(["init", "--replace"]);
      const ran = await cli(["init", "--write", "--replace"]);

      expect(previewed.stderr).toContain(
        ` but for its prompt-submit hook joined among them 2 times to run ${versions}: it would keep one, to run @politburo/cli@${VERSION}, and would take away the other.\n`,
      );
      expect(ran).toEqual({
        exit: EXIT.ok,
        stdout: written(
          ` Its UserPromptSubmit hooks are a person's own, which init leaves as they are, but for its prompt-submit hook joined among them 2 times to run ${versions}: it keeps one, to run @politburo/cli@${VERSION}, and takes away the other.`,
        ),
        stderr: "",
      });
      expect(hooksIn(readFileSync(settingsFile(), "utf8")).UserPromptSubmit).toEqual([{ hooks: [mine, own] }]);
    }
  });

  it("without --replace, names two copies at the version given and the command that takes one away, and changes nothing", async () => {
    const own = kitHooks(VERSION).UserPromptSubmit[0].hooks[0];
    write([{ hooks: [mine, own] }, { hooks: [own] }]);
    const text = readFileSync(settingsFile(), "utf8");

    expect(await cli(["init", "--write"])).toEqual({
      exit: EXIT.ok,
      stdout: current(
        ` Its UserPromptSubmit hooks are a person's own, so init leaves them as they are, its prompt-submit hook joined among them 2 times to run @politburo/cli@${VERSION} included: init --replace --cli-version ${VERSION} shows one kept, to run @politburo/cli@${VERSION}, and the other taken away, and the same with --write does it.`,
      ),
      stderr: "",
    });
    expect(readFileSync(settingsFile(), "utf8")).toBe(text);
  });

  it("for a CLI without the hook, says a person's own prompt-submit hooks are left as they are, with none to join", async () => {
    mkdirSync(join(repository, ".claude"), { recursive: true });
    writeFileSync(
      settingsFile(),
      JSON.stringify({ hooks: { ...olderKit("0.6.0"), UserPromptSubmit: [{ hooks: [mine] }] } }),
    );

    const ran = await cli(["init", "--write", "--cli-version", "0.6.0"]);

    expect(ran.stdout).toBe(
      `politburo: ${settingsFile()} already has the hooks init writes to run @politburo/cli@0.6.0. Nothing was written. Its UserPromptSubmit hooks are a person's own, which init leaves as they are: @politburo/cli@0.6.0 has no prompt-submit hook to join to them.${noRules("0.6.0")}\n`,
    );
  });

  it("takes a joined hook whose version is not exact for the person's own, and names no such version", async () => {
    const unquoted = (version: string) => {
      const hook = kitHooks("0.7.0").UserPromptSubmit[0].hooks[0];
      // The version in the command as it stands, unquoted, so the line's pattern reads it. A version with an escape is
      // refused twice over: by the check, and by the line init writes for it, which quotes it and so differs. The
      // latest and 0.7 cases are the ones that test the check alone.
      return { ...hook, command: hook.command.replace("@politburo/cli@0.7.0 ", `@politburo/cli@${version} `) };
    };
    for (const [version, hook] of [
      ["latest", kitHooks("latest").UserPromptSubmit[0].hooks[0]],
      ["0.7", kitHooks("0.7").UserPromptSubmit[0].hooks[0]],
      ["0.7.0\u001b[2J", kitHooks("0.7.0\u001b[2J").UserPromptSubmit[0].hooks[0]],
      ["0.7.0\u001b[2J", unquoted("0.7.0\u001b[2J")],
    ] as const) {
      const prompt = [{ hooks: [mine, hook] }];
      write(prompt);

      const ran = await cli(["init", "--write", "--replace"]);

      expect(ran.stdout).toContain("join init's prompt-submit hook to them by hand");
      expect(ran.stdout).not.toContain(version);
      expect(hooksIn(readFileSync(settingsFile(), "utf8")).UserPromptSubmit).toEqual(prompt);
    }
  });

  it("takes a hook that is not exactly init's for the person's own, and moves nothing", async () => {
    const hook = { ...kitHooks("0.7.0").UserPromptSubmit[0].hooks[0], timeout: 99 };
    const prompt = [{ hooks: [mine, hook] }];
    write(prompt);

    const ran = await cli(["init", "--write", "--replace"]);

    expect(ran.stdout).toContain("join init's prompt-submit hook to them by hand");
    expect(hooksIn(readFileSync(settingsFile(), "utf8")).UserPromptSubmit).toEqual(prompt);
  });
});

describe("the hooks' command lines", () => {
  let bin: string;
  let record: string;

  beforeEach(() => {
    bin = join(root, "bin");
    record = join(root, "npx-ran");
    mkdirSync(bin);
    fakeNpx(0);
  });

  /** Puts a fake `npx` on the test's PATH that records its arguments, prints a line and ends with `exit`. */
  const fakeNpx = (exit: number): void => {
    writeFileSync(join(bin, "npx"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${record}'\necho npx started\nexit ${exit}\n`, {
      mode: 0o755,
    });
  };

  const both = (): readonly string[] => [hookCommands(VERSION).sessionStart, hookCommands(VERSION).toolUse];

  it("start nothing, print nothing and end with 0 with no sessions kept, wherever the state folder is", async () => {
    const elsewhere = join(root, "state");
    mkdirSync(elsewhere);
    mkdirSync(join(home, ".politburo"));
    for (const env of [
      { PATH: bin, HOME: home },
      { PATH: bin, HOME: home, POLITBURO_HOME: "" },
      { PATH: bin, HOME: home, POLITBURO_HOME: elsewhere },
    ]) {
      for (const command of both()) {
        expect(await shell(command, env)).toEqual({ exit: 0, stdout: "", stderr: "" });
      }
    }
    expect(existsSync(record)).toBe(false);
  });

  it("start the pinned CLI through npx with sessions kept, in the home folder or POLITBURO_HOME", async () => {
    const elsewhere = join(root, "state");
    mkdirSync(join(elsewhere, "sessions"), { recursive: true });
    mkdirSync(join(home, ".politburo", "sessions"), { recursive: true });
    for (const env of [
      { PATH: bin, HOME: home },
      { PATH: bin, HOME: home, POLITBURO_HOME: "" },
      { PATH: bin, HOME: root, POLITBURO_HOME: elsewhere },
    ]) {
      for (const [command, hook] of [
        [hookCommands(VERSION).sessionStart, "session-start"],
        [hookCommands(VERSION).toolUse, "tool-use"],
      ] as const) {
        rmSync(record, { force: true });

        expect(await shell(command, env)).toEqual({ exit: 0, stdout: "npx started\n", stderr: "" });
        expect(readFileSync(record, "utf8")).toBe(
          `--prefer-offline\n-y\n@politburo/cli@${VERSION}\nhook\n${hook}\n--hook-input\n`,
        );
      }
    }
  });

  it("with sessions kept and no npx, session-start says it cannot run and tool-use says nothing, both with 0", async () => {
    mkdirSync(join(home, ".politburo", "sessions"), { recursive: true });
    const empty = join(root, "empty-bin");
    mkdirSync(empty);
    const env = { PATH: empty, HOME: home };

    expect(await shell(hookCommands(VERSION).sessionStart, env)).toEqual({
      exit: 0,
      stdout: "politburo: the session kit cannot run: it needs Node, with npx, on the PATH.\n",
      stderr: "",
    });
    expect(await shell(hookCommands(VERSION).toolUse, env)).toEqual({ exit: 0, stdout: "", stderr: "" });
  });

  it("pass on the CLI's 0 and 2, and end any other ending of npx with 0, session-start saying so", async () => {
    mkdirSync(join(home, ".politburo", "sessions"), { recursive: true });
    const env = { PATH: bin, HOME: home };
    for (const exit of [0, 2]) {
      fakeNpx(exit);
      for (const command of both()) {
        expect(await shell(command, env)).toEqual({ exit, stdout: "npx started\n", stderr: "" });
      }
    }
    for (const exit of [1, 3, 127]) {
      fakeNpx(exit);
      expect(await shell(hookCommands(VERSION).sessionStart, env)).toEqual({
        exit: 0,
        stdout: `npx started\npolitburo: the session kit could not start the CLI through npx (exit ${exit}).\n`,
        stderr: "",
      });
      expect(await shell(hookCommands(VERSION).toolUse, env)).toEqual({ exit: 0, stdout: "npx started\n", stderr: "" });
    }
  });

  describe("in a folder whose npm settings refuse young releases (#334)", () => {
    /**
     * Puts a fake `npm` on the test's PATH, of `version`, that records each run
     * with a redirection, since the test's PATH holds no other program. It
     * answers `prefix` with `project`, or the folder it runs in, and, as npm
     * does in a workspace package's folder, refuses `config` anywhere but
     * there; there it prints `setting` for `config get min-release-age`.
     */
    const fakeNpm = (setting: string, given: { readonly version?: string; readonly project?: string } = {}): void => {
      const quoted = (text: string): string => `'${text.replaceAll("'", `'"'"'`)}'`;
      writeFileSync(
        join(bin, "npm"),
        [
          "#!/bin/sh",
          `printf '%s\\n' "$*" >> '${record}.npm'`,
          `p=${given.project === undefined ? '"$(pwd)"' : quoted(given.project)}`,
          `case "$*" in --version) echo ${quoted(given.version ?? "11.21.3")};; prefix) printf '%s\\n' "$p";; "config get min-release-age") [ "$(pwd)" = "$p" ] || exit 1; printf '%s\\n' ${quoted(setting)};; *) exit 9;; esac`,
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
    };
    const youngStop = (days: string, exit: number, position = ""): string =>
      `politburo: the session kit could not start @politburo/cli@${VERSION} through npx (exit ${exit}). This folder's npm settings refuse releases younger than ${days} (min-release-age): if that version is younger, that is why, even from npm's cache. Ask your person whether to wait until it is that old or, with their word, run npx --min-release-age=0 -y @politburo/cli@${VERSION} join --again${position} for what this hook prints, and each command that prints with --min-release-age=0 after npx too.`;

    it("session-start names the setting and what the session may do in its one line when npx fails, ending with 0", async () => {
      mkdirSync(join(home, ".politburo", "sessions"), { recursive: true });
      const env = { PATH: bin, HOME: home };
      fakeNpx(1);
      for (const [setting, days] of [
        ["2", "2 days"],
        ["1", "1 day"],
        ["0.5", "0.5 days"],
        ["10", "10 days"],
      ] as const) {
        fakeNpm(setting);

        expect(await shell(hookCommands(VERSION).sessionStart, env)).toEqual({
          exit: 0,
          stdout: `npx started\n${youngStop(days, 1)}\n`,
          stderr: "",
        });
      }
    });

    it("session-start names the position POLITBURO_POSITION gives in the command, as text and never run", async () => {
      mkdirSync(join(home, ".politburo", "sessions"), { recursive: true });
      fakeNpx(1);
      fakeNpm("2");

      expect(
        await shell(hookCommands(VERSION).sessionStart, { PATH: bin, HOME: home, POLITBURO_POSITION: "p-lead" }),
      ).toEqual({ exit: 0, stdout: `npx started\n${youngStop("2 days", 1, " --position p-lead")}\n`, stderr: "" });
      expect(
        await shell(hookCommands(VERSION).sessionStart, {
          PATH: bin,
          HOME: home,
          POLITBURO_POSITION: '$(: >"$HOME/x")',
        }),
      ).toEqual({
        exit: 0,
        stdout: `npx started\n${youngStop("2 days", 1, ' --position $(: >"$HOME/x")')}\n`,
        stderr: "",
      });
      expect(existsSync(join(home, "x"))).toBe(false);
    });

    it("session-start says only that npx failed where the setting is absent, zero or not plain digits, and asks npm nothing when npx works", async () => {
      mkdirSync(join(home, ".politburo", "sessions"), { recursive: true });
      const env = { PATH: bin, HOME: home };
      fakeNpx(1);
      for (const setting of [
        "",
        "0",
        "0.0",
        "undefined",
        "null",
        "-1",
        "2d",
        " 2",
        "2 days",
        "$(echo 2)",
        '2"; echo "x',
      ]) {
        fakeNpm(setting);

        expect(await shell(hookCommands(VERSION).sessionStart, env)).toEqual({
          exit: 0,
          stdout: "npx started\npolitburo: the session kit could not start the CLI through npx (exit 1).\n",
          stderr: "",
        });
      }
      rmSync(join(bin, "npm"));
      expect(await shell(hookCommands(VERSION).sessionStart, env)).toEqual({
        exit: 0,
        stdout: "npx started\npolitburo: the session kit could not start the CLI through npx (exit 1).\n",
        stderr: "",
      });
      fakeNpm("2");
      for (const exit of [0, 2]) {
        fakeNpx(exit);
        rmSync(`${record}.npm`, { force: true });

        expect(await shell(hookCommands(VERSION).sessionStart, env)).toEqual({
          exit,
          stdout: "npx started\n",
          stderr: "",
        });
        expect(existsSync(`${record}.npm`)).toBe(false);
      }
    });

    it("session-start names the setting only for an npm from 11.10, which has the guard", async () => {
      mkdirSync(join(home, ".politburo", "sessions"), { recursive: true });
      const env = { PATH: bin, HOME: home };
      fakeNpx(1);
      for (const [version, named] of [
        ["10.9.9", false],
        ["11.9.0", false],
        ["11.1.0", false],
        ["9.0.0", false],
        ["", false],
        ["11.10.0", true],
        ["11.21.3", true],
        ["12.0.0", true],
      ] as const) {
        fakeNpm("2", { version });

        expect((await shell(hookCommands(VERSION).sessionStart, env)).stdout).toBe(
          named
            ? `npx started\n${youngStop("2 days", 1)}\n`
            : "npx started\npolitburo: the session kit could not start the CLI through npx (exit 1).\n",
        );
      }
    });

    it("session-start asks npm from the folder it takes as its project, as in a workspace package's, and stays in its own", async () => {
      mkdirSync(join(home, ".politburo", "sessions"), { recursive: true });
      const workspace = join(root, "workspace");
      const member = join(workspace, "packages", "a");
      mkdirSync(member, { recursive: true });
      fakeNpx(1);
      fakeNpm("2", { project: workspace });

      const env = { PATH: bin, HOME: home };

      expect(await shell(hookCommands(VERSION).sessionStart, env, member)).toEqual({
        exit: 0,
        stdout: `npx started\n${youngStop("2 days", 1)}\n`,
        stderr: "",
      });
      // The line's last step, run where the hook ran it, still prints the hook's own folder.
      const told = hookCommands(VERSION).sessionStart.replace(/exit 0;; esac/, "pwd; exit 0;; esac");
      expect(await shell(told, env, member)).toEqual({
        exit: 0,
        stdout: `npx started\n${youngStop("2 days", 1)}\n${member}\n`,
        stderr: "",
      });
    });

    it("tool-use and prompt-submit stay silent, the setting named or not", async () => {
      mkdirSync(join(home, ".politburo", "sessions", "acme"), { recursive: true });
      writeFileSync(join(home, ".politburo", "sessions", "acme", "p-lead.listener.json"), "{}\n");
      const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: home };
      fakeNpx(1);
      fakeNpm("2");

      expect(await shell(hookCommands(VERSION).toolUse, env)).toEqual({ exit: 0, stdout: "npx started\n", stderr: "" });
      expect(await shell(hookCommands(VERSION).promptSubmit, env)).toEqual({
        exit: 0,
        stdout: "npx started\n",
        stderr: "",
      });
    });
  });

  describe("the prompt-submit line (#255)", () => {
    const prompt = (): string => hookCommands(VERSION).promptSubmit;
    const acme = (): string => join(home, ".politburo", "sessions", "acme");
    const window = (): string => join(home, ".politburo", "sessions", "prompt-submit.window");
    const nowSeconds = (): number => Math.floor(Date.now() / 1000);
    const env = (): Readonly<Record<string, string>> => ({ PATH: `${bin}:/usr/bin:/bin`, HOME: home });
    const listening = (): void => {
      mkdirSync(acme(), { recursive: true });
      writeFileSync(join(acme(), "p-lead.listener.json"), "{}\n");
    };
    const startsNpx = async (): Promise<boolean> => {
      rmSync(record, { force: true });
      expect((await shell(prompt(), env())).exit).toBe(0);
      return existsSync(record);
    };

    it("starts the CLI at most once a minute, for every session sharing the home, keeping the minute before it starts", async () => {
      listening();
      const before = nowSeconds();

      expect(await startsNpx()).toBe(true);
      const [from = "", until = ""] = readFileSync(window(), "utf8").trim().split(" ");
      expect(Number(until) - Number(from)).toBe(60);
      expect(Number(from)).toBeGreaterThanOrEqual(before);
      expect(await startsNpx()).toBe(false);
      expect(await startsNpx()).toBe(false);
    });

    it("keeps a window of the position's own where POLITBURO_POSITION names one, so one session's prompt never hides another's (#330)", async () => {
      listening();
      const own = (position: string): string =>
        join(home, ".politburo", "sessions", `${position}.prompt-submit.window`);
      const startsAs = async (position: string): Promise<boolean> => {
        rmSync(record, { force: true });
        expect((await shell(prompt(), { ...env(), POLITBURO_POSITION: position })).exit).toBe(0);
        return existsSync(record);
      };

      expect(await startsAs("p-lead")).toBe(true);
      expect(existsSync(own("p-lead"))).toBe(true);
      expect(existsSync(window())).toBe(false);
      expect(await startsAs("p-lead")).toBe(false);
      expect(await startsAs("p_worker-2")).toBe(true);
      expect(await startsAs("p_worker-2")).toBe(false);
      // An id's longest, 64 characters, is still a position's own.
      expect(await startsAs("p".repeat(64))).toBe(true);
      expect(existsSync(own("p".repeat(64)))).toBe(true);
      // A session that names no position shares the home's window, which neither spent.
      expect(await startsNpx()).toBe(true);
      expect(await startsAs("p-lead")).toBe(false);
    });

    it("takes the home's window for a POLITBURO_POSITION that is not an id's characters, so it names no path outside the folder", async () => {
      listening();
      // One past an id's 64 characters reads as no id, whose window's name the file system might refuse.
      for (const position of ["../p-lead", "p lead", "p/lead", "*", "$(touch nope)", "p".repeat(65)]) {
        rmSync(window(), { force: true });
        rmSync(record, { force: true });
        expect(await shell(prompt(), { ...env(), POLITBURO_POSITION: position })).toEqual({
          exit: 0,
          stdout: "npx started\n",
          stderr: "",
        });
        expect(existsSync(window())).toBe(true);
      }
      expect(readdirSync(join(home, ".politburo"))).toEqual(["sessions"]);
      expect(readdirSync(join(home, ".politburo", "sessions")).sort()).toEqual(["acme", "prompt-submit.window"]);
      expect(existsSync(join(root, "nope"))).toBe(false);
    });

    it("starts the CLI once the minute is past, and when the clock is before it, as after the clock went back", async () => {
      listening();
      for (const [from, until] of [
        [nowSeconds() - 120, nowSeconds() - 60],
        [nowSeconds() + 600, nowSeconds() + 660],
      ]) {
        writeFileSync(window(), `${from} ${until}\n`);
        expect(await startsNpx()).toBe(true);
        expect(await startsNpx()).toBe(false);
      }
    });

    it("holds the CLI back from the window's first second up to the second before its end, and starts it at the end and after", async () => {
      listening();
      // A `date` of the test's own, ahead of the system's on the PATH, gives each second asked for.
      const clock = join(root, "clock");
      mkdirSync(clock);
      const at = async (second: number): Promise<boolean> => {
        writeFileSync(join(clock, "date"), `#!/bin/sh\necho ${second}\n`, { mode: 0o755 });
        writeFileSync(window(), "1000 1060\n");
        rmSync(record, { force: true });
        expect((await shell(prompt(), { ...env(), PATH: `${clock}:${env().PATH}` })).exit).toBe(0);
        return existsSync(record);
      };

      expect(await at(999)).toBe(true);
      expect(await at(1000)).toBe(false);
      expect(await at(1059)).toBe(false);
      expect(await at(1060)).toBe(true);
      expect(await at(1061)).toBe(true);
    });

    it("takes a window that does not read as two numbers as due, and ends with 0, never the shell's 2", async () => {
      listening();
      for (const text of ["", "x y\n", "1\n", "$(touch nope) 9\n", "1e3 2e3\n"]) {
        writeFileSync(window(), text);
        expect(await startsNpx()).toBe(true);
      }
      expect(existsSync(join(root, "nope"))).toBe(false);
    });

    it("starts no CLI when it cannot keep the minute, so a folder it cannot write never starts Node at every prompt", async () => {
      listening();
      // A folder in the window's place cannot be written as a file, whoever runs the test, root included.
      mkdirSync(window());

      // Silent too: a line on either stream would join the conversation at the prompt.
      expect(await shell(prompt(), env())).toEqual({ exit: 0, stdout: "", stderr: "" });
      expect(existsSync(record)).toBe(false);
    });

    it("starts nothing and ends with 0 while no listener has kept a file, with sessions kept or none", async () => {
      expect(await shell(prompt(), env())).toEqual({ exit: 0, stdout: "", stderr: "" });
      mkdirSync(acme(), { recursive: true });
      writeFileSync(join(acme(), "p-lead.json"), "{}\n");
      // A listener from a CLI before #255 keeps no file, so its prompts wait on nothing.
      expect(await shell(prompt(), env())).toEqual({ exit: 0, stdout: "", stderr: "" });
      expect(existsSync(record)).toBe(false);
    });

    it("starts the pinned CLI with the hook's input once a listener has kept a file, in the home folder or POLITBURO_HOME", async () => {
      const elsewhere = join(root, "state");
      for (const [folder, given] of [
        [acme(), env()],
        [join(elsewhere, "sessions", "acme"), { ...env(), HOME: root, POLITBURO_HOME: elsewhere }],
      ] as const) {
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, "p-lead.listener.json"), "{}\n");
        rmSync(record, { force: true });

        expect(await shell(prompt(), given)).toEqual({ exit: 0, stdout: "npx started\n", stderr: "" });
        expect(readFileSync(record, "utf8")).toBe(
          `--prefer-offline\n-y\n@politburo/cli@${VERSION}\nhook\nprompt-submit\n--hook-input\n`,
        );
      }
    });

    it("ends with 0 whatever npx ends with, 2 included, since 2 would refuse the person's prompt, and says nothing with no npx", async () => {
      mkdirSync(acme(), { recursive: true });
      writeFileSync(join(acme(), "p-lead.listener.json"), "{}\n");
      for (const exit of [0, 1, 2, 3, 127]) {
        fakeNpx(exit);
        rmSync(window(), { force: true });
        expect(await shell(prompt(), env())).toEqual({
          exit: 0,
          stdout: "npx started\n",
          stderr: "",
        });
      }
      // A PATH with the system's date and no npx.
      const noNpx = join(root, "no-npx");
      mkdirSync(noNpx);
      symlinkSync(execFileSync("/bin/sh", ["-c", "command -v date"], { encoding: "utf8" }).trim(), join(noNpx, "date"));
      rmSync(window(), { force: true });
      expect(await shell(prompt(), { PATH: noNpx, HOME: home })).toEqual({ exit: 0, stdout: "", stderr: "" });
      expect(existsSync(window())).toBe(true);
    });
  });

  describe("the stop line (#538)", () => {
    const stop = (): string => hookCommands(VERSION).stop;

    it("starts nothing, prints nothing and ends with 0 with no sessions kept", async () => {
      mkdirSync(join(home, ".politburo"));
      expect(await shell(stop(), { PATH: bin, HOME: home })).toEqual({ exit: 0, stdout: "", stderr: "" });
      expect(existsSync(record)).toBe(false);
    });

    it("starts the pinned CLI's stop hook through npx with sessions kept, and passes on what it prints", async () => {
      mkdirSync(join(home, ".politburo", "sessions"), { recursive: true });

      expect(await shell(stop(), { PATH: bin, HOME: home })).toEqual({ exit: 0, stdout: "npx started\n", stderr: "" });
      expect(readFileSync(record, "utf8")).toBe(
        `--prefer-offline\n-y\n@politburo/cli@${VERSION}\nhook\nstop\n--hook-input\n`,
      );
    });

    it("ends with 0 whatever npx ends with, 2 included, since 2 would hold the turn, and says nothing with no npx", async () => {
      mkdirSync(join(home, ".politburo", "sessions"), { recursive: true });
      for (const exit of [0, 1, 2, 3, 127]) {
        fakeNpx(exit);
        expect({ exit, ran: await shell(stop(), { PATH: bin, HOME: home }) }).toEqual({
          exit,
          ran: { exit: 0, stdout: "npx started\n", stderr: "" },
        });
      }
      const empty = join(root, "empty-bin");
      mkdirSync(empty);
      expect(await shell(stop(), { PATH: empty, HOME: home })).toEqual({ exit: 0, stdout: "", stderr: "" });
    });
  });

  describe("the tool-use line's heartbeat test", () => {
    const path = (): string => `${bin}:/usr/bin:/bin`;
    const sessions = (): string => join(home, ".politburo", "sessions");
    const nowSeconds = (): number => Math.floor(Date.now() / 1000);

    /** Keeps a session as the CLI does for the test: its state, and when given, the window, written after it. */
    const keep = (given: {
      readonly workspace?: string;
      readonly position: string;
      readonly window?: string;
      readonly stop?: true;
    }): string => {
      const folder = join(sessions(), given.workspace ?? "acme");
      mkdirSync(folder, { recursive: true });
      const state = join(folder, `${given.position}.json`);
      writeFileSync(state, "{}\n");
      // The state written ten seconds before the window, as a heartbeat's start after a report-in leaves them.
      const before = nowSeconds() - 10;
      utimesSync(state, before, before);
      if (given.window !== undefined) writeFileSync(join(folder, `${given.position}.heartbeat.window`), given.window);
      if (given.stop === true) writeFileSync(join(folder, `${given.position}.stop.json`), "{}\n");
      return folder;
    };
    const fresh = (): string => `${nowSeconds() - 1} ${nowSeconds() + 60}\n`;

    /** Runs the tool-use line and says whether it started npx, after checking it ended with 0 and npx's own output. */
    const startsNpx = async (env: Readonly<Record<string, string>> = {}): Promise<boolean> => {
      rmSync(record, { force: true });
      const ran = await shell(hookCommands(VERSION).toolUse, { PATH: path(), HOME: home, ...env });
      const started = existsSync(record);
      expect(ran).toEqual({ exit: 0, stdout: started ? "npx started\n" : "", stderr: "" });
      return started;
    };

    it("starts nothing inside the window with no stop kept, and passes over the session's other kept files", async () => {
      const folder = keep({ position: "p-lead", window: fresh() });
      writeFileSync(join(folder, "p-lead.charter.json"), "{}\n");
      writeFileSync(join(folder, "p-lead.heartbeat.json"), "{}\n");

      expect(await startsNpx()).toBe(false);
      expect(await startsNpx({ POLITBURO_POSITION: "" })).toBe(false);
    });

    it("starts the CLI with the window missing, before it, after it or not two numbers", async () => {
      const folder = keep({ position: "p-lead" });
      const window = join(folder, "p-lead.heartbeat.window");
      expect(await startsNpx()).toBe(true);
      for (const text of [
        `${nowSeconds() + 5} ${nowSeconds() + 65}\n`,
        `${nowSeconds() - 61} ${nowSeconds() - 1}\n`,
        `${nowSeconds() - 60} ${nowSeconds()}\n`,
        "soon later\n",
        "",
        `${nowSeconds() - 1}\n`,
      ]) {
        writeFileSync(window, text);
        expect(await startsNpx()).toBe(true);
      }
    });

    it("starts nothing from the window's first second to the one before its last, and starts the CLI a second outside", async () => {
      const window = join(keep({ position: "p-lead" }), "p-lead.heartbeat.window");
      // Early in a second, so the shell's clock reads the second the window was written for.
      const inSecond = async (text: (now: number) => string): Promise<boolean> => {
        while (Date.now() % 1000 > 300) await new Promise((resolve) => setTimeout(resolve, 20));
        writeFileSync(window, text(nowSeconds()));
        return startsNpx();
      };

      expect(await inSecond((now) => `${now} ${now + 60}\n`)).toBe(false);
      expect(await inSecond((now) => `${now + 1} ${now + 61}\n`)).toBe(true);
      expect(await inSecond((now) => `${now - 59} ${now + 1}\n`)).toBe(false);
      expect(await inSecond((now) => `${now - 60} ${now}\n`)).toBe(true);
    });

    it("starts the CLI when the state was written after the window, as a later report-in writes it", async () => {
      const folder = keep({ position: "p-lead", window: fresh() });
      const later = nowSeconds() + 5;
      utimesSync(join(folder, "p-lead.json"), later, later);

      expect(await startsNpx()).toBe(true);
    });

    it("starts the CLI whatever the window says when a stop is kept, so a replaced session is told after every tool call", async () => {
      keep({ position: "p-lead", window: fresh(), stop: true });

      expect(await startsNpx()).toBe(true);
      expect(await startsNpx()).toBe(true);
    });

    it("starts the CLI inside the window while a binding claim is kept, so the call that printed it binds the session", async () => {
      const folder = keep({ position: "p-lead", window: fresh() });
      writeFileSync(join(folder, "p-lead.binding-claim.json"), "{}\n");

      expect(await startsNpx()).toBe(true);
      rmSync(join(folder, "p-lead.binding-claim.json"));
      expect(await startsNpx()).toBe(false);
    });

    it("starts the CLI inside the window while a binding marker is kept, so a session told the position before is told to stop", async () => {
      const folder = keep({ position: "p-lead", window: fresh() });
      writeFileSync(join(folder, "p-lead.binding-moved.json"), "{}\n");

      expect(await startsNpx()).toBe(true);
      rmSync(join(folder, "p-lead.binding-moved.json"));
      expect(await startsNpx()).toBe(false);
    });

    it("with several sessions kept, starts nothing only for the one POLITBURO_POSITION names, inside its window", async () => {
      keep({ position: "p-lead", window: fresh() });
      keep({ position: "p-worker" });
      keep({ workspace: "other", position: "p-other", window: fresh() });

      expect(await startsNpx()).toBe(true);
      expect(await startsNpx({ POLITBURO_POSITION: "" })).toBe(true);
      expect(await startsNpx({ POLITBURO_POSITION: "p-lead" })).toBe(false);
      expect(await startsNpx({ POLITBURO_POSITION: "p-worker" })).toBe(true);
      expect(await startsNpx({ POLITBURO_POSITION: "p-absent" })).toBe(true);
      // A name with a dot is no position's: the kept window is not taken for a state.
      expect(await startsNpx({ POLITBURO_POSITION: "p-lead.heartbeat" })).toBe(true);
    });

    it("starts the CLI when the one position named is kept in two workspaces, since the shell cannot tell which", async () => {
      keep({ position: "p-lead", window: fresh() });
      keep({ workspace: "other", position: "p-lead", window: fresh() });

      expect(await startsNpx({ POLITBURO_POSITION: "p-lead" })).toBe(true);
    });

    it("reads the state folder from POLITBURO_HOME as the CLI does", async () => {
      keep({ position: "p-lead", window: fresh() });
      const elsewhere = join(root, "state");
      mkdirSync(join(elsewhere, "sessions", "acme"), { recursive: true });
      writeFileSync(join(elsewhere, "sessions", "acme", "p-lead.json"), "{}\n");

      expect(await startsNpx({ POLITBURO_HOME: elsewhere })).toBe(true);
      expect(await startsNpx({ POLITBURO_HOME: "" })).toBe(false);
    });
  });
});

describe("init for a CLI before --hook-input (#194)", () => {
  const refusal = {
    exit: EXIT.usage,
    stdout: "",
    stderr:
      "politburo: init writes hooks that pass the harness's input to the CLI with --hook-input, which a CLI before 0.3.0 refuses, so under them the kit would not run: give --cli-version 0.3.0 or later.\n",
  };

  it("refuses a version before 0.3.0, a pre-release of 0.3.0 among them, whether it prints or writes, new or replacing", async () => {
    for (const version of ["0.2.0", "0.2.99", "0.1.0", "0.3.0-rc.1"]) {
      for (const options of [[], ["--write"], ["--replace"], ["--write", "--replace"], ["--here"]]) {
        const ran = await cli(["init", ...options, "--cli-version", version]);

        expect({ version, options, ran }).toEqual({ version, options, ran: refusal });
      }
    }
    expect(existsSync(join(repository, ".claude"))).toBe(false);
    expect(readdirSync(repository)).toEqual([".git"]);
  });

  it("refuses one before 0.3.0 in place of hooks already there, and leaves the file as it is", async () => {
    mkdirSync(join(repository, ".claude"));
    writeFileSync(settingsFile(), WRITTEN_BY_0_2_0);

    for (const options of [["--replace"], ["--write", "--replace"], ["--write"]]) {
      const ran = await cli(["init", ...options, "--cli-version", "0.2.0"]);

      expect({ options, ran }).toEqual({ options, ran: refusal });
    }
    expect(readFileSync(settingsFile(), "utf8")).toBe(WRITTEN_BY_0_2_0);
  });

  it("writes 0.3.0's hooks, without the prompt hook, as for any version up to 0.7.0", async () => {
    const printed = await cli(["init", "--cli-version", "0.3.0"]);
    const written = await cli(["init", "--write", "--cli-version", "0.3.0"]);

    expect([printed.exit, printed.stdout]).toEqual([
      EXIT.ok,
      `${JSON.stringify({ hooks: olderKit("0.3.0") }, null, 2)}\n`,
    ]);
    expect(written.exit).toBe(EXIT.ok);
    expect(readFileSync(settingsFile(), "utf8")).toBe(printed.stdout);
  });
});

describe("init's allow rules where package.json pins the CLI (#288)", () => {
  const PINNED = "2.0.1";
  const SESSION_COMMANDS = [
    "join",
    "enrol",
    "send",
    "inbox",
    "read",
    "fetch-return",
    "sent",
    "ack",
    "listen",
    "heartbeat",
    "charter",
    "fetch-charter",
    "status",
    "positions",
    "hand-over",
  ];
  const RULES = SESSION_COMMANDS.map((command) => `Bash(./node_modules/.bin/politburo ${command} *)`);
  const allows = (verb: string): string =>
    ` Its allow rules ${verb} a session's commands, each run as ./node_modules/.bin/politburo <command>, without a harness's classifier judging them, so the text of a message a session sends is not looked at before it goes. A session's commands can act as a person where an owner token or a person token is in its environment or in a file it can read, so keep both kinds out of the environment of a session that runs under these rules, and out of any file it can read. They never allow the commands that change the team, the server's people or settings: apply, plan, topology, issue-code, bind-role, unbind-role, person, end-drain, end-session, standing-invites, revoke-invite, web, workspace and init.`;
  const remaining = (count: number): string =>
    ` ${count} allow rules for a session's commands, which an earlier init wrote, are still in its permissions.allow, since init takes no rule away: remove them by hand if a session is no longer to run its commands unjudged.`;
  const pin = (manifest: unknown, folder: string = repository): void =>
    writeFileSync(join(folder, "package.json"), JSON.stringify(manifest));
  const settings = (folder: string = repository): unknown =>
    JSON.parse(readFileSync(join(folder, ".claude", "settings.json"), "utf8"));
  const own = (value: unknown): void => {
    mkdirSync(join(repository, ".claude"), { recursive: true });
    writeFileSync(settingsFile(), JSON.stringify(value));
  };

  it("writes the hooks for the version pinned as a development dependency, and one allow rule for each session command", async () => {
    pin({ name: "app", devDependencies: { "@politburo/cli": PINNED } });

    const ran = await cli(["init", "--write"]);

    expect(ran).toEqual({
      exit: EXIT.ok,
      stdout: `politburo: wrote the session kit's hooks to ${settingsFile()}, to run @politburo/cli@${PINNED}. Review it, and commit it so every session that runs at the repository's top runs them.${allows("now allow")}\n`,
      stderr: "",
    });
    expect(settings()).toEqual({ hooks: kitHooks(PINNED), permissions: { allow: RULES } });
  });

  it("reads a pin among the dependencies too", async () => {
    pin({ dependencies: { "@politburo/cli": PINNED } });

    await cli(["init", "--write"]);

    expect(settings()).toEqual({ hooks: kitHooks(PINNED), permissions: { allow: RULES } });
  });

  it("allows no command a person runs, nor the hooks", () => {
    for (const person of [
      "apply",
      "plan",
      "topology",
      "issue-code",
      "bind-role",
      "unbind-role",
      "end-drain",
      "end-session",
      "standing-invites",
      "revoke-invite",
      "web",
      "person",
      "init",
      "hook",
    ]) {
      expect(SESSION_COMMANDS).not.toContain(person);
    }
  });

  it("previews the rules it would add, and writes nothing", async () => {
    pin({ devDependencies: { "@politburo/cli": PINNED } });

    const ran = await cli(["init"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(JSON.parse(ran.stdout)).toEqual({ hooks: kitHooks(PINNED), permissions: { allow: RULES } });
    expect(ran.stderr).toBe(
      `politburo: this is what init --write --cli-version ${PINNED} would write to ${settingsFile()}. Nothing was written.${allows("would allow")}\n`,
    );
    expect(existsSync(settingsFile())).toBe(false);
  });

  it("adds its rules after the person's own, keeps their other permissions, and adds none twice", async () => {
    pin({ devDependencies: { "@politburo/cli": PINNED } });
    const theirs = ["Bash(git status)", RULES[2]];
    own({ permissions: { allow: theirs, deny: ["Bash(rm *)"], defaultMode: "auto" }, model: "theirs" });

    await cli(["init", "--write"]);

    expect(settings()).toEqual({
      model: "theirs",
      hooks: kitHooks(PINNED),
      permissions: {
        allow: [...theirs, ...RULES.filter((rule) => rule !== RULES[2])],
        deny: ["Bash(rm *)"],
        defaultMode: "auto",
      },
    });
  });

  it("says the hooks and rules are in place, and writes nothing, when the file holds both", async () => {
    pin({ devDependencies: { "@politburo/cli": PINNED } });
    await cli(["init", "--write"]);
    const text = readFileSync(settingsFile(), "utf8");

    const again = await cli(["init", "--write"]);

    expect(again).toEqual({
      exit: EXIT.ok,
      stdout: `politburo: ${settingsFile()} already has the hooks init writes to run @politburo/cli@${PINNED}, and its allow rules. Nothing was written.${allows("already allow")}\n`,
      stderr: "",
    });
    expect(readFileSync(settingsFile(), "utf8")).toBe(text);
  });

  it("writes the rules missing beside hooks already in place", async () => {
    own({ hooks: kitHooks(PINNED), permissions: { allow: RULES.slice(1) } });
    pin({ devDependencies: { "@politburo/cli": PINNED } });

    const ran = await cli(["init", "--write"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(ran.stdout).toContain(allows("now allow"));
    expect(settings()).toEqual({ hooks: kitHooks(PINNED), permissions: { allow: [...RULES.slice(1), RULES[0]] } });
  });

  it("refuses a --cli-version other than the one pinned, and takes the one pinned", async () => {
    pin({ devDependencies: { "@politburo/cli": PINNED } });

    const other = await cli(["init", "--write", "--cli-version", VERSION]);
    expect(other).toEqual({
      exit: EXIT.usage,
      stdout: "",
      stderr: `politburo: package.json pins @politburo/cli at ${PINNED}, which the hooks and the allow rules run: give --cli-version ${PINNED}, or none.\n`,
    });
    expect(existsSync(settingsFile())).toBe(false);

    const same = await cli(["init", "--write", "--cli-version", PINNED]);
    expect(same.exit).toBe(EXIT.ok);
    expect(settings()).toEqual({ hooks: kitHooks(PINNED), permissions: { allow: RULES } });
  });

  it("writes no rules with --hooks-only, and says so", async () => {
    pin({ devDependencies: { "@politburo/cli": PINNED } });

    const ran = await cli(["init", "--write", "--hooks-only"]);

    expect(ran.stdout).toBe(
      `politburo: wrote the session kit's hooks to ${settingsFile()}, to run @politburo/cli@${PINNED}. Review it, and commit it so every session that runs at the repository's top runs them. With --hooks-only it writes no allow rules.\n`,
    );
    expect(settings()).toEqual({ hooks: kitHooks(PINNED) });
  });

  it("carries --hooks-only in the commands it names, so following them after a pin moves writes no rules", async () => {
    pin({ devDependencies: { "@politburo/cli": "0.9.0" } });
    await cli(["init", "--write", "--hooks-only"]);
    pin({ devDependencies: { "@politburo/cli": "0.9.1" } });

    const refused = await cli(["init", "--write", "--hooks-only"]);

    expect(refused.exit).toBe(EXIT.usage);
    const named = /Run (init --replace.*?) to see/u.exec(refused.stderr)?.[1];
    expect(named).toBe("init --replace --hooks-only --cli-version 0.9.1");
    const preview = await cli([...(named ?? "").split(" ")]);
    expect(preview.exit).toBe(EXIT.ok);
    expect(JSON.parse(preview.stdout)).toEqual({ hooks: promptKit("0.9.1") });
    expect(preview.stderr).toContain(
      "this is what init --write --replace --hooks-only --cli-version 0.9.1 would write",
    );
    const written = await cli([...(named ?? "").split(" "), "--write"]);
    expect(written.exit).toBe(EXIT.ok);
    expect(settings()).toEqual({ hooks: promptKit("0.9.1") });
  });

  it("says only that --hooks-only writes no rules where the pin is not exact, naming no init to run without it", async () => {
    const unpinned = await cli(["init", "--write", "--hooks-only"]);
    expect(unpinned.exit).toBe(EXIT.ok);
    expect(unpinned.stdout).toMatch(/ With --hooks-only it writes no allow rules\.\n$/u);
    expect(unpinned.stdout).not.toContain("run init again");
    expect(settings()).not.toHaveProperty("permissions");

    rmSync(join(repository, ".claude"), { recursive: true });
    pin({ devDependencies: { "@politburo/cli": `^${PINNED}` } });
    const ranged = await cli(["init", "--write", "--hooks-only", "--cli-version", PINNED]);
    expect(ranged.exit).toBe(EXIT.ok);
    expect(ranged.stdout).toMatch(/ With --hooks-only it writes no allow rules\.\n$/u);
    expect(ranged.stdout).not.toContain("run init again");
  });

  it("names --hooks-only in the command for a folder below the top, and in the refusal of a person's own hooks", async () => {
    pin({ devDependencies: { "@politburo/cli": PINNED } });
    const below = join(repository, "service");
    mkdirSync(below);

    const ran = await cli(["init", "--hooks-only"], { cwd: below });
    expect(ran.stderr).toContain(`also run init --write --here --hooks-only --cli-version ${PINNED} in this folder.`);

    own({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "theirs" }] }] } });
    const refused = await cli(["init", "--write", "--hooks-only"], { cwd: below });
    expect(refused.exit).toBe(EXIT.usage);
    expect(refused.stderr).toContain(`by running init --hooks-only --cli-version ${PINNED} in a new folder`);
    expect(refused.stderr).toContain(`remove them and run init --hooks-only --cli-version ${PINNED} again.`);
    expect(refused.stderr).toContain(
      `run init --write --here --hooks-only --cli-version ${PINNED} in this folder instead.`,
    );
  });

  it("says the rules an earlier init wrote are still there where it writes none, with --hooks-only, a pin below 0.9.0 or no exact pin", async () => {
    pin({ devDependencies: { "@politburo/cli": PINNED } });
    await cli(["init", "--write"]);
    rmSync(settingsFile());
    own({ permissions: { allow: RULES } });

    const only = await cli(["init", "--write", "--hooks-only"]);
    expect(only.stdout).toContain(` With --hooks-only it writes no allow rules.${remaining(RULES.length)}\n`);
    expect(settings()).toEqual({ permissions: { allow: RULES }, hooks: kitHooks(PINNED) });

    pin({ devDependencies: { "@politburo/cli": "0.8.0" } });
    const lowered = await cli(["init", "--write", "--replace"]);
    expect(lowered.exit).toBe(EXIT.ok);
    expect(lowered.stdout).toContain(`or later, install it and run init again.${remaining(RULES.length)}\n`);

    own({ permissions: { allow: [RULES[0]] } });
    rmSync(join(repository, "package.json"));
    const unpinned = await cli(["init", "--write"]);
    expect(unpinned.stdout).toContain(
      " One allow rule for a session's commands, which an earlier init wrote, is still in its permissions.allow, since init takes no rule away: remove it by hand if a session is no longer to run its commands unjudged.\n",
    );
  });

  it("names 0.9.0 to pin where the version it would name is earlier, whose kit the rules do not match", async () => {
    const unpinned = await cli(["init", "--write", "--cli-version", "0.6.0"]);
    expect(unpinned.stdout).toContain(
      `add "@politburo/cli": "0.9.0" or later to package.json's devDependencies, install it and run init again.\n`,
    );

    rmSync(join(repository, ".claude"), { recursive: true });
    pin({ devDependencies: { "@politburo/cli": "^0.6.0" } });
    const ranged = await cli(["init", "--write", "--cli-version", "0.6.0"]);
    expect(ranged.stdout).toContain(`pin it, as "@politburo/cli": "0.9.0" or later, install it and run init again.\n`);
  });

  it("says to raise a pin before 0.3.0, not to give another --cli-version, which the pin refuses", async () => {
    pin({ devDependencies: { "@politburo/cli": "0.2.0" } });

    const ran = await cli(["init", "--write"]);

    expect(ran).toEqual({
      exit: EXIT.usage,
      stdout: "",
      stderr:
        'politburo: init writes hooks that pass the harness\'s input to the CLI with --hook-input, which a CLI before 0.3.0 refuses, so under them the kit would not run: raise the pin in package.json to "@politburo/cli": "0.3.0" or later, install it and run init again.\n',
    });
  });

  it("writes no rules for a range, a tag, two versions or a value that is not text, and says to pin one", async () => {
    for (const manifest of [
      { devDependencies: { "@politburo/cli": `^${PINNED}` } },
      { devDependencies: { "@politburo/cli": "latest" } },
      { devDependencies: { "@politburo/cli": PINNED }, dependencies: { "@politburo/cli": VERSION } },
      { devDependencies: { "@politburo/cli": 2 } },
    ]) {
      pin(manifest);
      rmSync(join(repository, ".claude"), { recursive: true, force: true });

      const ran = await cli(["init", "--write"]);

      expect(ran.exit).toBe(EXIT.ok);
      expect(ran.stdout).toContain(
        `\npolitburo: package.json names @politburo/cli at no one exact version, so init writes no allow rules and a harness's classifier may judge a session's commands: to have them allowed, pin it, as "@politburo/cli": "${VERSION}", install it and run init again.\n`,
      );
      expect(settings()).toEqual({ hooks: kitHooks(VERSION) });
    }
  });

  it("reads a package.json that names no CLI, does not read or is no file as naming none", async () => {
    for (const write of [
      () => pin({ devDependencies: { other: "1.0.0" } }),
      () => writeFileSync(join(repository, "package.json"), "{ not json"),
      () => pin([]),
      () => mkdirSync(join(repository, "package.json")),
    ]) {
      rmSync(join(repository, "package.json"), { recursive: true, force: true });
      rmSync(join(repository, ".claude"), { recursive: true, force: true });
      write();

      const ran = await cli(["init", "--write"]);

      expect(ran.exit).toBe(EXIT.ok);
      expect(ran.stdout).toContain(noRules(VERSION));
      expect(settings()).toEqual({ hooks: kitHooks(VERSION) });
    }
  });

  it("refuses permissions that are not an object, or an allow list that is not rules, and writes nothing", async () => {
    pin({ devDependencies: { "@politburo/cli": PINNED } });
    for (const permissions of [[], "all", { allow: "Bash(*)" }, { allow: ["Bash(git status)", 3] }]) {
      own({ permissions });
      const text = readFileSync(settingsFile(), "utf8");

      const ran = await cli(["init", "--write"]);

      expect(ran.exit).toBe(EXIT.usage);
      expect(ran.stdout).toBe("");
      expect(ran.stderr).toMatch(
        /^politburo: .*settings\.json has (permissions that are not an object|a permissions\.allow that is not a list of rules): put (them|it) right first\.\n$/u,
      );
      expect(readFileSync(settingsFile(), "utf8")).toBe(text);
    }
  });

  it("leaves permissions it does not read alone where it writes no rules", async () => {
    own({ permissions: "all" });

    const ran = await cli(["init", "--write"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(settings()).toEqual({ permissions: "all", hooks: kitHooks(VERSION) });
  });

  it("reads the package.json of the folder it writes into with --here", async () => {
    const folder = join(root, "outside");
    mkdirSync(folder);
    pin({ devDependencies: { "@politburo/cli": PINNED } }, folder);
    pin({ devDependencies: { "@politburo/cli": VERSION } });

    await cli(["init", "--write", "--here"], { cwd: folder });

    expect(settings(folder)).toEqual({ hooks: kitHooks(PINNED), permissions: { allow: RULES } });
  });

  it("matches the commands the dispatch runs as a session's", async () => {
    const { sessionCommandNames } = await import("../run/run.ts");
    expect(sessionCommandNames()).toEqual(SESSION_COMMANDS);
  });

  describe("a pin before 0.9.0, whose kit prints a form the rules do not match", () => {
    const floor = (version: string): string =>
      `\npolitburo: package.json pins @politburo/cli at ${version}, whose kit prints a session's commands in a form the allow rules do not match, so init writes no allow rules: to have them, raise the pin to "@politburo/cli": "0.9.0" or later, install it and run init again.`;

    it("writes the hooks at 0.8.0 and no allow rules, and says to raise the pin", async () => {
      pin({ devDependencies: { "@politburo/cli": "0.8.0" } });

      const ran = await cli(["init", "--write"]);

      expect(ran).toEqual({
        exit: EXIT.ok,
        stdout: `politburo: wrote the session kit's hooks to ${settingsFile()}, to run @politburo/cli@0.8.0. Review it, and commit it so every session that runs at the repository's top runs them.${floor("0.8.0")}\n`,
        stderr: "",
      });
      expect(settings()).toEqual({ hooks: promptKit("0.8.0") });
    });

    it("counts a pre-release of 0.9.0 as before it", async () => {
      pin({ devDependencies: { "@politburo/cli": "0.9.0-rc.1" } });

      const ran = await cli(["init", "--write"]);

      expect(ran.stdout).toContain(floor("0.9.0-rc.1"));
      expect(settings()).toEqual({ hooks: promptKit("0.9.0-rc.1") });
    });

    it("writes the allow rules at 0.9.0", async () => {
      pin({ devDependencies: { "@politburo/cli": "0.9.0" } });

      const ran = await cli(["init", "--write"]);

      expect(ran).toEqual({
        exit: EXIT.ok,
        stdout: `politburo: wrote the session kit's hooks to ${settingsFile()}, to run @politburo/cli@0.9.0. Review it, and commit it so every session that runs at the repository's top runs them.${allows("now allow")}\n`,
        stderr: "",
      });
      expect(settings()).toEqual({ hooks: promptKit("0.9.0"), permissions: { allow: RULES } });
    });

    it("says only that --hooks-only writes no rules, at 0.8.0 too", async () => {
      pin({ devDependencies: { "@politburo/cli": "0.8.0" } });

      const ran = await cli(["init", "--write", "--hooks-only"]);

      expect(ran.stdout).toBe(
        `politburo: wrote the session kit's hooks to ${settingsFile()}, to run @politburo/cli@0.8.0. Review it, and commit it so every session that runs at the repository's top runs them. With --hooks-only it writes no allow rules.\n`,
      );
    });

    it("finds the hooks at 0.8.0 current on a second run, and says to raise the pin again", async () => {
      pin({ devDependencies: { "@politburo/cli": "0.8.0" } });
      await cli(["init", "--write"]);

      const ran = await cli(["init", "--write"]);

      expect(ran.stdout).toBe(
        `politburo: ${settingsFile()} already has the hooks init writes to run @politburo/cli@0.8.0. Nothing was written.${floor("0.8.0")}\n`,
      );
    });
  });

  describe("with --allow-bare (#354)", () => {
    const BARE = SESSION_COMMANDS.map((command) => `Bash(politburo ${command} *)`);
    const NEVER =
      " A session's commands can act as a person where an owner token or a person token is in its environment or in a file it can read, so keep both kinds out of the environment of a session that runs under these rules, and out of any file it can read. They never allow the commands that change the team, the server's people or settings: apply, plan, topology, issue-code, bind-role, unbind-role, person, end-drain, end-session, standing-invites, revoke-invite, web, workspace and init.";
    const TRUST =
      " These name no version: they trust whatever politburo comes first on the PATH of the shell a session runs in, another tool's or another version's as well as this one.";

    it("writes no bare rules unless asked, and the hooks still run npx at the pinned version", async () => {
      pin({ devDependencies: { "@politburo/cli": PINNED } });

      await cli(["init", "--write"]);

      expect(settings()).toEqual({ hooks: kitHooks(PINNED), permissions: { allow: RULES } });
      expect(JSON.stringify(settings())).not.toContain("Bash(politburo ");
    });

    it("adds a bare rule for each session command after the installed ones, and says they trust the PATH", async () => {
      pin({ devDependencies: { "@politburo/cli": PINNED } });

      const ran = await cli(["init", "--write", "--allow-bare"]);

      expect(ran.exit).toBe(EXIT.ok);
      expect(settings()).toEqual({ hooks: kitHooks(PINNED), permissions: { allow: [...RULES, ...BARE] } });
      expect(ran.stdout).toContain(
        ` Its allow rules now allow a session's commands, each run as ./node_modules/.bin/politburo <command>, without a harness's classifier judging them, so the text of a message a session sends is not looked at before it goes. Its allow rules for politburo now allow the same commands run as politburo <command>.${TRUST}${NEVER}\n`,
      );
      // The hooks stay on npx: a person who installed nothing runs them too.
      const hooks = JSON.stringify(kitHooks(PINNED));
      expect(hooks).toContain(`npx --prefer-offline -y @politburo/cli@${PINNED} hook`);
      expect(hooks).not.toMatch(/"politburo /u);
    });

    it("writes bare rules alone where package.json pins no copy, with every caution", async () => {
      const ran = await cli(["init", "--write", "--allow-bare", "--cli-version", PINNED]);

      expect(settings()).toEqual({ hooks: kitHooks(PINNED), permissions: { allow: BARE } });
      expect(ran.stdout).toContain(
        ` Its allow rules for politburo now allow a session's commands, each run as politburo <command>, without a harness's classifier judging them, so the text of a message a session sends is not looked at before it goes.${TRUST}${NEVER}\n`,
      );
    });

    it("says beside bare rules alone why it writes none of the installed form, and those an earlier init wrote", async () => {
      const ran = await cli(["init", "--write", "--allow-bare", "--cli-version", PINNED]);
      expect(ran.stdout).toContain(
        `${TRUST}${NEVER}\npolitburo: init writes no allow rules for ./node_modules/.bin/politburo, so a harness's classifier may judge a session's commands run as ./node_modules/.bin/politburo: to have them allowed, add "@politburo/cli": "${PINNED}" to package.json's devDependencies, install it and run init again.\n`,
      );

      rmSync(join(repository, ".claude"), { recursive: true, force: true });
      pin({ devDependencies: { "@politburo/cli": PINNED } });
      await cli(["init", "--write"]);
      pin({ devDependencies: { "@politburo/cli": `^${PINNED}` } });

      const ranged = await cli(["init", "--write", "--replace", "--allow-bare", "--cli-version", PINNED]);

      expect(settings()).toEqual({ hooks: kitHooks(PINNED), permissions: { allow: [...RULES, ...BARE] } });
      expect(ranged.stdout).toContain(
        `${TRUST}${NEVER}\npolitburo: package.json names @politburo/cli at no one exact version, so init writes no allow rules for ./node_modules/.bin/politburo and a harness's classifier may judge a session's commands run as ./node_modules/.bin/politburo: to have them allowed, pin it, as "@politburo/cli": "${PINNED}", install it and run init again. ${RULES.length} allow rules for a session's commands, which an earlier init wrote, are still in its permissions.allow, since init takes no rule away: remove them by hand if a session is no longer to run its commands unjudged.\n`,
      );
    });

    it("says the bare rules are already there on a second run, and would be in a preview", async () => {
      const preview = await cli(["init", "--allow-bare", "--cli-version", PINNED]);
      expect(preview.stderr).toContain(" Its allow rules for politburo would allow a session's commands,");

      await cli(["init", "--write", "--allow-bare", "--cli-version", PINNED]);
      const again = await cli(["init", "--write", "--allow-bare", "--cli-version", PINNED]);

      expect(again.stdout).toContain("and its allow rules. Nothing was written.");
      expect(again.stdout).toContain(" Its allow rules for politburo already allow a session's commands,");
    });

    it("says bare rules an earlier init wrote are still there when a later one is not asked for them", async () => {
      await cli(["init", "--write", "--allow-bare", "--cli-version", PINNED]);

      const later = await cli(["init", "--write", "--replace", "--cli-version", PINNED]);

      expect(settings()).toEqual({ hooks: kitHooks(PINNED), permissions: { allow: BARE } });
      expect(later.stdout).toContain(
        ` ${BARE.length} allow rules for a session's commands run as politburo, which an earlier init --allow-bare wrote, are still in its permissions.allow, since init takes no rule away: remove them by hand if a session is no longer to run them unjudged.`,
      );
    });

    it("refuses --allow-bare with --hooks-only, writing nothing", async () => {
      const refused = await cli(["init", "--write", "--allow-bare", "--hooks-only", "--cli-version", PINNED]);

      expect(refused.exit).toBe(EXIT.usage);
      expect(refused.stderr).toContain(
        "--allow-bare writes allow rules, which --hooks-only declines: give one or the other.",
      );
      expect(existsSync(settingsFile())).toBe(false);
    });

    it("carries --allow-bare in the commands it names", async () => {
      pin({ devDependencies: { "@politburo/cli": PINNED } });
      await cli(["init", "--write", "--allow-bare"]);
      pin({ devDependencies: { "@politburo/cli": "0.9.1" } });

      const refused = await cli(["init", "--write", "--allow-bare"]);

      expect(refused.stderr).toContain("init --replace --allow-bare --cli-version 0.9.1");
    });
  });
});
