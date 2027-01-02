import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Options } from "../arguments/arguments.ts";
import { CHARTER_OPTIONS } from "../charter/charter.ts";
import { ENROL_OPTIONS } from "../enrol/enrol.ts";
import { EXIT } from "../exit-code/exit-code.ts";
import { FETCH_CHARTER_OPTIONS } from "../fetch-charter/fetch-charter.ts";
import { HAND_OVER_OPTIONS } from "../hand-over/hand-over.ts";
import { HEARTBEAT_OPTIONS } from "../heartbeat/heartbeat.ts";
import { HOOK_OPTIONS } from "../hook/hook.ts";
import { INIT_OPTIONS } from "../init/init.ts";
import type { Io } from "../io/io.ts";
import { JOIN_OPTIONS } from "../join/join.ts";
import { thisMachine } from "../machine/machine.ts";
import { ACK_OPTIONS } from "../mail/ack.ts";
import { FETCH_RETURN_OPTIONS } from "../mail/fetch-return.ts";
import { INBOX_OPTIONS } from "../mail/inbox.ts";
import { LISTEN_OPTIONS } from "../mail/listen.ts";
import { READ_OPTIONS } from "../mail/read.ts";
import { SEND_OPTIONS } from "../mail/send.ts";
import { SENT_OPTIONS } from "../mail/sent.ts";
import { SESSION_OPTIONS } from "../mail/session.ts";
import { APPLY_OPTIONS } from "../person/apply.ts";
import { END_DRAIN_OPTIONS, END_SESSION_OPTIONS } from "../person/end-drain.ts";
import { EXPORT_OPTIONS } from "../person/export.ts";
import { ISSUE_CODE_OPTIONS } from "../person/issue-code.ts";
import { PERSON_OPTIONS } from "../person/people.ts";
import { PLAN_OPTIONS } from "../person/plan.ts";
import { ROLE_OPTIONS } from "../person/role.ts";
import { REVOKE_INVITE_OPTIONS, STANDING_INVITES_OPTIONS } from "../person/standing-invite.ts";
import { WEB_OPTIONS } from "../person/web.ts";
import { WORKSPACE_OPTIONS } from "../person/workspace.ts";
import { POSITIONS_OPTIONS } from "../positions/positions.ts";
import { writeJoined } from "../state/kept-join.ts";
import { parseState, writeState } from "../state/state.ts";
import { STATUS_OPTIONS } from "../status/status.ts";
import { type Command, commandNames, personCommandNames, run, sessionCommandNames } from "./run.ts";

// The dispatch's own answers: help, for every command and for one, before
// any command reads its options. Nothing here calls a server: no server is
// configured, so a command that went past the help would end in a usage
// error.

type Ran = { readonly exit: number; readonly stdout: string; readonly stderr: string };

async function cli(argv: readonly string[], env: Record<string, string> = {}, version = "0.0.0-test"): Promise<Ran> {
  let stdout = "";
  let stderr = "";
  const io: Io = {
    argv,
    env,
    stdinIsTerminal: true,
    stdin: () => {
      throw new Error("Help reads no standard input");
    },
    stdout: (text) => {
      stdout += text;
    },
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
    machine: thisMachine(),
    startDetached: () => {
      throw new Error("Help starts nothing");
    },
    newCommandId: () => {
      throw new Error("Help makes no command id");
    },
  };
  const exit = await run(io, version);
  return { exit, stdout, stderr };
}

const COMMANDS = [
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
  "positions",
  "hand-over",
  "status",
  "hook",
  "init",
  "apply",
  "plan",
  "topology",
  "issue-code",
  "bind-role",
  "unbind-role",
  "person",
  "end-drain",
  "end-session",
  "standing-invites",
  "revoke-invite",
  "web",
  "workspace",
  "version",
  "help",
] as const;

const reference = readFileSync(new URL("../../../../docs/cli.md", import.meta.url), "utf8");

describe("help", () => {
  it.each(COMMANDS)(
    "prints the part about %s for --help and -h, wherever they come, and ends with 0",
    async (command) => {
      const asked = [
        ["help", command],
        [command, "--help"],
        [command, "-h"],
        [command, "--json", "-h"],
      ];

      for (const argv of asked) {
        const ran = await cli(argv);

        expect(ran).toEqual(await cli([command, "--help"]));
        expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
        expect(ran.stdout.startsWith(`Usage: politburo ${command}`)).toBe(true);
        expect(ran.stdout.trimEnd().split("\n").length).toBeLessThanOrEqual(30);
        const link = ran.stdout.trimEnd().split("\n").at(-1);
        const anchor = command === "bind-role" || command === "unbind-role" ? "roles" : command;
        expect(link).toBe(`https://github.com/politburo/politburo/blob/main/docs/cli.md#${anchor}`);
        expect(reference).toContain(`\n### ${anchor}\n`);
      }
    },
  );

  // Each command's table is the one it parses, read here from its own
  // module, so a help made from another table, or written by hand, fails.
  const PARSES: { readonly [command: string]: Options } = {
    join: JOIN_OPTIONS,
    enrol: ENROL_OPTIONS,
    send: SEND_OPTIONS,
    inbox: INBOX_OPTIONS,
    read: READ_OPTIONS,
    "fetch-return": FETCH_RETURN_OPTIONS,
    sent: SENT_OPTIONS,
    ack: ACK_OPTIONS,
    listen: LISTEN_OPTIONS,
    heartbeat: HEARTBEAT_OPTIONS,
    charter: CHARTER_OPTIONS,
    "fetch-charter": FETCH_CHARTER_OPTIONS,
    positions: POSITIONS_OPTIONS,
    "hand-over": HAND_OVER_OPTIONS,
    status: STATUS_OPTIONS,
    hook: HOOK_OPTIONS,
    init: INIT_OPTIONS,
    apply: APPLY_OPTIONS,
    plan: PLAN_OPTIONS,
    topology: EXPORT_OPTIONS,
    "issue-code": ISSUE_CODE_OPTIONS,
    "bind-role": ROLE_OPTIONS,
    "unbind-role": ROLE_OPTIONS,
    person: PERSON_OPTIONS,
    "end-drain": END_DRAIN_OPTIONS,
    "end-session": END_SESSION_OPTIONS,
    "standing-invites": STANDING_INVITES_OPTIONS,
    "revoke-invite": REVOKE_INVITE_OPTIONS,
    web: WEB_OPTIONS,
    workspace: WORKSPACE_OPTIONS,
    version: {},
    help: SESSION_OPTIONS,
  };

  it("covers every command the dispatch runs", () => {
    expect([...commandNames()].sort()).toEqual(COMMANDS.filter((c) => c !== "version" && c !== "help").sort());
  });

  // init writes an allow rule for each of these, so a command moved into the list is allowed without a classifier.
  it("names as a session's the commands a session runs, and none of a person's or the harness's", () => {
    expect(sessionCommandNames()).toEqual([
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
    ]);
  });

  // init names these as the commands its rules never allow, so one moved out of the list is no longer named.
  it("names as a person's the commands that change the team or write settings", () => {
    expect(personCommandNames()).toEqual([
      "apply",
      "plan",
      "topology",
      "issue-code",
      "bind-role",
      "unbind-role",
      "person",
      "end-drain",
      "end-session",
      "standing-invites",
      "revoke-invite",
      "web",
      "workspace",
      "init",
    ]);
  });

  it.each(["join", "enrol"])("tells in %s's help how to send no link", async (command) => {
    expect((await cli([command, "--help"])).stdout).toContain("POLITBURO_SESSION_LINK=none");
    expect((await cli(["send", "--help"])).stdout).not.toContain("POLITBURO_SESSION_LINK");
  });

  it.each(["read", "fetch-return"])("explains escaping and exact text in %s", async (command) => {
    const help = (await cli(["help", command])).stdout;
    expect(help).toContain("standard error");
    expect(help).toContain("--json gives the text exactly");
  });

  it("distinguishes returns from notices without assuming why mail came back", async () => {
    expect((await cli(["help", "listen"])).stdout).toContain("returned:");
    expect((await cli(["help", "fetch-return"])).stdout).toContain("came back");
  });

  // The parser accepts these spellings but they cannot perform an action.
  const omitted: Readonly<Record<string, readonly string[]>> = {
    listen: ["as-person"], // Parsed only to explain why people cannot listen.
    help: ["json"], // Session options select local context, but help always prints text.
  };

  it.each(COMMANDS)("names every usable option for %s exactly once", async (command) => {
    const parsed = Object.keys(PARSES[command] ?? {});
    const excluded = omitted[command] ?? [];
    const parses = parsed.filter((name) => !excluded.includes(name)).sort();
    const help = (await cli([command, "--help"])).stdout;
    for (const name of excluded) {
      expect(parsed).toContain(name);
      expect(help).not.toContain(`--${name}`);
    }
    const optionLines = help.split("\n").filter((line) => line.trimStart().startsWith("--"));
    const listed = [
      ...new Set(optionLines.flatMap((line) => [...line.matchAll(/--([a-z][a-z-]*)/g)].map((m) => m[1]))),
    ];

    expect(optionLines.map((line) => line.trim().slice(2).split(" ")[0]).sort()).toEqual(parses);
    expect(parses.filter((name) => !new RegExp(`--${name}(?![\\w-])`).test(help))).toEqual([]);
    expect(listed.filter((name) => name === undefined || !parses.includes(name))).toEqual([]);
    if (!parses.includes("as-person")) expect(help).not.toContain("--as-person");
  });

  it("keeps the operational advice named by standing instructions on the command pages", async () => {
    const inbox = (await cli(["help", "inbox"])).stdout;
    expect(inbox).toContain("every 15 minutes until inbox lists");
    expect(inbox).toContain("even an empty list");
    expect(inbox).toContain("fetch-return");
    const handOver = (await cli(["help", "hand-over"])).stdout;
    expect(handOver).toContain("read --ack");
    expect(handOver).toContain("ack <delivery>");
    expect(handOver).toContain("deadline");
    expect(handOver).toContain("Keep listening until hand-over");
    expect(handOver).toContain("ack as done");
  });

  it("keeps detailed guidance in the linked reference", () => {
    const section = (name: string) => reference.split(`\n### ${name}\n`)[1]?.split("\n### ")[0];
    expect(section("apply")).toContain("After the apply, the old session can hand over during the drain");
    expect(section("init")).toContain("in any other folder, a subfolder included, needs --here.");
    expect(section("init")).toContain("joined among a person's own is moved, one copy kept.");
    expect(section("init")).toContain("before 0.7.0 has no prompt hook");
    expect(section("init")).toContain("joined among a person's own is left for them to take away.");
    expect(section("inbox")).toContain("a listener armed again counts afresh");
    expect(section("inbox")).toContain("A refusal from inbox does not end the wait for mail");
    expect(section("inbox")).toContain('A notice or a "returned:" line from the listener does not end it');
    expect(section("inbox")).toContain('None of "server answering:", "draining:" and "charter changed:"');
    expect(section("hand-over")).toContain("mail an earlier session acked does not");
    expect(section("hand-over")).toContain(
      "goes back at the hand-over, or when that time passes, unless acked as done",
    );
    expect(section("end-drain")).toContain("ends with 1, but still returns any mail");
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
      const lines = ran.stdout.trimEnd().split("\n");
      expect(lines.length).toBeLessThanOrEqual(60);
      for (const line of lines) expect(line.length).toBeLessThanOrEqual(80);
      expect(ran.stdout).toContain("politburo help <command>");
      expect(ran.stdout).toContain("help environment");
      expect(ran.stdout).toContain("Retire permanently only when draining or leaving a group.");
      const entries = lines.filter((line) => /^ {2}[a-z-]+ {2,}/.test(line));
      expect(entries.map((line) => line.trim().split(" ")[0]).sort()).toEqual([...COMMANDS].sort());
      for (const entry of entries) expect(entry.trim().split(/\s+/).length).toBeLessThanOrEqual(10);
    }
  });

  it("gives the offline link rule where the report-in warning points", async () => {
    for (const args of [["--help"], ["help", "environment"]]) {
      const { stdout } = await cli(args);
      expect(stdout).toContain("POLITBURO_SESSION_LINK");
      expect(stdout).toContain("https://");
      expect(stdout).toContain("2048 visible ASCII characters");
      expect(stdout).toContain("no username, password or backslash");
    }
  });

  it("puts state and exit codes under environment", async () => {
    const result = await cli(["help", "environment"]);
    expect(result.exit).toBe(EXIT.ok);
    expect(result.stdout).toContain("POLITBURO_HOME");
    expect(result.stdout).toContain("3 this session must stop");
  });

  it("is a usage error for an unknown command with --help, repeating neither", async () => {
    const ran = await cli(["sekrit-token", "--help"]);

    expect(ran.exit).toBe(EXIT.usage);
    expect(`${ran.stdout}${ran.stderr}`).not.toContain("sekrit");
  });
});

describe("the mark of a command that calls the server", () => {
  // Type tests: the compiler refuses a plain stdout to a command marked as
  // calling the server, so a closed output after the server took its command
  // ends with the fault code, not Node's 1 (#285).
  it("gives such a command no plain stdout, and every other one its own", () => {
    const server: Command = {
      calls: "server",
      run: (io) => {
        // @ts-expect-error A command that calls the server prints through `print`.
        io.stdout("printed\n");
        return Promise.resolve(EXIT.ok);
      },
      options: {},
      caller: "session",
    };
    const nothing: Command = {
      calls: "nothing",
      run: (io) => {
        io.stdout("printed\n");
        return Promise.resolve(EXIT.ok);
      },
      options: {},
      caller: "session",
    };

    expect([server.calls, nothing.calls]).toEqual(["server", "nothing"]);
  });
});

it("teaches the change offline, even without a home or published version", async () => {
  expect((await cli(["help"])).stdout).toContain("help add-position");
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected call"));
  try {
    const help = await cli(["help", "add-position"], {}, "0.0.0");
    expect(help.exit).toBe(0);
    for (const line of [
      "owner or admin",
      "POLITBURO_OWNER_TOKEN",
      "npx -y @politburo/cli@<version>",
      "issue-code --group",
      "count: 3",
      "Leaving a key out removes",
      "topology export > recovered.yaml",
      "plan recovered.yaml before editing",
      "Apply ignores the comments",
      "plan <file>",
      "apply <file> --base-version <n> --plan-hash <hash>",
      "issue-code <key> --cli-version",
      "listen --once",
      "positions --as-person",
      "grants",
      "printed",
      "privately",
      "one hour",
    ])
      expect(help.stdout.replace(/\s+/g, " ")).toContain(line);
    expect(help.stdout).not.toContain("@0.0.0");
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});

it("shows only the kept session's location and pins this CLI without calling out", async () => {
  const home = mkdtempSync(join(tmpdir(), "add-position-"));
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected call"));
  try {
    const env = { POLITBURO_HOME: home, POLITBURO_OWNER_TOKEN: "private-owner" };
    const location = { format: 1, server: "https://example.invalid", workspace: "sample", topology: "build" } as const;
    await writeJoined(home, location);
    const save = async (position: string, topology: string) => {
      const parsed = parseState({
        ...location,
        topology,
        position,
        key: "app/lead",
        team: "app",
        role: "lead",
        generation: 1,
        cursor: 0,
        sessionToken: "private-session",
        mailboxToken: { text: "private-mail", validUntil: 1 },
      });
      if (!parsed.ok) throw new Error("Bad fixture");
      await writeState(home, parsed.value);
    };
    const topic = async (extra: Record<string, string> = {}) =>
      (await cli(["help", "add-position"], { ...env, ...extra }, "1.2.3")).stdout;
    expect(await topic()).not.toContain(location.server);
    await save("one", "build");
    const single = await topic();
    for (const text of [location.server, "sample", "build", "npx -y @politburo/cli@1.2.3", "--cli-version 1.2.3"])
      expect(single).toContain(text);
    expect(single).not.toContain("private-");
    const mismatched = await topic({ POLITBURO_URL: "https://other.invalid" });
    expect(mismatched).toContain("Check POLITBURO_URL, POLITBURO_WORKSPACE and POLITBURO_TOPOLOGY.");
    expect(mismatched).not.toContain("This home keeps a session");
    expect(mismatched).not.toContain(location.server);
    await save("two", "other-team");
    expect(await topic()).not.toContain(location.server);
    expect(await topic({ POLITBURO_POSITION: "two" })).toContain("other-team");
    for (const flags of [
      ["--position", "two"],
      ["--position=two", "--workspace", "sample", "--url", location.server, "--json"],
    ]) {
      const selected = await cli(["help", "add-position", ...flags], { ...env, POLITBURO_POSITION: "one" });
      expect(selected.exit).toBe(0);
      expect(selected.stdout).toContain("other-team");
      expect(selected.stdout).not.toContain("private-");
      expect(selected.stdout).toContain("--plan-hash");
    }
    const missing = await cli(["help", "--position", "unmatched", "add-position"], env);
    expect(missing.stdout).toContain("unbound");
    expect(missing.stdout).not.toContain(location.server);
    expect(missing.stdout).not.toContain("unmatched");
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
    rmSync(home, { recursive: true, force: true });
  }
});

it("suggests a known command for swapped letters without repeating the topic", async () => {
  const result = await cli(["help", "sned"]);
  expect(result.exit).toBe(EXIT.usage);
  expect(result.stderr).toContain("Did you mean send?");
  expect(result.stderr).not.toContain("sned");
  expect((await cli(["help", "constructor"])).stderr).not.toContain("constructor");
});

it("lists the available topics on an unknown topic without echoing it", async () => {
  const result = await cli(["help", "private-value", "--position", "unknown-id"]);
  expect(result.exit).toBe(EXIT.usage);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Available topics: add-position");
  expect(result.stderr).not.toMatch(/private-value|unknown-id/);
});

it("lists the topics without echoing input when a session option lacks its value", async () => {
  const result = await cli(["help", "add-position", "--workspace", "private-workspace", "--position"]);
  expect(result.exit).toBe(EXIT.usage);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Available topics: add-position");
  expect(result.stderr).not.toContain("private-workspace");
});
