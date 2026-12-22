import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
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
import { run } from "../run/run.ts";
import { hookCommands, kitHooks, SESSION_START_TIMEOUT, TOOL_USE_TIMEOUT } from "./init.ts";

// `init` in-process, in a repository of a temporary folder, and the command
// lines it writes run through a real shell with a fake `npx` on the PATH, so
// no test reaches npm or starts the published CLI.

const VERSION = "1.4.2";

let root: string;
let repository: string;
let home: string;
// A known umask, since the modes tested are the ones open and chmod give under it.
let umaskBefore: number;

beforeEach(() => {
  umaskBefore = process.umask(0o022);
  root = mkdtempSync(join(tmpdir(), "politburo-init-"));
  home = join(root, "user-home");
  repository = join(root, "repository");
  mkdirSync(home, { recursive: true });
  mkdirSync(join(repository, ".git"), { recursive: true });
});
afterEach(() => {
  process.umask(umaskBefore);
  rmSync(root, { recursive: true, force: true });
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
    stdoutIsTerminal: false,
    stderr: (text) => {
      stderr += text;
    },
    home,
    cwd: given.cwd ?? repository,
    sleep: () => Promise.resolve(),
    now: () => 0,
    interrupt: new AbortController().signal,
    cli: "node /checkout/packages/cli/src/main.ts",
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
const kitText = (version = VERSION): string => `${JSON.stringify({ hooks: kitHooks(version) }, null, 2)}\n`;

describe("init", () => {
  it("prints the settings it would write, and writes nothing, without --write", async () => {
    const ran = await cli(["init"]);

    expect(ran).toEqual({
      exit: EXIT.ok,
      stdout: kitText(),
      stderr: `politburo: this is what init --write would write to ${settingsFile()}. Nothing was written.\n`,
    });
    expect(existsSync(join(repository, ".claude"))).toBe(false);
  });

  it("writes the same settings with --write, from a folder inside the repository", async () => {
    const inside = join(repository, "packages", "app");
    mkdirSync(inside, { recursive: true });

    const ran = await cli(["init", "--write"], { cwd: inside });

    expect(ran).toEqual({
      exit: EXIT.ok,
      stdout: `politburo: wrote the session kit's hooks to ${settingsFile()}, to run @politburo/cli@${VERSION}. Review it, and commit it so every session in the repository runs them.\n`,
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
    });
    expect([SESSION_START_TIMEOUT, TOOL_USE_TIMEOUT]).toEqual([120, 30]);
    expect(hookCommands(VERSION).sessionStart).toContain(
      "npx --prefer-offline -y @politburo/cli@1.4.2 hook session-start",
    );
    expect(hookCommands(VERSION).toolUse).toContain("npx --prefer-offline -y @politburo/cli@1.4.2 hook tool-use");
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

    expect(ran.exit).toBe(EXIT.ok);
    const after = z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(settingsFile(), "utf8")));
    expect(after).toEqual({ ...before, hooks: { ...before.hooks, ...kitHooks(VERSION) } });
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
          stderr: `politburo: ${settingsFile()} already has hooks for ${named}, and init never merges into them. To join them by hand, see the hooks init would write by running it in a new folder after git init there; or remove them and run init again.\n`,
        });
        expect(readFileSync(settingsFile(), "utf8")).toBe(text);
      }
    }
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

  it("refuses a settings folder or file that is a link, writing nothing through it", async () => {
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(repository, ".claude"));

    const folderLink = await cli(["init", "--write"]);

    expect([folderLink.exit, folderLink.stdout]).toEqual([EXIT.usage, ""]);
    expect(folderLink.stderr).toContain("is not a plain folder (it is a link)");
    expect(existsSync(join(elsewhere, "settings.json"))).toBe(false);

    rmSync(join(repository, ".claude"));
    mkdirSync(join(repository, ".claude"));
    writeFileSync(join(elsewhere, "settings.json"), "{}");
    symlinkSync(join(elsewhere, "settings.json"), settingsFile());

    const fileLink = await cli(["init", "--write"]);

    expect([fileLink.exit, fileLink.stdout]).toEqual([EXIT.usage, ""]);
    expect(fileLink.stderr).toContain("is not a plain file (it is a link)");
    expect(readFileSync(join(elsewhere, "settings.json"), "utf8")).toBe("{}");
  });

  it("refuses a settings path that is a file where the folder goes, or a folder where the file goes", async () => {
    writeFileSync(join(repository, ".claude"), "");
    expect((await cli(["init", "--write"])).stderr).toContain("is not a plain folder (it is file)");

    rmSync(join(repository, ".claude"));
    mkdirSync(settingsFile(), { recursive: true });
    expect((await cli(["init", "--write"])).stderr).toContain("is not a plain file (it is folder)");
  });

  it("refuses outside a repository, and in a repository at the top of the home folder", async () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    const noRepository = await cli(["init", "--write"], { cwd: outside });

    mkdirSync(join(home, ".git"));
    mkdirSync(join(home, "project"));
    const atHome = await cli(["init", "--write"], { cwd: join(home, "project") });

    expect(noRepository).toEqual({
      exit: EXIT.usage,
      stdout: "",
      stderr: "politburo: No repository here: run init inside the repository whose sessions are to run the hooks.\n",
    });
    expect([atHome.exit, atHome.stdout]).toEqual([EXIT.usage, ""]);
    expect(atHome.stderr).toContain("is the home folder");
    expect(existsSync(join(home, ".claude"))).toBe(false);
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
    expect(sourceNamed.stdout).toBe(kitText("0.3.1"));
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
): Promise<{ readonly exit: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve) => {
    execFile("/bin/sh", ["-c", command], { env }, (error, stdout, stderr) => {
      resolve({ exit: error === null ? 0 : typeof error.code === "number" ? error.code : -1, stdout, stderr });
    });
  });
}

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
    }, 15_000);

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
