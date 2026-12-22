import { describe, expect, it } from "vitest";
import { EXIT } from "../exit-code/exit-code.ts";
import type { Io } from "../io/io.ts";
import { run } from "./run.ts";

// The dispatch's own answers: help, for every command and for one, before
// any command reads its options. Nothing here calls a server: no server is
// configured, so a command that went past the help would end in a usage
// error.

type Ran = { readonly exit: number; readonly stdout: string; readonly stderr: string };

async function cli(argv: readonly string[]): Promise<Ran> {
  let stdout = "";
  let stderr = "";
  const io: Io = {
    argv,
    env: {},
    stdinIsTerminal: true,
    stdin: () => {
      throw new Error("Help reads no standard input");
    },
    stdout: (text) => {
      stdout += text;
    },
    stdoutIsTerminal: false,
    stderr: (text) => {
      stderr += text;
    },
    home: "/nonexistent-home",
    cwd: "/nonexistent-home",
    sleep: () => Promise.resolve(),
    print: (text) => {
      stdout += text;
      return Promise.resolve("written");
    },
    now: () => 10_000,
    interrupt: new AbortController().signal,
    cli: "politburo",
    startDetached: () => {
      throw new Error("Help starts nothing");
    },
    newCommandId: () => {
      throw new Error("Help makes no command id");
    },
  };
  const exit = await run(io, "0.0.0-test");
  return { exit, stdout, stderr };
}

const COMMANDS = [
  "join",
  "enrol",
  "send",
  "inbox",
  "read",
  "ack",
  "listen",
  "heartbeat",
  "charter",
  "positions",
  "status",
  "hook",
  "init",
  "apply",
  "issue-code",
  "bind-role",
  "unbind-role",
  "version",
  "help",
] as const;

describe("help", () => {
  it.each(COMMANDS)(
    "prints the part about %s for --help and -h, wherever they come, and ends with 0",
    async (command) => {
      const asked = [
        [command, "--help"],
        [command, "-h"],
        [command, "--json", "-h"],
      ];

      for (const argv of asked) {
        const ran = await cli(argv);

        expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
        expect(ran.stdout.startsWith(`Usage: politburo ${command} [options]\n\n`)).toBe(true);
        expect(ran.stdout).toMatch(new RegExp(`^  (?:[a-z-]+, )*${command}\\b`, "m"));
        expect(
          ran.stdout.endsWith("Run politburo help for every command, where state is kept and the exit codes.\n"),
        ).toBe(true);
      }
    },
  );

  it("gives a command the options it shares with others, and a person's part where it has one", async () => {
    const inbox = (await cli(["inbox", "--help"])).stdout;
    const apply = (await cli(["apply", "--help"])).stdout;
    const init = (await cli(["init", "--help"])).stdout;

    expect(inbox).toContain("Options for a command that calls the server:");
    expect(inbox).toContain("  --position <id>");
    expect(inbox).toContain("  send, inbox, read, ack --as-person");
    expect(apply).toContain("Options for a command that calls the server:");
    expect(apply).not.toContain("  --position <id>");
    expect(init).not.toContain("Options for a command that calls the server:");
    expect(init).not.toContain("A person's commands");
  });

  it("prints only the command's own part, never another's", async () => {
    const ran = await cli(["charter", "--help"]);

    expect(ran.stdout).not.toMatch(/^ {2}(?:send|listen|apply|join)\b/m);
  });

  it("repeats nothing else given with it", async () => {
    const pasted = "1d28b809-3c40-48bc-9aa1-3d87b04da393.c4974999";

    const ran = await cli(["read", pasted, "--help"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(`${ran.stdout}${ran.stderr}`).not.toContain(pasted.slice(0, 16));
  });

  it("reads --help after -- as an argument, not as asking for help", async () => {
    const ran = await cli(["status", "--", "--help"]);

    expect(ran.exit).toBe(EXIT.usage);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).not.toContain("--help");
  });

  it("prints the whole text for help, --help and -h, ending with 0", async () => {
    const all = await Promise.all([cli(["help"]), cli(["--help"]), cli(["-h"])]);

    for (const ran of all) {
      expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
      expect(ran.stdout.startsWith("Usage: politburo <command> [options]\n\nCommands:\n")).toBe(true);
      for (const command of COMMANDS) expect(ran.stdout).toMatch(new RegExp(`^  (?:[a-z-]+, )*${command}\\b`, "m"));
    }
  });

  it("is a usage error for an unknown command with --help, repeating neither", async () => {
    const ran = await cli(["sekrit-token", "--help"]);

    expect(ran.exit).toBe(EXIT.usage);
    expect(`${ran.stdout}${ran.stderr}`).not.toContain("sekrit");
  });
});
