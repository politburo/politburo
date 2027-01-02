import { mkdtempSync, rmSync } from "node:fs";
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
import { type Command, commandNames, describesPosition, personCommandNames, run, sessionCommandNames } from "./run.ts";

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
        expect(ran.stdout.startsWith(`Usage: politburo ${command} [options]\n\n`)).toBe(true);
        expect(ran.stdout).toMatch(new RegExp(`^  (?:[a-z-]+, )*${command}\\b`, "m"));
        expect(ran.stdout.endsWith("Run politburo help environment for settings, state and exit codes.\n")).toBe(true);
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
    help: {},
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

  it("gives send the shared --position text, and join, whose section gives the option a line of its own, none", async () => {
    const send = (await cli(["send", "--help"])).stdout;
    const join = (await cli(["join", "--help"])).stdout;

    expect(send).toContain("Options for a command a session runs:");
    expect(join).not.toContain("Options for a command a session runs:");
  });

  it("puts the hand-over after the apply that starts the drain", async () => {
    const help = (await cli(["apply", "--help"])).stdout.replace(/\s+/g, " ");

    expect(help).toContain(
      "After the apply, the old session can hand over during the drain before the new session joins.",
    );
  });

  // The invite's prompt says the command it gives, join, tells how to send no link (#335).
  it.each(["join", "enrol"])("tells in %s's help how to send no link", async (command) => {
    const help = (await cli([command, "--help"])).stdout;

    expect(help).toContain("POLITBURO_SESSION_LINK");
    expect(help).toContain("Set it to a value that does not check, such as none, to send\nnone");
  });

  // Mail to one session may come back once that session acked it (#360), so
  // no help says a return came back because no session of the position had it.
  it("says in fetch-return's and listen's help what is true of every return", async () => {
    const fetchReturn = (await cli(["fetch-return", "--help"])).stdout;
    const listen = (await cli(["listen", "--help"])).stdout;

    expect(fetchReturn).toContain(
      "Print a message this session sent that came back: kind,\n            recipient, reference, when it was sent and returned and why,\n            then the body,",
    );
    expect(listen).toContain(
      'A message this session sent that came back is a line that begins\n            "returned:"',
    );
    for (const help of [fetchReturn, listen]) expect(help).not.toContain("said it had");
  });

  it("says in read's and fetch-return's help, beside the body, that --json gives the text exactly (#425)", async () => {
    for (const command of ["read", "fetch-return"]) {
      const help = (await cli([command, "--help"])).stdout;
      expect(help.replaceAll(/\s+/g, " ")).toMatch(/standard error[^.]*; --json gives the text exactly\./);
    }
  });

  it("leaves the link's paragraph out of a command that does not report in", async () => {
    expect((await cli(["send", "--help"])).stdout).not.toContain("POLITBURO_SESSION_LINK");
  });

  it("reads a section as describing --position only by an option line of its own, never by prose", () => {
    expect(describesPosition("  join --again\n              --position <id>    With --again, the position.\n")).toBe(
      true,
    );
    expect(describesPosition("  send --to <position>\n      Sends, unlike --position, to another.\n")).toBe(false);
  });

  it.each(COMMANDS)(
    "names in %s's help every option it parses, and on its option lines only those",
    async (command) => {
      const parses = Object.keys(PARSES[command] ?? {}).sort();
      const help = (await cli([command, "--help"])).stdout;
      const optionLines = help.split("\n").filter((line) => line.trimStart().startsWith("--"));
      const listed = [
        ...new Set(optionLines.flatMap((line) => [...line.matchAll(/--([a-z][a-z-]*)/g)].map((m) => m[1]))),
      ];

      expect(parses.filter((name) => !new RegExp(`--${name}(?![\\w-])`).test(help))).toEqual([]);
      expect(listed.filter((name) => name === undefined || !parses.includes(name))).toEqual([]);
      if (!parses.includes("as-person")) expect(help).not.toContain("--as-person");
    },
  );

  it("gives a command the options it shares with others, and a person's part where it has one", async () => {
    const inbox = (await cli(["inbox", "--help"])).stdout;
    const apply = (await cli(["apply", "--help"])).stdout;
    const init = (await cli(["init", "--help"])).stdout;

    expect(inbox).toContain("Options for the server, the workspace and the output:");
    expect(inbox).toContain("  --position <id>");
    expect(inbox).toContain("  inbox --as-person");
    expect(apply).toContain("Options for the server, the workspace and the output:");
    expect(apply).not.toContain("  --position <id>");
    expect(init).not.toContain("Options for the server, the workspace and the output:");
    expect(init).not.toContain("A person's commands");
    // A session whose folder is below a repository's top runs none of the hooks written there.
    expect(init).toContain("in any other folder, a subfolder included, needs --here.");
    // What --replace does to the prompt hook, joined by hand or for a CLI that has none (#263).
    expect(init).toContain("joined among a person's own is moved, one copy kept.");
    expect(init).toContain("before 0.7.0 has no prompt hook: none is written for it; the");
    expect(init).toContain("one an init wrote is taken away with --replace, and one");
    expect(init).toContain("joined among a person's own is left for them to take away.");
  });

  it("says what only some sessions need where the standing instructions point to it (#324)", async () => {
    const flat = (text: string): string => text.replace(/\s+/gu, " ");
    const inbox = flat((await cli(["inbox", "--help"])).stdout);
    const handOver = flat((await cli(["hand-over", "--help"])).stdout);

    // The outage probe: when it ends, and what does not end it (the second review of PR #320).
    expect(inbox).toContain(
      'After the listener\'s "server failing:" line, run it about every 15 minutes until it lists, empty or not',
    );
    // The second review of PR #532: the listener's catch-up can print before a receive works.
    expect(inbox).toContain(
      'A notice or a "returned:" line from the listener does not end it, since as it starts the listener prints again what this session has not acked, which can come before a receive works',
    );
    // The second review of PR #325: the last two can come from a token's renewal or a charter left due.
    expect(inbox).toContain(
      'None of "server answering:", "draining:" and "charter changed:" shows that mail moves, since each can come before a receive works',
    );
    expect(inbox).toContain('a listener armed again counts afresh, so it may never print "server answering:"');
    expect(inbox).toContain("A refusal from inbox does not end the wait for mail");
    expect(inbox).toContain("read and ack each notice once, and read each return once with fetch-return");
    // The drain's hand-over, which the instructions name only by this help.
    expect(handOver).toContain('To hand over after a "draining:" line');
    // The drain's limit, which the line gives as a time: both things that happen when it runs out (#330).
    expect(handOver).toContain(
      "when the line gives a time, hand over before it, since the drain ends then by itself and the session's calls are refused after",
    );
    expect(handOver).toContain("goes back to its sender at the hand-over, or when that time passes");
    // read --ack acks nothing while the position drains, so its help names the plain ack a session acks with (#348).
    expect(handOver).toContain(
      "From then on read --ack acks no receipt, and says so: ack receipt, with ack <delivery>, only of what you will deal with.",
    );
    expect(handOver).toContain("mail an earlier session acked does not, even if this one never did");
    // Mail for one session goes back whatever its receipt, so the hand-over names the ack that keeps it (#360).
    expect(handOver).toContain(
      'Mail sent to this session alone, which read shows with a "to:" line, goes back at the hand-over, or when that time passes, unless acked as done, receipt acked or not: ack it as done once you have dealt with it or passed it on.',
    );
    expect(handOver).toContain(
      'Keep the listener armed until you run hand-over, and never again after; a later "draining:" line asks nothing more',
    );
  });

  it("tells an owner that end-drain on a retired position still returns mail a cut-off end left, ending with 1", async () => {
    // positions --as-person names end-drain on a retired row with mail waiting (#309).
    const help = (await cli(["end-drain", "--help"])).stdout;

    const words = help.replace(/\s+/g, " ");
    expect(words).toContain(
      "On a position already retired, named by its id, it is refused and ends with 1, but still returns any mail a cut-off end of its drain left; a key names a draining position alone.",
    );
    expect(words).toContain("--position <key|id> The draining position, or by its id one retired.");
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
      for (const command of COMMANDS) expect(ran.stdout).toMatch(new RegExp(`^  (?:[a-z-]+, )*${command}\\b`, "m"));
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
