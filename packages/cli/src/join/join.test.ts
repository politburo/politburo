import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  issuedRoleInviteAnswer,
  Secret,
  topologyName,
} from "@politburo/core";
import {
  type Interception,
  type LoopbackServer,
  loopbackServer,
  type SeenRequest,
} from "@politburo/core/test-support/http-server";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { workspaceId } from "../configuration/configuration.ts";
import { EXIT } from "../exit-code/exit-code.ts";
import { HOOK_OUTPUT_MAX } from "../hook/hook.ts";
import {
  charterAgain,
  claimedHomeLine,
  reportInMailLine,
  sessionCommand,
  sharedHomeLine,
  standingInstructions,
} from "../hook/standing-instructions.ts";
import { inviteText } from "../invite/invite.ts";
import type { Io } from "../io/io.ts";
import { thisMachine } from "../machine/machine.ts";
import { joinedHomeKept, KEPT_READER, type KeptReader } from "../mail/session.ts";
import { REFUSAL_SENTENCES } from "../refusal/refusal.ts";
import { run } from "../run/run.ts";
import { BINDING_CLAIM_LIFETIME_MS } from "../state/kept-binding.ts";
import { readJoined } from "../state/kept-join.ts";
import { LISTENER_REARM_MS, listenerId } from "../state/kept-listener.ts";

// `politburo join` run in-process against the core over real HTTP on the
// loopback, with the fake host behind it. Each test issues codes through the
// world, makes invites of them as issue-code does, and runs the command with
// an environment that names nothing of Politburo but the state folder, as a
// session that has only a pasted prompt has.

const ADA = { person: "ada-credential" } as const;
const TEAM = { topology: "build", teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } };
const CLI = "npx -y @politburo/cli@1.2.3";

// Every byte the command wrote, across every test in this file; the invites
// and codes given, the tokens kept, and every value of every table each test's
// workspace held, for the search at the end.
const written: string[] = [];
const invites = new Set<string>();
const tokens = new Set<string>();
const stored: string[] = [];
const kept: string[] = [];
const printedIds = new Set<string>();

let server: LoopbackServer;
let root: string;
let home: string;
let interceptions: ((seen: SeenRequest, count: number) => Interception | undefined)[];

beforeEach(async () => {
  interceptions = [];
  server = await loopbackServer({
    intercept: (seen, count) => interceptions.map((intercept) => intercept(seen, count)).find(Boolean),
  });
  root = mkdtempSync(join(tmpdir(), "politburo-join-"));
  home = join(root, "home");
});
afterEach(async () => {
  for (const value of await server.world("acme").everyValue()) {
    stored.push(value instanceof Uint8Array ? Buffer.from(value).toString("latin1") : String(value));
  }
  for (const file of filesIn(root)) {
    const text = readFileSync(file, "utf8");
    // A session's state holds its tokens, which is where they are kept; every other file is searched for them too.
    if (!/[/\\][A-Za-z0-9][A-Za-z0-9_-]*\.json$/.test(file) || file.endsWith("joined.json")) kept.push(text);
    else kept.push(text.replace(/"(sessionToken|text)":\s*"[^"]*"/g, ""));
  }
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

function filesIn(folder: string): readonly string[] {
  return readdirSync(folder, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

let commands = 0;
const commandId = (prefix: string): string => {
  commands += 1;
  return `${prefix}-${commands}`;
};

function resultOf(answer: { readonly status: number; readonly body: unknown }): unknown {
  const body = answer.body;
  if (answer.status !== 200 || typeof body !== "object" || body === null || !("result" in body)) {
    throw new Error(`Expected a result, got ${answer.status} ${JSON.stringify(body)}`);
  }
  return body.result;
}

/**
 * The workspace with the team applied, and a way to make an invite for a position, as issue-code makes it. An
 * invite names the workspace whose world issued it unless the test names another.
 */
/** The key each position the tests apply was given, so a line that names a position key first can be built (#374). */
const keyOfPosition = new Map<string, string>();
const namedPosition = (position: string): { readonly position: string; readonly key: string } => {
  const key = keyOfPosition.get(position);
  if (key === undefined) throw new Error(`No key known for position ${position}`);
  return { position, key };
};
/** A position as a line names it in prose, key first (#374). */
const nameOf = (position: string): string => `${namedPosition(position).key} (id ${position})`;

async function workspaceWithTopology(document: unknown = TEAM, name = "acme") {
  const world = server.world(name);
  world.host.identity.signIn(ADA.person, "ada");
  const applied = await world.post(
    "apply_topology",
    { commandId: commandId("apply"), topology: "build", baseVersion: 0, document },
    ADA,
  );
  const positions = appliedTopologyAnswer.parse(resultOf(applied)).positions;
  for (const position of positions) keyOfPosition.set(position.id, position.key);
  const positionOf = (key: string): string => {
    const found = positions.find((position) => position.key === key);
    if (found === undefined) throw new Error(`No position ${key}`);
    // The search at the end reads acme's tables alone.
    if (name === "acme") printedIds.add(found.id);
    return found.id;
  };
  const invite = async (
    key: string,
    named: { readonly topology?: string; readonly base?: string; readonly workspace?: string } = {},
  ) => {
    const answer = await world.post(
      "issue_enrolment_code",
      { commandId: commandId("issue"), topology: "build", position: positionOf(key) },
      ADA,
    );
    const code = issuedEnrolmentCodeAnswer.parse(resultOf(answer)).code;
    const workspace = workspaceId(named.workspace ?? name);
    const topology = topologyName(named.topology ?? "build");
    if (!workspace.ok || !topology.ok) throw new Error("A test's names are valid");
    const text = inviteText({
      server: { base: named.base ?? server.url, workspace: workspace.value },
      topology: topology.value,
      code: new Secret(code),
    }).reveal();
    invites.add(text);
    return text;
  };
  /** An invite to a role, as `issue-code --team --role --uses` makes it. */
  const roleInvite = async (team: string, role: string, uses: number) => {
    const answer = await world.post(
      "issue_role_invite",
      { commandId: commandId("invite"), topology: "build", team, role, uses },
      ADA,
    );
    const code = issuedRoleInviteAnswer.parse(resultOf(answer)).code;
    const workspace = workspaceId("acme");
    const topology = topologyName("build");
    if (!workspace.ok || !topology.ok) throw new Error("A test's names are valid");
    const text = inviteText({
      server: { base: server.url, workspace: workspace.value },
      topology: topology.value,
      code: new Secret(code),
    }).reveal();
    invites.add(text);
    return text;
  };
  return { world, positionOf, invite, roleInvite };
}

type Ran = { readonly exit: number; readonly stdout: string; readonly stderr: string; readonly stdinRead: boolean };

/** Runs the CLI in-process with no server or workspace in its environment unless the test names one. */
async function cli(
  argv: readonly string[],
  given: {
    readonly env?: Readonly<Record<string, string>>;
    readonly stdin?: string | Uint8Array;
    readonly now?: number;
    readonly started?: (readonly string[])[];
    /** Standard output takes nothing written with `print`, its reader gone or its disk full. */
    readonly outputClosed?: true;
    /** How the CLI names itself, when not by npx. */
    readonly cli?: string;
  } = {},
): Promise<Ran> {
  let stdout = "";
  let stderr = "";
  let stdinRead = false;
  const io: Io = {
    argv,
    env: { POLITBURO_HOME: home, ...given.env },
    stdinIsTerminal: false,
    stdin: () => {
      stdinRead = true;
      const input = given.stdin ?? "";
      return Promise.resolve(typeof input === "string" ? new TextEncoder().encode(input) : input);
    },
    stdout: (text) => {
      stdout += text;
      written.push(text);
    },
    stderr: (text) => {
      stderr += text;
      written.push(text);
    },
    print: (text) => {
      if (given.outputClosed === true) return Promise.resolve({ unwritten: "EPIPE" });
      io.stdout(text);
      return Promise.resolve("written");
    },
    home: join(root, "user-home"),
    cwd: join(root, "user-home"),
    sleep: () => Promise.resolve(),
    now: () => given.now ?? 10_000,
    interrupt: new AbortController().signal,
    cli: given.cli ?? CLI,
    machine: thisMachine(),
    startDetached: (started) => {
      if (given.started === undefined) throw new Error("Only a hook starts a process of its own");
      given.started.push(started);
      return "started";
    },
    newCommandId: () => commandId("cli"),
  };
  const exit = await run(io, "1.2.3");
  return { exit, stdout, stderr, stdinRead };
}

/** The state kept for a position, its tokens noted for the search. */
function stateOf(position: string): Record<string, unknown> {
  const value: unknown = JSON.parse(readFileSync(join(home, "sessions", "acme", `${position}.json`), "utf8"));
  if (typeof value !== "object" || value === null) throw new Error("State is not an object");
  const state = Object.fromEntries(Object.entries(value));
  const { sessionToken, mailboxToken } = state;
  if (typeof sessionToken === "string") tokens.add(sessionToken);
  if (typeof mailboxToken === "object" && mailboxToken !== null && "text" in mailboxToken) {
    if (typeof mailboxToken.text === "string") tokens.add(mailboxToken.text);
  }
  return state;
}

const charterOf = (position: string): string => {
  const value: unknown = JSON.parse(readFileSync(join(home, "sessions", "acme", `${position}.charter.json`), "utf8"));
  if (typeof value !== "object" || value === null || !("charters" in value) || !Array.isArray(value.charters)) {
    throw new Error("No charters");
  }
  const [first]: unknown[] = value.charters;
  if (typeof first !== "object" || first === null || !("text" in first) || typeof first.text !== "string") {
    throw new Error("No charter text");
  }
  return first.text.endsWith("\n") ? first.text : `${first.text}\n`;
};

/** What join prints before the charter, for the lead's session. */
const headOf = (position: string, opening: "joined" | "this session joined"): string =>
  [
    `Politburo: ${opening} workspace acme at ${new URL(server.url).origin}.`,
    `It is position payments/lead (id ${position}): role lead in team payments of topology build, generation 1.`,
    `Now arm the listener: run \`${CLI} listen --position ${position}\` under the Monitor tool, once you have read and acked each notice listed below.`,
    "",
    standingInstructions(CLI, position),
    opening === "joined"
      ? "No mail was waiting when this session joined."
      : reportInMailLine((text) => sessionCommand(CLI, text, position)),
    "",
  ].join("\n");

/** The last line join prints, naming the position. */
const againOf = (position: string): string =>
  `After a compaction or a restart, run \`${CLI} join --again --position ${position}\` to print all of this again, or \`${CLI} join --again --take-from-session-at-work --position ${position}\` while a monitor this session armed for the position still runs.\n`;

/**
 * What join refuses with, and the advice says, for a home that joined workspace acme at `joined` and keeps `kept`
 * for it, `count` things in all (#240).
 */
const keptLine = (kept: string, joined: string, count: number): string => {
  const sessions = count === 1 ? "the session kept here" : "the sessions kept here";
  return `This home joined workspace acme at ${joined}, and keeps ${kept} for that workspace. One home keeps where one session joined, so joining another server or workspace here would send the commands of ${sessions} to the new one: join or enrol for it from a home of its own, by setting POLITBURO_HOME to a new folder for the new session, or stop using ${sessions} and remove ${count === 1 ? "its state" : "their states"} first.`;
};

/** {@link keptLine} for one position whose state names `at`, in a home that joined at the loopback server. */
const keptHere = (position: string, at: string): string => keptLine(`position ${position} at ${at}`, server.url, 1);

/** Keeps a stop beside a position's state in acme, as a heartbeat that learned the position retired keeps it. */
function keepStopFor(position: string): void {
  const state = stateOf(position);
  writeFileSync(
    join(home, "sessions", "acme", `${position}.stop.json`),
    JSON.stringify({
      format: 1,
      server: state.server,
      workspace: "acme",
      position,
      generation: state.generation,
      code: "session_position_retired",
    }),
  );
}

describe("join", () => {
  it("reports in with the invite's code, keeps the session and where it joined, and prints what the session needs in order", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    const text = await invite("payments/lead");

    const ran = await cli(["join", text]);

    expect([ran.exit, ran.stderr, ran.stdinRead]).toEqual([EXIT.ok, "", false]);
    const [call, ...more] = server.seen;
    expect(more).toEqual([]);
    expect(call?.path).toBe("/w/acme/v1/report_in");
    expect(call?.headers.authorization).toBeUndefined();
    expect(JSON.parse(call?.body ?? "")).toEqual({
      commandId: expect.stringMatching(/^cli-/),
      code: text.split(".").slice(2).join("."),
    });
    expect(stateOf(lead)).toMatchObject({ server: server.url, workspace: "acme", topology: "build", generation: 1 });
    expect(JSON.parse(readFileSync(join(home, "joined.json"), "utf8"))).toEqual({
      format: 1,
      server: server.url,
      workspace: "acme",
      topology: "build",
    });
    expect(statSync(join(home, "joined.json")).mode & 0o777).toBe(0o600);
    expect(withoutClaim(ran.stdout)).toBe(
      `${headOf(lead, "joined")}Its role charter, as the control plane generated it:\n\n${charterOf(lead)}${againOf(lead)}`,
    );
    expect(ran.stdout).toContain("Role charter: lead in payments");
  });

  it("tells a session that joined with the installed command only politburo commands, from join to the standing instructions to status (#354)", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");

    const joined = await cli(["join", await invite("payments/lead")], { cli: "politburo" });
    const started = await cli(["hook", "session-start"], { cli: "politburo", started: [] });
    const status = await cli(["status", "--position", lead], { cli: "politburo" });

    for (const ran of [joined, started, status]) {
      expect(ran.exit).toBe(EXIT.ok);
      const said = `${ran.stdout}${ran.stderr}`;
      expect(said).not.toMatch(/npx|@politburo\/cli@|\bnode /u);
    }
    expect(joined.stdout).toContain(`politburo listen --position ${lead}`);
    expect(started.stdout).toContain(`politburo listen --position ${lead}`);
    expect(started.stdout).toContain(`politburo ack <delivery> --done --position ${lead}`);
    expect(status.stdout).toContain("politburo ");
  });

  it("ends with the fault code when its output is closed, keeps the session, takes away the claim its lost line carried, and says to join again with the same invite, which prints a new claim (#285)", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    const text = await invite("payments/lead");

    const ran = await cli(["join", text], { outputClosed: true });
    const claims = readdirSync(join(home, "sessions", "acme")).filter((name) => name.endsWith(".binding-claim.json"));
    const again = await cli(["join", "--again", "--position", lead], { outputClosed: true });
    const joinedAgain = await cli(["join", text]);

    expect([ran.exit, ran.stdout, ran.stderr]).toEqual([
      EXIT.fault,
      "",
      `politburo: the session reported in as position payments/lead (id ${lead}), and its state was kept: run ${CLI} join again with the same invite to print what it says, which gives this session back with a new binding claim. Its answer could not be written to standard output (EPIPE).\n`,
    ]);
    expect(stateOf(lead)).toMatchObject({ generation: 1 });
    expect(claims).toEqual([]);
    expect([again.exit, again.stdout, again.stderr]).toEqual([
      EXIT.fault,
      "",
      "politburo: the answer could not be written to standard output (EPIPE). Run the command again to print it.\n",
    ]);
    expect([joinedAgain.exit, joinedAgain.stderr]).toEqual([EXIT.ok, ""]);
    expect(joinedAgain.stdout).toMatch(/^Politburo: binding claim [0-9a-f]{32},/m);
    expect(stateOf(lead)).toMatchObject({ generation: 1 });
  });

  it("reads the invite from standard input with -, with the newline a paste or a pipe brings", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");

    const ran = await cli(["join", "-"], { stdin: `${await invite("payments/lead")}\n` });

    expect([ran.exit, ran.stderr, ran.stdinRead]).toEqual([EXIT.ok, "", true]);
    expect(stateOf(lead).generation).toBe(1);
  });

  it("says, when npm started it, that npm may have kept an invite given as an argument, and where, and still joins (#335)", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    const text = await invite("payments/lead");
    const tail =
      "a shell may have kept it in its history too. Remove the log that holds it, whether or not this session joins. Next time give the invite on standard input, as the prompt now does: join - <<'INVITE', then the invite on a line of its own, then INVITE.\n";
    const said = (where: string): string =>
      `politburo: the invite was given as an argument, and npm may have kept the command line, invite and all, in its debug log under ${where}; ${tail}`;
    const cases: readonly (readonly [Readonly<Record<string, string>>, string])[] = [
      [{ npm_command: "exec", npm_config_cache: "/cache/npm" }, said("/cache/npm/_logs")],
      [{ npm_command: "exec", npm_config_cache: "/cache/npm", npm_config_logs_dir: "/logs/npm" }, said("/logs/npm")],
      [{ npm_command: "exec", npm_config_cache: "" }, said("the npm cache's _logs folder (~/.npm/_logs by default)")],
      [{ npm_command: "exec", npm_config_cache: "/cache/\u001b[2Jnpm" }, said("/cache/\\x1b[2Jnpm/_logs")],
      // npm passes a logs folder set in upper case on in upper case, beside a lower-case cache.
      [
        { npm_command: "exec", npm_config_cache: "/cache/npm", NPM_CONFIG_LOGS_DIR: "/logs/upper" },
        said("/logs/upper"),
      ],
      // Where both are set, the lower-case name is the one npm set for this run, as
      // `npx --logs-dir` does over an exported upper-case one, whichever comes first.
      [
        { npm_command: "exec", NPM_CONFIG_LOGS_DIR: "/logs/exported", npm_config_logs_dir: "/logs/run" },
        said("/logs/run"),
      ],
    ];

    for (const [env, stderr] of cases) {
      const ran = await cli(["join", text], { env });
      expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, stderr]);
      expect(stateOf(lead).generation).toBe(1);
    }
  });

  it("says where npm may have kept an invite given as an argument before a usage error, which leaves it unredeemed (#335)", async () => {
    const { invite } = await workspaceWithTopology();
    const text = await invite("payments/lead");
    const env = { npm_command: "exec", npm_config_cache: "/cache/npm" };
    const callsBefore = server.seen.length;

    for (const args of [
      ["join", text, "extra"],
      ["join", text, "--position", "p1"],
      ["join", `--position=${text}`],
    ]) {
      const ran = await cli(args, { env });
      expect(ran.exit).toBe(EXIT.usage);
      expect(ran.stderr).toMatch(
        /^politburo: the invite was given as an argument, and npm may have kept the command line, invite and all, in its debug log under \/cache\/npm\/_logs;.*\n(?!$)/s,
      );
    }
    expect(server.seen.length).toBe(callsBefore);
  });

  it("says nothing of npm's log for an invite on standard input, or when npm did not start it (#335)", async () => {
    const { invite } = await workspaceWithTopology();
    const text = await invite("payments/lead");

    const fromInput = await cli(["join", "-"], {
      stdin: `${text}\n`,
      env: { npm_command: "exec", npm_config_cache: "/cache/npm" },
    });
    const notNpm = await cli(["join", text], { env: { npm_command: "", npm_config_cache: "/cache/npm" } });

    expect([fromInput.exit, fromInput.stderr]).toEqual([EXIT.ok, ""]);
    expect([notNpm.exit, notNpm.stderr]).toEqual([EXIT.ok, ""]);
  });

  it("is a usage error, calling nothing and printing no part of it, for an invite that does not read", async () => {
    const { invite } = await workspaceWithTopology();
    const text = await invite("payments/lead");
    const callsBefore = server.seen.length;
    const cases: readonly (readonly [readonly string[], string | Uint8Array, string])[] = [
      [["join", text.split(".").slice(0, 2).join(".")], "", "That is not an invite"],
      [["join", text.slice(0, 20)], "", "That is not an invite"],
      [["join", text.replace(/^pb1\./, "pb2.")], "", "of another version than this CLI reads (pb1)"],
      [["join", "-"], text.slice(4), "That is not an invite"],
      [["join", "-"], new Uint8Array([0xff, ...new TextEncoder().encode(text)]), "That is not an invite"],
      [["join"], "", "Give the invite"],
      [["join", text, text], "", "Give the invite"],
      [["join", text, "--again"], "", "Give the invite"],
      [["join", `--${text}`], "", "An unknown option"],
      [["join", "--again=yes"], "", "An unknown option"],
    ];
    for (const [argv, stdin, message] of cases) {
      const ran = await cli(argv, { stdin });
      expect([ran.exit, ran.stdout]).toEqual([EXIT.usage, ""]);
      expect(ran.stderr).toContain(message);
    }
    expect(server.seen.length).toBe(callsBefore);
    expect(() => statSync(home)).toThrow();
  });

  it("is a usage error, calling nothing, for an invite to a server the CLI does not call", async () => {
    const { invite } = await workspaceWithTopology();
    // An invite written for plain HTTP off the loopback, which no owner's CLI writes.
    const text = await invite("payments/lead", { base: "http://politburo.example.org" });

    const ran = await cli(["join", text]);

    expect([ran.exit, ran.stdout, server.seen.length]).toEqual([EXIT.usage, "", 0]);
    expect(ran.stderr).toContain("names a server or workspace this CLI does not call");
  });

  it("refuses a POLITBURO_URL, POLITBURO_WORKSPACE or POLITBURO_TOPOLOGY that names another than the invite, calling nothing", async () => {
    const { invite } = await workspaceWithTopology();
    const text = await invite("payments/lead");
    const cases: readonly (readonly [Readonly<Record<string, string>>, string])[] = [
      [{ POLITBURO_URL: "https://politburo.example.org" }, "POLITBURO_URL names another server than the invite does."],
      [{ POLITBURO_URL: "not a url" }, "POLITBURO_URL names another server than the invite does."],
      [{ POLITBURO_WORKSPACE: "other" }, "POLITBURO_WORKSPACE names another workspace than the invite does."],
      [{ POLITBURO_TOPOLOGY: "other" }, "POLITBURO_TOPOLOGY names another topology than the invite does."],
    ];
    for (const [env, message] of cases) {
      const ran = await cli(["join", text], { env });
      expect([ran.exit, ran.stdout]).toEqual([EXIT.usage, ""]);
      expect(ran.stderr).toContain(message);
    }
    expect(server.seen).toEqual([]);
  });

  it("carries the session's link to report-in in its header, from the environment the invite does not name (#309)", async () => {
    const { invite } = await workspaceWithTopology();
    const id = "016TxJKszmWu6w2SgZNVSk2h";

    const ran = await cli(["join", await invite("payments/lead")], {
      env: { CLAUDE_CODE_REMOTE_SESSION_ID: `cse_${id}` },
    });

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    const [call] = server.seen;
    expect(call?.path).toBe("/w/acme/v1/report_in");
    expect(call?.headers["politburo-session-link"]).toBe(`https://claude.ai/code/session_${id}`);
    expect(Object.keys(JSON.parse(call?.body ?? "")).sort()).toEqual(["code", "commandId"]);
  });

  it("says in one line that a POLITBURO_SESSION_LINK that does not check sends no link, and still joins (#309)", async () => {
    const { invite } = await workspaceWithTopology();

    const ran = await cli(["join", await invite("payments/lead")], {
      env: { POLITBURO_SESSION_LINK: "https:example.test/x", CLAUDE_CODE_REMOTE_SESSION_ID: "cse_abc" },
    });

    expect(ran.exit).toBe(EXIT.ok);
    expect(ran.stderr).toBe(
      `politburo: POLITBURO_SESSION_LINK is not an address the server takes (${CLI} --help gives the rule), so the report-in carried none. If none was meant, nothing need change.\n`,
    );
    // The command it names is the one the answer's own lines name, which a session that joined from an invite runs.
    expect(ran.stdout).toContain(`${CLI} `);
    expect(server.seen[0]?.headers["politburo-session-link"]).toBe(undefined);
  });

  it("joins with POLITBURO_URL, POLITBURO_WORKSPACE and POLITBURO_TOPOLOGY set to what the invite names, or set empty", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    const env = { POLITBURO_URL: `${server.url}/`, POLITBURO_WORKSPACE: "acme", POLITBURO_TOPOLOGY: "build" };

    const same = await cli(["join", await invite("payments/lead")], { env });
    const empty = await cli(["join", await invite("payments/worker")], {
      env: { POLITBURO_URL: "", POLITBURO_WORKSPACE: "", POLITBURO_TOPOLOGY: "" },
    });

    expect([same.exit, same.stderr, empty.exit, empty.stderr]).toEqual([EXIT.ok, "", EXIT.ok, ""]);
    expect(stateOf(positionOf("payments/lead")).generation).toBe(1);
    expect(stateOf(positionOf("payments/worker")).generation).toBe(1);
  });

  it("ends with the fault code, keeping nothing, when the server's answer is for another topology than the invite's", async () => {
    const { invite } = await workspaceWithTopology();
    // The code is the build topology's; the invite says another.
    const text = await invite("payments/lead", { topology: "other" });

    const ran = await cli(["join", text]);

    expect([ran.exit, ran.stdout]).toEqual([EXIT.fault, ""]);
    expect(ran.stderr).toContain("names another topology than the invite");
    // The report-in's command id alone, kept for a re-run: no session, and nowhere joined.
    expect(readdirSync(home)).toEqual(["report-in.json"]);
  });

  it("gives the same session back when run again with the same invite after every answer was lost", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    const text = await invite("payments/lead");
    interceptions.push(() => ({ kind: "lose" }));

    const lost = await cli(["join", text]);

    expect(lost.exit).toBe(EXIT.fault);
    expect(() => statSync(join(home, "joined.json"))).toThrow();
    interceptions.length = 0;

    const again = await cli(["join", text]);

    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    expect(stateOf(lead).generation).toBe(1);
    expect(again.stdout).toContain(`It is position payments/lead (id ${lead})`);
  });

  it("ends with the fault code when where it joined cannot be kept, and gives the same session back once it can", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    const text = await invite("payments/lead");
    // A folder where the file goes: the rename onto it fails.
    mkdirSync(join(home, "joined.json", "inside"), { recursive: true });

    const failed = await cli(["join", text]);

    expect([failed.exit, failed.stdout]).toEqual([EXIT.fault, ""]);
    expect(failed.stderr).toMatch(
      /^politburo: the session reported in, but where it joined could not be kept in .*\((EISDIR|ENOTEMPTY|EEXIST)\)\. Make the folder writable and run join again with the same invite: it gives the same session back\.\n$/,
    );
    // Its line was not printed, so nothing could bind with its claim: kept, the claim would start the CLI on every tool call.
    expect(readdirSync(join(home, "sessions", "acme")).filter((name) => name.endsWith(".binding-claim.json"))).toEqual(
      [],
    );
    rmSync(join(home, "joined.json"), { recursive: true });

    const again = await cli(["join", text]);

    expect(again.exit).toBe(EXIT.ok);
    expect(stateOf(lead).generation).toBe(1);
  });

  it("lets a session's commands find the session where it joined, with nothing in their environment", async () => {
    const { world, positionOf, invite } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    await cli(["join", await invite("payments/lead")]);
    const sent = await world.post(
      "send",
      {
        commandId: commandId("send"),
        topology: "build",
        to: { kind: "position", position: lead },
        kind: "direct",
        body: "Ship it.",
      },
      ADA,
    );
    expect(sent.status).toBe(200);

    const inbox = await cli(["inbox"]);
    const status = await cli(["status"]);

    expect([inbox.exit, inbox.stderr]).toEqual([EXIT.ok, ""]);
    expect(inbox.stdout.split(" ")).toHaveLength(3);
    expect(server.seen.at(-1)?.path).toBe("/w/acme/v1/receive");
    expect([status.exit, status.stderr]).toEqual([EXIT.ok, ""]);
    expect(status.stdout).toContain(lead);
  });

  it("status refuses a key in POLITBURO_POSITION, which takes an id alone, in text and JSON, and takes the key from --position (the owners' ruling on #374)", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    expect((await cli(["join", await invite("payments/lead")])).exit).toBe(EXIT.ok);
    const env = { POLITBURO_POSITION: "payments/lead" };

    const text = await cli(["status"], { env });
    const json = await cli(["status", "--json"], { env });
    const flagged = await cli(["status", "--position", "payments/lead"], { env });

    const refusal =
      "POLITBURO_POSITION takes a position's id alone, not its key: set it to the id, or name the key with --position.";
    expect([text.exit, text.stdout, text.stderr]).toEqual([EXIT.usage, "", `politburo: ${refusal}\n`]);
    expect(json.exit).toBe(EXIT.usage);
    expect(JSON.parse(json.stderr)).toMatchObject({ error: { code: "usage", message: refusal } });
    expect([flagged.exit, flagged.stderr]).toEqual([EXIT.ok, ""]);
    expect(flagged.stdout).toContain(positionOf("payments/lead"));
  });

  it("says what is still to happen, and status tells that no hook bound it, before and after the claim lapses, and once a hook bound it", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    const joinedAt = 100_000;

    const joined = await cli(["join", await invite("payments/lead")], { now: joinedAt });

    expect(joined.exit).toBe(EXIT.ok);
    const claim = /^Politburo: binding claim ([0-9a-f]{32}),/.exec(joined.stdout)?.[1] ?? "";
    expect(joined.stdout.split("\n")[0]).toBe(
      `Politburo: binding claim ${claim}, for the kit's tool-use hook: this position is bound to this session only once that hook has run after this command, and a harness runs the hooks of the folder the session runs in, not of the repository it works on. \`${CLI} status --position ${lead}\` says whether it is bound to a session.`,
    );
    const head = `Reported in as position ${lead} (payments/lead): role lead in team payments of topology build, generation 1, at ${server.url} in workspace acme.`;
    const causes = `Either the folder the session runs in has none of the kit's hooks, since a harness runs the hooks of that folder, not of the repository it works on: give it them with init --write, adding --here unless that folder is a repository's top. Without them nothing tells the session its charter or to arm its listener after a restart or a compaction: run \`${CLI} join --again --position ${lead}\` then, which prints them again. A binding claim, whether a join, an enrol or that command keeps it, binds only once a tool-use hook runs, so in such a folder none binds, and each lapses after 5 minutes. Or its hooks are the ones init 0.1.0 or 0.2.0 wrote, which read no tool call's output and so bind no session: put today's in their place with init --replace --write, adding --here unless that folder is a repository's top. Or the claim was not in the tool call's own output, as when that output was redirected or cut, and the hook reads only that output. Whichever it was, once it is put right, run the same join or enrol again as a tool call of this session, its output neither redirected nor cut: it gives the same session back and keeps a new claim.`;
    const waiting = `${head}\nIt is not bound to a session yet: a binding claim waits for the kit's tool-use hook, which binds the session whose tool call printed it as that call ends. If that call has ended, the hook did not bind it. ${causes}\n`;
    const lapsed = `${head}\nIt is not bound to a session: the binding claim enrol or join printed has lapsed with no hook binding it, kept more than 5 minutes ago or more than 1 minute ahead of this clock. ${causes}\n`;
    const status = (now: number, json?: "--json") => cli(json === undefined ? ["status"] : ["status", json], { now });
    // The claim waits up to its lifetime, and lapses one past it.
    const before = await status(joinedAt);
    const atBound = await status(joinedAt + 5 * 60_000);
    const past = await status(joinedAt + 5 * 60_000 + 1);
    // A claim kept further ahead of the clock than a hook can run lapsed too: the clock went back since.
    const ahead = await status(joinedAt - 60_000);
    const pastAhead = await status(joinedAt - 60_001);
    const json = await status(joinedAt, "--json");
    const pastJson = await status(joinedAt + 5 * 60_000 + 1, "--json");

    for (const [ran, expected] of [
      [before, waiting],
      [atBound, waiting],
      [past, lapsed],
      [ahead, waiting],
      [pastAhead, lapsed],
    ] as const) {
      expect(ran).toEqual({ exit: EXIT.ok, stdout: expected, stderr: "", stdinRead: false });
    }
    expect(JSON.parse(json.stdout)).toMatchObject({ kept: true, position: lead, binding: "claimed" });
    expect(JSON.parse(pastJson.stdout)).toMatchObject({ kept: true, position: lead, binding: "claim_lapsed" });

    const started: (readonly string[])[] = [];
    const hookAfter = (stdout: string) =>
      cli(["hook", "tool-use", "--hook-input"], {
        now: joinedAt + 1,
        started,
        stdin: JSON.stringify({
          session_id: "session-a",
          hook_event_name: "PostToolUse",
          tool_name: "Bash",
          tool_input: { command: "join" },
          tool_response: { stdout, stderr: "", interrupted: false },
        }),
      });
    // A hook that runs after a call whose output did not hold the claim, as with join's output redirected, binds
    // nothing and leaves the claim waiting: a claim waiting does not show that no hook ran.
    const blind = await hookAfter("");
    expect([blind.exit, blind.stderr]).toEqual([EXIT.ok, ""]);
    expect((await status(joinedAt + 1)).stdout).toBe(waiting);

    // The hook after the call that printed the claim binds it.
    const claimFile = join(home, "sessions", "acme", `${lead}.binding-claim.json`);
    const claimKept = readFileSync(claimFile, "utf8");
    const hook = await hookAfter(joined.stdout);
    expect([hook.exit, hook.stderr]).toEqual([EXIT.ok, ""]);
    const bound = await status(joinedAt + 5 * 60_000 + 1);
    const boundJson = await status(joinedAt + 5 * 60_000 + 1, "--json");
    expect(bound.stdout).toBe(
      `${head}\nIt is bound to the session whose enrol or join the kit's tool-use hook found in that session's own tool call. A session that enrolled or joined as it later and was not bound by that hook must not act as it, and should tell its person.\n`,
    );
    expect(JSON.parse(boundJson.stdout)).toMatchObject({ binding: "bound" });

    // A claim beside the binding, one the binding could not take away or a later join's, leaves the same line: a
    // binding records no time to tell them apart, and the line never says which session asks.
    writeFileSync(claimFile, claimKept);
    expect((await status(joinedAt + 1)).stdout).toBe(bound.stdout);
    // A claim kept for another generation beside the binding is none of this session's.
    writeFileSync(claimFile, JSON.stringify({ ...JSON.parse(claimKept), generation: 2 }));
    expect((await status(joinedAt + 1)).stdout).toBe(bound.stdout);
  });

  it("has status say a position is bound to no session when no claim is kept for its session", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    await cli(["join", await invite("payments/lead")]);
    const folder = join(home, "sessions", "acme");
    const claimFile = join(folder, `${lead}.binding-claim.json`);
    const claim = JSON.parse(readFileSync(claimFile, "utf8"));
    const unbound = `Reported in as position ${lead} (payments/lead): role lead in team payments of topology build, generation 1, at ${server.url} in workspace acme.\nIt is bound to no session, so every session that shares this home can act as it. A tool-use hook takes away a binding claim that lapsed, so this is also what a session sees whose enrol or join no hook bound: if this session's was not bound, run the same join or enrol again as a tool call of this session, its output neither redirected nor cut, and run status again to see what is to happen.\n`;

    // A claim kept for another generation of the position is none of this session's.
    writeFileSync(claimFile, JSON.stringify({ ...claim, generation: 2 }));
    const otherGeneration = await cli(["status"]);
    const otherJson = await cli(["status", "--json"]);
    rmSync(claimFile);
    const none = await cli(["status"]);

    expect([otherGeneration.exit, otherGeneration.stdout]).toEqual([EXIT.ok, unbound]);
    expect(JSON.parse(otherJson.stdout)).toMatchObject({ binding: "unbound" });
    expect([none.exit, none.stdout]).toEqual([EXIT.ok, unbound]);
  });

  it("does not promise a new claim after a repeated join loses its output with its own listener", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    const text = await invite("payments/lead");
    const env = { CODEX_THREAD_ID: "synthetic-join-return" };
    expect((await cli(["join", text], { env })).exit).toBe(EXIT.ok);
    const kept = stateOf(lead);
    writeFileSync(
      join(home, "sessions", "acme", `${lead}.listener.json`),
      JSON.stringify({
        format: 1,
        server: kept.server,
        workspace: "acme",
        position: lead,
        generation: kept.generation,
        id: listenerId(env),
        until: 70_000,
        machine: thisMachine().name,
        process: process.pid,
        state: "listening",
      }),
    );
    const lost = await cli(["join", text], { env, outputClosed: true });
    expect(lost.exit).toBe(EXIT.fault);
    expect.soft(lost.stderr).not.toContain("new binding claim");
    const again = await cli(["join", text], { env });
    expect(again.exit).toBe(EXIT.ok);
    expect(again.stdout.includes(`listener process ${process.pid}`)).toBe(true);
    expect(again.stdout.includes("binding claim")).toBe(false);
  });

  it("has status tell a position bound to no session, whose listener runs here, the paragraph first, and a claim still waiting its causes after it (#380 reopened)", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    await cli(["join", await invite("payments/lead")]);
    const folder = join(home, "sessions", "acme");
    const kept = stateOf(lead);
    writeFileSync(
      join(folder, `${lead}.listener.json`),
      `${JSON.stringify({ format: 1, server: kept.server, workspace: "acme", position: lead, generation: kept.generation, id: "run", until: 10_000 + 60_000, machine: thisMachine().name, process: process.pid, state: "listening" })}\n`,
    );

    // The claim join kept still waits: join --again without the option ends at the paragraph then too.
    const claimed = { text: await cli(["status"]), json: await cli(["status", "--json"]), binding: "claimed" };
    rmSync(join(folder, `${lead}.binding-claim.json`));
    const unbound = { text: await cli(["status"]), json: await cli(["status", "--json"]), binding: "unbound" };

    for (const { text, json, binding } of [claimed, unbound]) {
      expect(text.exit).toBe(EXIT.ok);
      const [, line, ...more] = text.stdout.trimEnd().split("\n");
      expect(line).toMatch(
        new RegExp(
          `^Politburo: Position payments/lead \\(id ${lead}\\) is bound to no session, but a session takes its mail`,
          "u",
        ),
      );
      // The paragraph tells the agent to arm nothing; a claim's causes after it are for a person.
      expect(line).not.toContain("listen");
      // Run again without the option, a join or enrol would be refused with the paragraph.
      expect(text.stdout).not.toContain("run the same join or enrol again as a tool call");
      expect(JSON.parse(json.stdout)).toMatchObject({ binding, atWork: true });
      // A claim waiting has causes a person must put right (second review), and a position with no claim keeps the
      // line that says the output must be neither redirected nor cut (third review). Each names the option only where
      // the paragraph lets the session take the position, since join --again without it ends at the paragraph.
      const when =
        "if this session is the one at work, as the paragraph above says how to tell, or your person says to take the position from the session at work, ";
      expect(more).toHaveLength(1);
      expect(more[0]).toContain(
        `${when}run the same join or enrol again, adding \`--take-from-session-at-work\`, as a tool call of this session, its output neither redirected nor cut`,
      );
      if (binding === "claimed") {
        expect(more[0]).toMatch(/^It is not bound to a session yet: a binding claim waits/u);
        expect(more[0]).toContain(
          `${when}run \`${CLI} join --again --take-from-session-at-work --position ${lead}\` then, which prints them again`,
        );
        expect(more[0]).not.toContain(`run \`${CLI} join --again --position ${lead}\``);
      } else {
        // The paragraph just said this session must not act as the position, so the line says nothing that
        // disagrees (third review).
        expect(more[0]).toMatch(/^It is bound to no session\. A tool-use hook takes away a binding claim/u);
        expect(text.stdout).not.toContain("can act as it");
      }
    }
  });

  it("has status give a position bound to this home's session its own line, though its listener runs here (#380 reopened, second review)", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    const joined = await cli(["join", await invite("payments/lead")]);
    const hook = await cli(["hook", "tool-use", "--hook-input"], {
      started: [],
      stdin: JSON.stringify({
        session_id: "session-a",
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_input: { command: "join" },
        tool_response: { stdout: joined.stdout, stderr: "", interrupted: false },
      }),
    });
    expect([hook.exit, hook.stderr]).toEqual([EXIT.ok, ""]);
    const kept = stateOf(lead);
    writeFileSync(
      join(home, "sessions", "acme", `${lead}.listener.json`),
      `${JSON.stringify({ format: 1, server: kept.server, workspace: "acme", position: lead, generation: kept.generation, id: "run", until: 10_000 + 60_000, machine: thisMachine().name, process: process.pid, state: "listening" })}\n`,
    );

    const text = await cli(["status"]);
    const json = await cli(["status", "--json"]);

    // The listener is the bound session's own, which the paragraph would tell to leave its position or take it again.
    expect(text.exit).toBe(EXIT.ok);
    expect(text.stdout).not.toContain("takes its mail");
    expect(text.stdout).toContain("It is bound to the session whose enrol or join the kit's tool-use hook found");
    expect(JSON.parse(json.stdout)).toMatchObject({ binding: "bound" });
    expect(JSON.parse(json.stdout)).not.toHaveProperty("atWork");
  });

  it("prints commands that name its position, so two positions joined into one home each act as their own session", async () => {
    const { world, positionOf, invite } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    const worker = positionOf("payments/worker");
    const joined = [
      { position: lead, other: worker, ran: await cli(["join", await invite("payments/lead")]) },
      { position: worker, other: lead, ran: await cli(["join", await invite("payments/worker")]) },
    ];
    for (const position of [lead, worker]) {
      const sent = await world.post(
        "send",
        {
          commandId: commandId("send"),
          topology: "build",
          to: { kind: "position", position },
          kind: "direct",
          body: `For ${position}.`,
        },
        ADA,
      );
      expect(sent.status).toBe(200);
    }

    for (const { position, other, ran } of joined) {
      expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
      const printed = [...ran.stdout.matchAll(/`([^`]*)`/g)]
        .map(([, command]) => command ?? "")
        .filter((command) => command.startsWith(`${CLI} `));
      const commands = [...new Set(printed)].map((command) => command.slice(CLI.length + 1));
      // Every command printed is run below; one added to what join prints must be added here too.
      expect(commands).toEqual([
        `status --position ${position}`,
        `listen --position ${position}`,
        `read <delivery> --ack --position ${position}`,
        `ack <delivery> --done --position ${position}`,
        `charter --position ${position}`,
        `fetch-charter --position ${position}`,
        `hand-over --help --position ${position}`,
        `hand-over --position ${position}`,
        `fetch-return <delivery> --position ${position}`,
        `inbox --position ${position}`,
        `positions --position ${position}`,
        `send --to <key> --position ${position}`,
        `send --to-people --kind inform --position ${position}`,
        `join --again --position ${position}`,
        `join --again --take-from-session-at-work --position ${position}`,
      ]);
      let delivery = "";
      const outputs = new Map<string, string>();
      for (const command of commands) {
        // A worker may only message the lead, which the instructions say to send as an inform.
        const kind = command.startsWith("send --to <key>") && position === worker ? ["--kind", "inform"] : [];
        // The listener the kit arms runs until its monitor stops it; here it ends at the mail waiting.
        const once = command.startsWith("listen ") ? ["--once"] : [];
        const argv = [
          ...command
            .replace("<delivery>", delivery)
            .replace("<key>", keyOfPosition.get(other) ?? "no key known")
            .split(" "),
          ...kind,
          ...once,
        ];
        const each = await cli(argv, { stdin: `From ${position}.` });
        // Nothing drains here, so the hand-over is refused, and nothing came back, so fetch-return is refused the
        // delivery handed to this session: each refusal shows it ran as its own position.
        const refused = command.startsWith("hand-over --position") || command.startsWith("fetch-return ");
        expect([command, each.exit]).toEqual([command, refused ? EXIT.refused : EXIT.ok]);
        // An inbox that lists nothing says so on standard error; every other command writes nothing there.
        if (command.startsWith("hand-over --position"))
          expect(each.stderr).toMatch(/^politburo: refused: position_not_draining\n/);
        else if (refused) expect(each.stderr).toMatch(/^politburo: refused: delivery_unknown\n/);
        else if (command.startsWith("inbox ") && each.stdout === "")
          expect(each.stderr).toMatch(/^politburo: no mail /);
        else expect([command, each.stderr]).toEqual([command, ""]);
        if (command.startsWith("listen ")) delivery = each.stdout.split(" ")[0] ?? "";
        outputs.set(command.split(" ")[0] ?? "", each.stdout);
      }
      expect(outputs.get("read")).toContain(`For ${position}.`);
      expect(outputs.get("join")).toContain(`(id ${position}): role`);
    }
  });

  it("status answers a key no session here staffs as no session kept, ending with 1 as for an id, and says no part of it (#374)", async () => {
    const { invite } = await workspaceWithTopology();
    expect((await cli(["join", await invite("payments/lead")])).exit).toBe(EXIT.ok);
    // Shaped as a base64 secret pasted in the wrong place: it holds a slash, so it reads as a key.
    const secret = "q8Xv2LmZ0pR7tNcW/fY3hJ9kD1sB6uE4aG5iO0yTzQw=";

    const byKey = await cli(["status", "--position", "payments/nobody"]);
    const byId = await cli(["status", "--position", "nobody-1"]);
    const keyJson = await cli(["status", "--position", "payments/nobody", "--json"]);
    const idJson = await cli(["status", "--position", "nobody-1", "--json"]);
    const pasted = await cli(["status", "--position", secret]);
    const pastedInbox = await cli(["inbox", "--position", secret]);

    expect([byKey.exit, byKey.stderr]).toEqual([EXIT.refused, ""]);
    // A session is kept here, so the key is told apart from an id: a typo is not sent to join again (#383).
    expect(byKey.stdout).toBe(
      `No session is kept here for a position with that key in workspace acme at ${server.url}: name the position by its id, or report in as it first.\n`,
    );
    expect(byId.stdout).toBe(
      `No session is kept here for workspace acme at ${server.url}: run ${CLI} join with an invite, or ${CLI} enrol with a code, first.\n`,
    );
    expect([keyJson.exit, keyJson.stdout]).toEqual([idJson.exit, idJson.stdout]);
    expect(JSON.parse(keyJson.stdout)).toEqual({ kept: false, server: server.url, workspace: "acme" });
    expect(pasted.exit).toBe(EXIT.refused);
    expect([pastedInbox.exit, pastedInbox.stdout]).toEqual([EXIT.usage, ""]);
    expect(pastedInbox.stderr).toBe(
      "politburo: No session kept here in workspace acme staffs a position with that key: name the position by its id, or report in as it first.\n",
    );
    for (const ran of [pasted, pastedInbox]) {
      for (let at = 0; at + 16 <= secret.length; at += 1) {
        expect(ran.stdout + ran.stderr).not.toContain(secret.slice(at, at + 16));
      }
    }
  });

  it("tells a home that keeps no session to join or enrol, whether a key or an id names the position, as inbox does (#383)", async () => {
    // Nothing has reported in here: no state folder at all, with the server and workspace named.
    const env = { POLITBURO_URL: server.url, POLITBURO_WORKSPACE: "acme" };
    const join = `run ${CLI} join with an invite, or ${CLI} enrol with a code, first.`;

    const byKey = await cli(["status", "--position", "payments/lead"], { env });
    const byId = await cli(["status", "--position", "lead-1"], { env });
    const inbox = await cli(["inbox", "--position", "payments/lead"], { env });

    expect([byKey.exit, byKey.stdout, byKey.stderr]).toEqual([
      EXIT.refused,
      `No session is kept here for workspace acme at ${server.url}: ${join}\n`,
      "",
    ]);
    expect([byId.exit, byId.stdout]).toEqual([byKey.exit, byKey.stdout]);
    expect([inbox.exit, inbox.stdout, inbox.stderr]).toEqual([
      EXIT.usage,
      "",
      `politburo: No session has reported in here in workspace acme: ${join}\n`,
    ]);
    for (const ran of [byKey, inbox]) expect(ran.stdout + ran.stderr).not.toContain("payments/lead");
  });

  it("gives a key no session staffs in a workspace other than the one joined the advice an id gets, without the key (#374)", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    expect((await cli(["join", await invite("payments/lead")])).exit).toBe(EXIT.ok);
    // A folder for the workspace named, with no state in it, so the key is looked for and not found.
    mkdirSync(join(home, "sessions", "other"), { recursive: true });
    const env = { POLITBURO_WORKSPACE: "other" };

    const inbox = await cli(["inbox", "--position", "payments/lead"], { env });
    const status = await cli(["status", "--position", "payments/lead"], { env });

    // A key is named as one, never repeated, and a position named is among what to unset, as for an id (#383).
    const advice = `No session is kept here for a position with that key of workspace other at ${server.url}, which POLITBURO_URL, POLITBURO_WORKSPACE, POLITBURO_POSITION or a flag names. ${keptHere(positionOf("payments/lead"), server.url)} Or unset them to act as the session kept for where this home joined.`;
    expect([inbox.exit, inbox.stdout, inbox.stderr]).toEqual([EXIT.usage, "", `politburo: ${advice}\n`]);
    expect([status.exit, status.stdout, status.stderr]).toEqual([EXIT.refused, `${advice}\n`, ""]);
  });

  it("says no part of a key given for a workspace that has no folder in the home, from any session command (#383)", async () => {
    const { invite } = await workspaceWithTopology();
    expect((await cli(["join", await invite("payments/lead")])).exit).toBe(EXIT.ok);
    // Shaped as a base64 secret pasted in the wrong place: it holds a slash, so it reads as a key. No folder is made
    // for the workspace named, so no state is looked for at all and the key is never compared with one.
    const secret = "q8Xv2LmZ0pR7tNcW/fY3hJ9kD1sB6uE4aG5iO0yTzQw=";
    const env = { POLITBURO_WORKSPACE: "other" };
    const calls = server.seen.length;
    const commands: readonly (readonly string[])[] = [
      ["status"],
      ["status", "--json"],
      ["inbox"],
      ["inbox", "--json"],
      ["read", "d-1"],
      ["ack", "d-1", "--done"],
      ["send", "--to", "p-1"],
      ["positions"],
      ["charter"],
      ["fetch-charter"],
      ["listen", "--once"],
      ["hand-over"],
      ["join", "--again"],
    ];

    for (const command of commands) {
      const ran = await cli([...command, "--position", secret], { env, stdin: "A body." });
      const label = command.join(" ");
      expect([label, ran.exit]).toEqual([label, label.startsWith("status") ? EXIT.refused : EXIT.usage]);
      if (label !== "status --json")
        expect([label, ran.stdout + ran.stderr]).toEqual([
          label,
          expect.stringContaining("a position with that key of workspace other"),
        ]);
      for (let at = 0; at + 16 <= secret.length; at += 1) {
        expect([label, ran.stdout + ran.stderr]).toEqual([
          label,
          expect.not.stringContaining(secret.slice(at, at + 16)),
        ]);
      }
    }
    expect(server.seen.length).toBe(calls);
  });

  it("reads the environment over where it joined, and says so when what it names has no session here", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/lead")]);
    const calls = server.seen.length;

    const otherWorkspace = await cli(["inbox"], { env: { POLITBURO_WORKSPACE: "other" } });
    const otherServer = await cli(["inbox"], { env: { POLITBURO_URL: "https://politburo.example.org" } });
    const callsRefused = server.seen.length;
    const named = await cli(["inbox"], { env: { POLITBURO_URL: server.url, POLITBURO_WORKSPACE: "acme" } });

    expect([otherWorkspace.exit, otherWorkspace.stdout]).toEqual([EXIT.usage, ""]);
    expect(otherWorkspace.stderr).toBe(
      `politburo: No session is kept here for workspace other at ${server.url}, which POLITBURO_URL, POLITBURO_WORKSPACE or a flag names. ${keptHere(positionOf("payments/lead"), server.url)} Or unset them to act as the session kept for where this home joined.\n`,
    );
    expect([otherServer.exit, otherServer.stdout]).toEqual([EXIT.usage, ""]);
    // The state kept for the workspace names its server; the CLI cannot tell this session joined, so it names both ways.
    expect(otherServer.stderr).toBe(
      `politburo: This position's session reported in at ${server.url}, not https://politburo.example.org: point POLITBURO_URL or --url at the server it reported in at, or join or enrol for the one they name from a state folder of its own.\n`,
    );
    expect(callsRefused).toBe(calls);
    expect(named.exit).toBe(EXIT.ok);
    expect(positionOf("payments/lead")).not.toBe("");
  });

  // The state keeps no record of how the session reported in, so a joined session is told both ways, as an enrolled one is.
  it("tells a joined session whose charter or state cannot be used to run its join again, or the enrol it would have run", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/lead")]);
    const lead = positionOf("payments/lead");
    // Named as the CLI is run, since a session that ran it through npx has no politburo on its PATH (#373).
    const again = `run ${CLI} join again with the invite this session joined with, or ${CLI} enrol again with the code it enrolled with, whichever way it reported in`;
    rmSync(join(home, "sessions", "acme", `${lead}.charter.json`));

    const charter = await cli(["charter"]);
    // A form that ends in `politburo` is named once, not twice: the advice already holds it.
    const installed = "./node_modules/.bin/politburo";
    const charterInstalled = await cli(["charter"], { cli: installed });
    const state = join(home, "sessions", "acme", `${lead}.json`);
    writeFileSync(state, "not json");
    const inbox = await cli(["inbox"]);

    expect([charter.exit, charter.stdout]).toEqual([EXIT.usage, ""]);
    // The charter's advice names each command as the CLI is run, the fetch first.
    expect(charter.stderr).toBe(
      `politburo: No charter is kept for this session, which reported in before the CLI kept one or lost the one kept: run \`${CLI} fetch-charter --position ${lead}\`, which asks the server for it and keeps it, or run \`${CLI} join - <<'INVITE'\` (the invite on the line after it, and \`INVITE\` on the next) again with the invite this session joined with, or \`POLITBURO_ENROLMENT_CODE=<the code> ${CLI} enrol\` again with the code it enrolled with, whichever way it reported in, which gives the same session back and keeps its charter.\n`,
    );
    expect(charterInstalled.stderr).toBe(
      `politburo: No charter is kept for this session, which reported in before the CLI kept one or lost the one kept: run \`${installed} fetch-charter --position ${lead}\`, which asks the server for it and keeps it, or run \`${installed} join - <<'INVITE'\` (the invite on the line after it, and \`INVITE\` on the next) again with the invite this session joined with, or \`${installed} enrol <<'CODE'\` (the code on the line after it, and \`CODE\` on the next) again with the code it enrolled with, whichever way it reported in, which gives the same session back and keeps its charter.\n`,
    );
    expect([inbox.exit, inbox.stdout]).toEqual([EXIT.usage, ""]);
    expect(inbox.stderr).toBe(`politburo: The session's state in ${state} cannot be read: ${again}.\n`);
  });

  it("names a file whose path holds the word politburo as it is, in every command that cannot read the state", async () => {
    // A path may hold the word bare, after a space; only the commands the line names are in the CLI's form (#373).
    home = join(root, "my politburo topology");
    const { positionOf, invite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/lead")]);
    const lead = positionOf("payments/lead");
    const state = join(home, "sessions", "acme", `${lead}.json`);
    writeFileSync(state, "not json");
    const again = `run ${CLI} join again with the invite this session joined with, or ${CLI} enrol again with the code it enrolled with, whichever way it reported in`;

    const commands = [["inbox"], ["status"], ["charter"], ["send", "--to", lead, "--kind", "inform"]];
    const ran: (readonly unknown[])[] = [];
    for (const argv of commands) {
      const each = await cli(argv, { stdin: "hello" });
      ran.push([argv, each.exit, each.stdout, each.stderr]);
    }

    // Compared together, so a failure shows every command's line at once.
    expect(ran).toEqual(
      commands.map((argv) => [
        argv,
        EXIT.usage,
        "",
        `politburo: The session's state in ${state} cannot be read: ${again}.\n`,
      ]),
    );
    const joined = join(home, "joined.json");
    writeFileSync(joined, "not json");
    const unjoined = await cli(["inbox"], { env: { POLITBURO_URL: "", POLITBURO_WORKSPACE: "" } });
    expect(unjoined.stderr).toBe(
      `politburo: Where this session joined, kept in ${joined}, cannot be read: run ${CLI} join again.\n`,
    );
  });

  it("refuses, before any call, to join another server or workspace from a home whose joined session is still kept", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/lead")]);
    const joinedBefore = readFileSync(join(home, "joined.json"), "utf8");
    // The same server behind a prefix is another server to the CLI, and the call still reaches the loopback.
    const elsewhere = await invite("payments/worker", { base: `${server.url}/elsewhere` });
    const callsBefore = server.seen.length;

    const refused = await cli(["join", elsewhere]);

    expect([refused.exit, refused.stdout]).toEqual([EXIT.usage, ""]);
    expect(refused.stderr).toBe(`politburo: ${keptHere(positionOf("payments/lead"), server.url)}\n`);
    // Another workspace at the same server is refused the same way.
    const otherWorkspace = await cli(["join", await invite("payments/worker", { workspace: "globex" })]);
    expect([otherWorkspace.exit, otherWorkspace.stderr]).toEqual([EXIT.usage, refused.stderr]);
    expect(server.seen.length).toBe(callsBefore);
    expect(readFileSync(join(home, "joined.json"), "utf8")).toBe(joinedBefore);

    // Once that session's state is gone, the home is free to join elsewhere: the call is made.
    rmSync(join(home, "sessions"), { recursive: true });
    const allowed = await cli(["join", elsewhere]);
    expect(allowed.stderr).not.toContain("is kept here");
    expect(server.seen.length).toBeGreaterThan(callsBefore);
  });

  it("says where this home joined when another server is named for its workspace and no state is kept, without telling it to unset them", async () => {
    const { invite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/lead")]);
    // The state is gone, as after a person removed it; where the home joined is still kept.
    rmSync(join(home, "sessions"), { recursive: true });

    const ran = await cli(["inbox"], { env: { POLITBURO_URL: "https://politburo.example.org" } });

    expect([ran.exit, ran.stdout]).toEqual([EXIT.usage, ""]);
    expect(ran.stderr).toBe(
      `politburo: No session is kept here for workspace acme at https://politburo.example.org, which POLITBURO_URL, POLITBURO_WORKSPACE or a flag names; this home joined workspace acme at ${server.url}, and no session of it is kept here now. Join with an invite or enrol with a code for the one they name, or unset them and join that workspace again with its invite.\n`,
    );
    // Unsetting them, which the line for a kept session says, would find no session.
    const unset = await cli(["inbox"]);
    expect(unset.exit).toBe(EXIT.usage);
    expect(unset.stderr).toContain("No session has reported in here");
  });

  // #240's first case: the advice said no session was kept, while join refused for the state kept at the other server.
  it("tells a home whose state for the workspace it joined is another server's what join says, without telling it to unset them", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/lead")]);
    // As after the joined state went and an enrol for the same workspace at another server: the join record is unchanged.
    const lead = positionOf("payments/lead");
    const state = join(home, "sessions", "acme", `${lead}.json`);
    const kept = readFileSync(state, "utf8");
    const moved = kept.replace(JSON.stringify(server.url), JSON.stringify("https://politburo.example.org"));
    expect(moved).not.toBe(kept);
    writeFileSync(state, moved);
    const calls = server.seen.length;

    const ran = await cli(["inbox"], { env: { POLITBURO_WORKSPACE: "other" } });
    const joined = await cli(["join", await invite("payments/worker", { workspace: "globex" })]);

    const line = keptHere(lead, "https://politburo.example.org");
    expect([ran.exit, ran.stdout]).toEqual([EXIT.usage, ""]);
    expect(ran.stderr).toBe(
      `politburo: No session is kept here for workspace other at ${server.url}, which POLITBURO_URL, POLITBURO_WORKSPACE or a flag names. ${line}\n`,
    );
    expect([joined.exit, joined.stdout, joined.stderr]).toEqual([EXIT.usage, "", `politburo: ${line}\n`]);
    expect(server.seen.length).toBe(calls);
  });

  // #240's second case: with two states kept at another server, the advice could not choose one and said to unset them.
  it("names each position kept for the workspace it joined, in the advice and in join's refusal alike", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/lead")]);
    await cli(["join", await invite("payments/worker")]);
    const [lead, worker] = [positionOf("payments/lead"), positionOf("payments/worker")];
    for (const position of [lead, worker]) {
      const state = join(home, "sessions", "acme", `${position}.json`);
      writeFileSync(
        state,
        readFileSync(state, "utf8").replace(
          JSON.stringify(server.url),
          JSON.stringify("https://politburo.example.org"),
        ),
      );
    }
    const calls = server.seen.length;

    const ran = await cli(["inbox"], { env: { POLITBURO_WORKSPACE: "other" } });
    const joined = await cli(["join", await invite("payments/worker", { workspace: "globex" })]);

    const [first, second] = [lead, worker].sort();
    const line = keptLine(
      `position ${first} at https://politburo.example.org, position ${second} at https://politburo.example.org`,
      server.url,
      2,
    );
    expect([ran.exit, ran.stderr]).toEqual([
      EXIT.usage,
      `politburo: No session is kept here for workspace other at ${server.url}, which POLITBURO_URL, POLITBURO_WORKSPACE or a flag names. ${line}\n`,
    ]);
    expect([joined.exit, joined.stderr]).toEqual([EXIT.usage, `politburo: ${line}\n`]);
    expect(server.seen.length).toBe(calls);
  });

  // Unsetting them in a home of two sessions of the workspace it joined finds both, so the advice says to name one.
  it("tells a home of several sessions where it joined to name one with --position once it unsets them", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/lead")]);
    await cli(["join", await invite("payments/worker")]);
    const [first, second] = [positionOf("payments/lead"), positionOf("payments/worker")].sort();

    const ran = await cli(["inbox"], { env: { POLITBURO_WORKSPACE: "other" } });
    const unset = await cli(["inbox"]);

    const line = keptLine(`position ${first} at ${server.url}, position ${second} at ${server.url}`, server.url, 2);
    expect([ran.exit, ran.stderr]).toEqual([
      EXIT.usage,
      `politburo: No session is kept here for workspace other at ${server.url}, which POLITBURO_URL, POLITBURO_WORKSPACE or a flag names. ${line} Or unset them and name the session's own position with --position to act as one of the sessions kept for where this home joined.\n`,
    ]);
    expect(unset.stderr).toContain("Name this session's own with --position on each command");
  });

  // The second review on PR #300: unset, a command counts every state in the folder, so a session kept where the home
  // joined beside a state from another server is found only by naming it.
  it("tells a home that keeps a session where it joined beside another server's state to name it with --position once it unsets them", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/lead")]);
    await cli(["join", await invite("payments/worker")]);
    const [lead, worker] = [positionOf("payments/lead"), positionOf("payments/worker")];
    const state = join(home, "sessions", "acme", `${worker}.json`);
    writeFileSync(
      state,
      readFileSync(state, "utf8").replace(JSON.stringify(server.url), JSON.stringify("https://politburo.example.org")),
    );

    const ran = await cli(["inbox"], { env: { POLITBURO_WORKSPACE: "other" } });
    const unset = await cli(["inbox"]);
    const named = await cli(["inbox", "--position", lead]);

    const kept = [`position ${lead} at ${server.url}`, `position ${worker} at https://politburo.example.org`]
      .sort()
      .join(", ");
    expect([ran.exit, ran.stderr]).toEqual([
      EXIT.usage,
      `politburo: No session is kept here for workspace other at ${server.url}, which POLITBURO_URL, POLITBURO_WORKSPACE or a flag names. ${keptLine(kept, server.url, 2)} Or unset them and name the session's own position with --position to act as the session kept for where this home joined.\n`,
    ]);
    expect(unset.stderr).toContain("Name this session's own with --position on each command");
    expect(named.exit).toBe(EXIT.ok);
  });

  // The second review on PR #300: with a position mistyped, the state the line lists for the server and workspace
  // named is another position's, so the opening names the position.
  it("names the position named in the opening, when a state is kept for the server and workspace named", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/lead")]);
    const lead = positionOf("payments/lead");
    const state = join(home, "sessions", "acme", `${lead}.json`);
    writeFileSync(
      state,
      readFileSync(state, "utf8").replace(JSON.stringify(server.url), JSON.stringify("https://politburo.example.org")),
    );
    const calls = server.seen.length;

    const ran = await cli(["inbox", "--position", "mistyped"], {
      env: { POLITBURO_URL: "https://politburo.example.org" },
    });

    expect([ran.exit, ran.stderr]).toEqual([
      EXIT.usage,
      `politburo: No session is kept here for the position given (mistyped, 8 characters long) of workspace acme at https://politburo.example.org, which POLITBURO_URL, POLITBURO_WORKSPACE, POLITBURO_POSITION or a flag names. ${keptHere(lead, "https://politburo.example.org")}\n`,
    ]);
    expect(server.seen.length).toBe(calls);
  });

  // The second review on PR #300: a stale position in the environment is among what to unset, and `status`, which
  // gives the same advice, names it too.
  it("names POLITBURO_POSITION among what to unset when the environment names a position, for a session command and status alike", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/lead")]);
    const lead = positionOf("payments/lead");
    const env = { POLITBURO_WORKSPACE: "other", POLITBURO_POSITION: "stale" };
    const calls = server.seen.length;

    const ran = await cli(["inbox"], { env });
    const status = await cli(["status"], { env });
    expect(server.seen.length).toBe(calls);
    const unset = await cli(["inbox"]);

    const advice = `No session is kept here for the position given (stale, 5 characters long) of workspace other at ${server.url}, which POLITBURO_URL, POLITBURO_WORKSPACE, POLITBURO_POSITION or a flag names. ${keptHere(lead, server.url)} Or unset them to act as the session kept for where this home joined.`;
    expect([ran.exit, ran.stderr]).toEqual([EXIT.usage, `politburo: ${advice}\n`]);
    expect(status.stdout + status.stderr).toContain(advice);
    expect(unset.exit).toBe(EXIT.ok);
  });

  // Issue #386: a token of 64 hex digits has an id's shape, so a value pasted into the wrong place reads as a
  // position's id. Matching no state kept here, it is named by its first eight characters and its length, never whole.
  it("names a position given that matches no state kept by its first eight characters and its length, so no token pasted there is printed back", async () => {
    const { world, positionOf, invite, roleInvite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/lead")]);
    const lead = positionOf("payments/lead");
    const state = stateOf(lead);
    const issued = await world.post(
      "issue_enrolment_code",
      { commandId: commandId("issue"), topology: "build", position: positionOf("payments/worker") },
      ADA,
    );
    const code = issuedEnrolmentCodeAnswer.parse(resultOf(issued)).code;
    tokens.add(code);
    const mailbox = state.mailboxToken;
    if (typeof mailbox !== "object" || mailbox === null || !("text" in mailbox) || typeof mailbox.text !== "string")
      throw new Error("No mailbox token kept");
    const whole: Readonly<Record<string, string>> = {
      "enrolment code": code,
      "session token": String(state.sessionToken),
      "mailbox token": mailbox.text,
      invite: await invite("payments/worker"),
      "role invite": await roleInvite("payments", "worker", 1),
      "owner token": "q8Xv2LmZ0pR7tNcW/fY3hJ9kD1sB6uE4aG5iO0yTzQw=",
    };
    // A credential's authentication code alone is 64 hex digits, which an id may be.
    const pasted = Object.entries(whole).flatMap(([kind, text]) => {
      const mac = text.slice(text.lastIndexOf(".") + 1);
      return mac === text ? [[kind, text] as const] : [[kind, text] as const, [`${kind}'s code`, mac] as const];
    });
    const other = { POLITBURO_WORKSPACE: "other" };
    const calls = server.seen.length;
    // Each command is given the value by --position, and again by POLITBURO_POSITION, where the id goes too.
    const runs = pasted.flatMap(([kind, value]) =>
      [
        { named: ["--position", value], env: other },
        { named: [], env: { ...other, POLITBURO_POSITION: value } },
      ].flatMap(({ named, env }) =>
        [
          ["inbox"],
          ["status"],
          ["positions"],
          ["charter"],
          ["fetch-charter"],
          ["heartbeat"],
          ["hand-over"],
          ["listen", "--once"],
          ["send", "--to", "payments/worker", "--kind", "inform", "--body", "Hello."],
          ["read", "delivery-1"],
          ["ack", "delivery-1"],
          ["ack", "delivery-1", "--done"],
          ["sent"],
          ["fetch-return", "delivery-1"],
        ].map((command) => ({ kind, value, argv: [...command, ...named], env })),
      ),
    );
    for (const { kind, value, argv, env } of runs) {
      const ran = await cli(argv, { env });
      for (let at = 0; at + 16 <= value.length; at += 1) {
        expect(ran.stdout + ran.stderr, `${kind} given to ${argv.join(" ")}`).not.toContain(value.slice(at, at + 16));
      }
    }
    expect(server.seen.length).toBe(calls);
    // Given as the id a command acts on, the value reaches the session kept here, which calls the server or refuses
    // the value before calling: either way nothing printed names it. The server keeps a refused ack with the delivery
    // it named, so the acks are answered at the boundary, and this file's search of the tables stays a search for
    // what the CLI let through.
    interceptions.push((seen) =>
      seen.path.endsWith("/v1/ack_receipt") || seen.path.endsWith("/v1/ack_processing")
        ? { kind: "answer", status: 409, body: JSON.stringify({ error: { code: "delivery_unknown" } }) }
        : undefined,
    );
    const acted = pasted.flatMap(([kind, value]) =>
      [
        ["send", "--to", value, "--kind", "inform", "--body", "Hello."],
        ["read", value],
        ["ack", value],
        ["ack", value, "--done"],
      ].map((argv) => ({ kind, value, argv })),
    );
    for (const { kind, value, argv } of acted) {
      const ran = await cli(argv);
      expect(ran.exit, `${kind} given to ${argv[0]}`).not.toBe(EXIT.ok);
      for (let at = 0; at + 16 <= value.length; at += 1) {
        expect(ran.stdout + ran.stderr, `${kind} given to ${argv.join(" ")}`).not.toContain(value.slice(at, at + 16));
      }
    }
    // Each command reached the id it was given: a request carried the authentication code alone, for each route.
    const mac = whole["session token"]?.split(".").at(-1) ?? "";
    const carried = server.seen.slice(calls).filter((seen) => seen.body.includes(mac));
    expect(new Set(carried.map((seen) => seen.path.split("/").at(-1)))).toEqual(
      new Set(["send", "fetch", "ack_receipt", "ack_processing"]),
    );

    expect(mac).toMatch(/^[0-9a-f]{64}$/);
    const ran = await cli(["inbox", "--position", mac], { env: other });
    expect([ran.exit, ran.stderr]).toEqual([
      EXIT.usage,
      `politburo: No session is kept here for the position given (${mac.slice(0, 8)}…, 64 characters long) of workspace other at ${server.url}, which POLITBURO_URL, POLITBURO_WORKSPACE, POLITBURO_POSITION or a flag names. ${keptHere(lead, server.url)} Or unset them to act as the session kept for where this home joined.\n`,
    ]);
  });

  it("names a position given whole when it is one this home keeps, which the line lists anyway", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/lead")]);
    const lead = positionOf("payments/lead");

    const ran = await cli(["inbox", "--position", lead], { env: { POLITBURO_WORKSPACE: "other" } });

    expect([ran.exit, ran.stderr]).toEqual([
      EXIT.usage,
      `politburo: No session is kept here for position ${lead} of workspace other at ${server.url}, which POLITBURO_URL, POLITBURO_WORKSPACE, POLITBURO_POSITION or a flag names. ${keptHere(lead, server.url)} Or unset them to act as the session kept for where this home joined.\n`,
    ]);
  });

  it("names a position given of nine characters by its first eight, cut, and its length", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/lead")]);
    const lead = positionOf("payments/lead");

    const ran = await cli(["inbox", "--position", "mistypedX"], { env: { POLITBURO_WORKSPACE: "other" } });

    expect([ran.exit, ran.stderr]).toEqual([
      EXIT.usage,
      `politburo: No session is kept here for the position given (mistyped…, 9 characters long) of workspace other at ${server.url}, which POLITBURO_URL, POLITBURO_WORKSPACE, POLITBURO_POSITION or a flag names. ${keptHere(lead, server.url)} Or unset them to act as the session kept for where this home joined.\n`,
    ]);
  });

  it("names a position given by its start and length once the home keeps no session of where it joined, even one it kept", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/lead")]);
    const lead = positionOf("payments/lead");
    rmSync(join(home, "sessions", "acme", `${lead}.json`));

    const ran = await cli(["inbox", "--position", lead], { env: { POLITBURO_WORKSPACE: "other" } });

    // The ids the loopback server gives are short, so this one is named whole within its brackets.
    expect([ran.exit, ran.stderr]).toEqual([
      EXIT.usage,
      `politburo: No session is kept here for the position given (${lead}, ${lead.length} characters long) of workspace other at ${server.url}, which POLITBURO_URL, POLITBURO_WORKSPACE, POLITBURO_POSITION or a flag names; this home joined workspace acme at ${server.url}, and no session of it is kept here now. Join with an invite or enrol with a code for the one they name, or unset them and join that workspace again with its invite.\n`,
    ]);
  });

  it("names a position given whole when this home keeps it, though its state cannot be read", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/lead")]);
    const lead = positionOf("payments/lead");
    writeFileSync(join(home, "sessions", "acme", `${lead}.json`), "not json");

    const ran = await cli(["inbox", "--position", lead], { env: { POLITBURO_WORKSPACE: "other" } });

    expect(ran.exit).toBe(EXIT.usage);
    expect(ran.stderr).toContain(`No session is kept here for position ${lead} of workspace other at ${server.url}`);
    expect(ran.stderr).toContain(`position ${lead}, whose state cannot be read`);
  });

  // Issue #386: the state's file is named after the position given, so a folder that cannot be read names neither
  // the file nor the value whole, in every session command and in the session-start hook.
  it("names a position given by its start and length when the workspace's folder cannot be read, never in a path", async () => {
    const { invite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/lead")]);
    const folder = join(home, "sessions", "acme");
    rmSync(folder, { recursive: true });
    writeFileSync(folder, "a file where the workspace's folder should be");
    const pasted = "4f0c2a9e7b1d36c5e8a04f92b7d1c6e3a5f08b2d9c4e71a6f3b0d8c25e9a7f14";
    const again = `run ${CLI} join again with the invite this session joined with, or ${CLI} enrol again with the code it enrolled with, whichever way it reported in`;
    const line = `politburo: The session's state of the position given (${pasted.slice(0, 8)}…, 64 characters long) in ${folder} cannot be read: ${again}.\n`;

    const runs = [
      { argv: ["inbox", "--position", pasted], env: {} },
      { argv: ["inbox"], env: { POLITBURO_POSITION: pasted } },
      { argv: ["status", "--position", pasted], env: {} },
      { argv: ["status", "--json", "--position", pasted], env: {} },
      { argv: ["charter", "--position", pasted], env: {} },
      { argv: ["hook", "session-start"], env: { POLITBURO_POSITION: pasted } },
    ];
    for (const { argv, env } of runs) {
      const ran = await cli(argv, { env, started: [] });
      for (let at = 0; at + 16 <= pasted.length; at += 1) {
        expect(ran.stdout + ran.stderr, argv.join(" ")).not.toContain(pasted.slice(at, at + 16));
      }
    }
    const inbox = await cli(["inbox", "--position", pasted]);
    expect([inbox.exit, inbox.stderr]).toEqual([EXIT.usage, line]);
    const started = await cli(["hook", "session-start"], { env: { POLITBURO_POSITION: pasted }, started: [] });
    expect(started.stdout).toContain(
      `politburo: The session's state of the position given (${pasted.slice(0, 8)}…, 64 characters long) in ${folder} cannot be read: report in again.\n`,
    );
  });

  // CodeRabbit on PR #300: names that are listed and never read, such as links to nothing, keep nothing, so a home
  // that keeps only those is not occupied, as main's join judged it.
  it("joins another workspace from a home that keeps only a link to nothing for the workspace it joined", async () => {
    const { invite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/lead")]);
    const folder = join(home, "sessions", "acme");
    for (const name of readdirSync(folder)) rmSync(join(folder, name), { recursive: true });
    symlinkSync(join(home, "nothing.json"), join(folder, "gone.json"));

    const joined = await cli(["join", await invite("payments/worker", { workspace: "globex" })]);

    // The invite is not one the loopback server's other workspace issued, so the join reaching report-in shows the
    // home was not refused as occupied.
    expect([joined.exit, joined.stderr]).toEqual([
      EXIT.refused,
      "politburo: refused: enrolment_code_invalid\nThe code or invite is not one this workspace issued: check the server, the workspace and the invite, which must be copied whole.\n",
    ]);
  });

  // No `Io` step falls between the listing and the reads, so these change the folder through the reader's seam: each
  // at the first read, once the first listing is made, and the tests of a folder that becomes a file and of a state
  // written back again at the second listing.
  /** The kept reader, with `atFirstRead` run at the first read, and `atSecondListing` at the listing after it. */
  function staged(atFirstRead: () => void, atSecondListing: () => void = () => undefined): KeptReader {
    let reads = 0;
    let listings = 0;
    return {
      list: async (at, workspace) => {
        listings += 1;
        if (listings === 2) atSecondListing();
        return KEPT_READER.list(at, workspace);
      },
      read: async (at, state) => {
        reads += 1;
        if (reads === 1) atFirstRead();
        return KEPT_READER.read(at, state);
      },
    };
  }

  it("takes the home as empty when its workspace's folder is removed between the listing and the reads", async () => {
    const { invite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/lead")]);
    const joined = await readJoined(home);
    if (!joined.ok) throw new Error("the join kept no record");
    const folder = join(home, "sessions", "acme");

    const kept = await joinedHomeKept({
      home,
      joined: joined.value,
      reader: staged(() => rmSync(folder, { recursive: true })),
    });

    expect(kept).toBeUndefined();
  });

  it("names a state gone at the first read and written back under the same name before the second listing", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/lead")]);
    const lead = positionOf("payments/lead");
    const joined = await readJoined(home);
    if (!joined.ok) throw new Error("the join kept no record");
    const file = join(home, "sessions", "acme", `${lead}.json`);
    const aside = join(home, "aside.json");
    // The first read finds the state gone; it is written back at the second listing, as a state removed by hand and
    // given back by running join again leaves it.
    const reader = staged(
      () => renameSync(file, aside),
      () => renameSync(aside, file),
    );

    const kept = await joinedHomeKept({ home, joined: joined.value, reader });

    expect(kept?.line).toBe(keptHere(lead, server.url));
    expect([kept?.kept, kept?.joinedSessions]).toEqual([1, 1]);
  });

  it("names the state the second listing finds when the one first listed is replaced by another position's", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/worker")]);
    const worker = positionOf("payments/worker");
    const folder = join(home, "sessions", "acme");
    const workerState = readFileSync(join(folder, `${worker}.json`));
    rmSync(join(folder, `${worker}.json`));
    await cli(["join", await invite("payments/lead")]);
    const lead = positionOf("payments/lead");
    const joined = await readJoined(home);
    if (!joined.ok) throw new Error("the join kept no record");

    // As an enrol that writes its new state and then clears the old one leaves the folder, seen out of step.
    const kept = await joinedHomeKept({
      home,
      joined: joined.value,
      reader: staged(() => {
        rmSync(join(folder, `${lead}.json`));
        writeFileSync(join(folder, `${worker}.json`), workerState);
      }),
    });

    expect(kept?.line).toBe(keptHere(worker, server.url));
  });

  it("says the folder cannot be listed when it is gone at the first read and a file by the second listing", async () => {
    const { invite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/lead")]);
    const joined = await readJoined(home);
    if (!joined.ok) throw new Error("the join kept no record");
    const folder = join(home, "sessions", "acme");

    const kept = await joinedHomeKept({
      home,
      joined: joined.value,
      reader: staged(
        () => rmSync(folder, { recursive: true }),
        () => writeFileSync(folder, ""),
      ),
    });

    expect(kept?.line).toBe(keptLine("a state folder that cannot be listed", server.url, 1));
  });

  // A state gone between the listing and its read, as another command's clean-up may leave it, is not kept; a link
  // to nothing is listed and then does not read as there.
  it("names no state that is gone once listed, in the advice and in join's refusal alike", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/lead")]);
    const lead = positionOf("payments/lead");
    symlinkSync(join(home, "nothing.json"), join(home, "sessions", "acme", "gone.json"));
    const calls = server.seen.length;

    const ran = await cli(["inbox"], { env: { POLITBURO_WORKSPACE: "other" } });
    const joined = await cli(["join", await invite("payments/worker", { workspace: "globex" })]);

    // Unset, a command counts the link too, so the hint says to name the session's own position.
    const unset = await cli(["inbox"]);

    expect([ran.exit, ran.stderr]).toEqual([
      EXIT.usage,
      `politburo: No session is kept here for workspace other at ${server.url}, which POLITBURO_URL, POLITBURO_WORKSPACE or a flag names. ${keptHere(lead, server.url)} Or unset them and name the session's own position with --position to act as the session kept for where this home joined.\n`,
    ]);
    expect([joined.exit, joined.stderr]).toEqual([EXIT.usage, `politburo: ${keptHere(lead, server.url)}\n`]);
    expect(unset.stderr).toContain("Name this session's own with --position on each command");
    expect(server.seen.length).toBe(calls);
    expect((await cli(["inbox", "--position", lead])).exit).toBe(EXIT.ok);
  });

  it("names a state kept that cannot be read, and a folder that cannot be listed, in the advice and in join's refusal alike", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/lead")]);
    const lead = positionOf("payments/lead");
    const folder = join(home, "sessions", "acme");
    writeFileSync(join(folder, `${lead}.json`), "not json");
    const globex = await invite("payments/worker", { workspace: "globex" });
    const calls = server.seen.length;

    const unreadAdvice = await cli(["inbox"], { env: { POLITBURO_WORKSPACE: "other" } });
    const unreadJoin = await cli(["join", globex]);
    // A file in the folder's place cannot be listed, as root would read through a folder's mode.
    rmSync(folder, { recursive: true });
    writeFileSync(folder, "");
    const unlistedAdvice = await cli(["inbox"], { env: { POLITBURO_WORKSPACE: "other" } });
    const unlistedJoin = await cli(["join", globex]);

    const named = `politburo: No session is kept here for workspace other at ${server.url}, which POLITBURO_URL, POLITBURO_WORKSPACE or a flag names. `;
    const unread = keptLine(`position ${lead}, whose state cannot be read`, server.url, 1);
    const unlisted = keptLine("a state folder that cannot be listed", server.url, 1);
    expect([unreadAdvice.exit, unreadAdvice.stderr]).toEqual([EXIT.usage, `${named}${unread}\n`]);
    expect([unreadJoin.exit, unreadJoin.stderr]).toEqual([EXIT.usage, `politburo: ${unread}\n`]);
    expect([unlistedAdvice.exit, unlistedAdvice.stderr]).toEqual([EXIT.usage, `${named}${unlisted}\n`]);
    expect([unlistedJoin.exit, unlistedJoin.stderr]).toEqual([EXIT.usage, `politburo: ${unlisted}\n`]);
    expect(server.seen.length).toBe(calls);
  });

  // The reviewer's first sequence on PR #300: a join elsewhere past a session told to stop would have sent the
  // commands that name no position as the new session, or as the stopped one. Main's refusal keeps both from happening.
  it("refuses a join of another workspace from a home whose session was told to stop, so no command acts under a token join did not give it", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/lead")]);
    const lead = positionOf("payments/lead");
    const leadToken = `Bearer ${String(stateOf(lead).sessionToken)}`;
    keepStopFor(lead);
    const globex = await workspaceWithTopology(TEAM, "globex");
    const calls = server.seen.length;

    const joined = await cli(["join", await globex.invite("payments/worker")]);
    const reported = server.seen.length;
    const commands = [
      await cli(["inbox"]),
      await cli(["heartbeat"]),
      await cli(["send", "--to", lead, "--kind", "inform"], { stdin: "From the home." }),
    ];

    expect([joined.exit, joined.stdout, joined.stderr]).toEqual([
      EXIT.usage,
      "",
      `politburo: ${keptHere(lead, server.url)}\n`,
    ]);
    expect(reported).toBe(calls);
    expect(existsSync(join(home, "sessions", "globex"))).toBe(false);
    expect(JSON.parse(readFileSync(join(home, "joined.json"), "utf8"))).toMatchObject({ workspace: "acme" });
    // The bare commands act as the one session this home keeps, under its own token: nothing else was given.
    expect(commands.map((each) => each.exit)).toEqual([EXIT.ok, EXIT.ok, EXIT.ok]);
    const sent = server.seen.slice(reported);
    expect(sent.every((each) => each.path.startsWith("/w/acme/"))).toBe(true);
    expect(sent.every((each) => each.headers.authorization === leadToken)).toBe(true);
  });

  // The reviewer's second sequence: a second session that shares the home tries the same join, and the session told
  // to stop must still be told by the tool-use hook.
  it("refuses a second session's join elsewhere too, and the tool-use hook still tells the stop kept in the home", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/lead")]);
    const lead = positionOf("payments/lead");
    keepStopFor(lead);
    const globex = await workspaceWithTopology(TEAM, "globex");
    const calls = server.seen.length;

    const first = await cli(["join", await globex.invite("payments/worker")]);
    const second = await cli(["join", await globex.invite("payments/lead")]);
    const hook = await cli(["hook", "tool-use"], { started: [] });

    const line = `politburo: ${keptHere(lead, server.url)}\n`;
    expect([first.exit, first.stderr]).toEqual([EXIT.usage, line]);
    expect([second.exit, second.stderr]).toEqual([EXIT.usage, line]);
    expect(server.seen.length).toBe(calls);
    expect(hook.exit).toBe(2);
    expect(hook.stderr).toContain(`Stop working as position ${nameOf(lead)}`);
  });

  it("says where this home joined when the URL and the workspace are both named elsewhere", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/lead")]);
    const calls = server.seen.length;

    const both = await cli(["inbox"], { env: { POLITBURO_URL: server.url, POLITBURO_WORKSPACE: "other" } });
    const flags = await cli(["inbox", "--url", server.url, "--workspace", "other"]);
    const status = await cli(["status"], { env: { POLITBURO_WORKSPACE: "other" } });
    const advice = `No session is kept here for workspace other at ${server.url}, which POLITBURO_URL, POLITBURO_WORKSPACE or a flag names. ${keptHere(positionOf("payments/lead"), server.url)} Or unset them to act as the session kept for where this home joined.`;

    for (const ran of [both, flags]) {
      expect([ran.exit, ran.stdout]).toEqual([EXIT.usage, ""]);
      expect(ran.stderr).toBe(`politburo: ${advice}\n`);
    }
    // status says the same, not to join here, which join would refuse (#226).
    expect([status.exit, status.stdout, status.stderr]).toEqual([1, `${advice}\n`, ""]);
    expect(server.seen.length).toBe(calls);
  });

  it("acts on the URL and the workspace named in full when where it joined cannot be read", async () => {
    const { invite } = await workspaceWithTopology();
    await cli(["join", await invite("payments/lead")]);
    writeFileSync(join(home, "joined.json"), "{");

    const named = await cli(["inbox"], { env: { POLITBURO_URL: server.url, POLITBURO_WORKSPACE: "acme" } });

    expect([named.exit, named.stdout]).toEqual([EXIT.ok, ""]);
    expect(named.stderr.startsWith("politburo: no mail after cursor 0. ")).toBe(true);
  });

  it("is a usage error naming the file for where it joined kept unreadable, and join again puts it right", async () => {
    const { invite } = await workspaceWithTopology();
    const text = await invite("payments/lead");
    await cli(["join", text]);
    writeFileSync(join(home, "joined.json"), "{");

    const broken = await cli(["inbox"]);
    const again = await cli(["join", text]);
    const fixed = await cli(["inbox"]);

    expect([broken.exit, broken.stderr]).toEqual([
      EXIT.usage,
      `politburo: Where this session joined, kept in ${join(home, "joined.json")}, cannot be read: run ${CLI} join again.\n`,
    ]);
    expect([again.exit, fixed.exit]).toEqual([EXIT.ok, EXIT.ok]);
  });

  describe("with mail sent to the position before it was bound", () => {
    /** Sends `body` to `position` as the topology's owner, and gives the delivery's id. */
    const sendTo = async (world: ReturnType<LoopbackServer["world"]>, position: string, body: string) => {
      const sent = await world.post(
        "send",
        {
          commandId: commandId("send"),
          topology: "build",
          to: { kind: "position", position },
          kind: "direct",
          body,
        },
        ADA,
      );
      expect(sent.status).toBe(200);
    };
    /** The lines join prints for the mail report-in handed over, from the count to the line that says to read them. */
    const mailPrinted = (stdout: string): readonly string[] => {
      const lines = stdout.split("\n");
      const first = lines.findIndex((line) => line.includes("waiting. Report-in handed"));
      const last = lines.findIndex((line) => line.startsWith("Read and ack receipt of each of those deliveries"));
      return first === -1 || last === -1 ? [] : lines.slice(first, last + 1);
    };
    const NOTICE = /^([\w-]+) ([\w-]+) (\d+)$/;

    it("shows the same receipt deadline on handover and the listener reminder", async () => {
      const { world, positionOf, invite } = await workspaceWithTopology();
      const position = positionOf("payments/lead");
      const sent = await world.post(
        "send",
        {
          commandId: commandId("send"),
          topology: "build",
          to: { kind: "position", position },
          kind: "direct",
          body: "Review.",
          collectWithin: 900_000,
        },
        ADA,
      );
      expect(sent.status).toBe(200);
      const joined = await cli(["join", await invite("payments/lead")]);
      const line = mailPrinted(joined.stdout)[1];
      expect(line).toContain("Ack receipt by 1970-01-01T00:15:10.000Z before acting.");
      expect((await cli(["listen", "--once"])).stdout.trimEnd()).toBe(line);
    });

    it("names each delivery report-in handed over, in the form the listener prints a notice, and how to list them again", async () => {
      const { world, positionOf, invite } = await workspaceWithTopology();
      const lead = positionOf("payments/lead");
      await sendTo(world, lead, "First.");
      await sendTo(world, lead, "Second.");

      const ran = await cli(["join", await invite("payments/lead")]);
      const all = await cli(["inbox", "--all"]);

      expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
      const printed = mailPrinted(ran.stdout);
      expect(printed[0]).toBe(
        "2 deliveries are waiting. Report-in handed them over, so the listener prints again when it starts those still not acked; one line each, as the listener prints a notice (<delivery> <message> <cursor>):",
      );
      // inbox --all marks them, since this session has not acked them yet (#523); join prints the notice alone.
      expect(printed.slice(1, -1).map((line) => `${line} not-acked`)).toEqual(all.stdout.trimEnd().split("\n"));
      expect(printed.slice(1, -1).every((line) => NOTICE.test(line))).toBe(true);
      expect(printed.at(-1)).toBe(
        `Read and ack receipt of each of those deliveries with \`${CLI} read <delivery> --ack --position ${lead}\`, as the standing instructions say; \`${CLI} inbox --all --position ${lead}\` lists them again, among every delivery from the start.`,
      );
      // The lines come after the standing instructions, so a page of them cannot push those out of an agent's view.
      expect(ran.stdout.indexOf(printed[0] ?? "")).toBeGreaterThan(ran.stdout.indexOf("Standing instructions"));
      // Each delivery named reads as the message sent.
      const bodies = [];
      for (const line of printed.slice(1, -1)) {
        const read = await cli(["read", NOTICE.exec(line)?.[1] ?? ""]);
        bodies.push(read.stdout);
      }
      expect(bodies.join("")).toContain("First.");
      expect(bodies.join("")).toContain("Second.");
    });

    it("names them again when join runs again with the same invite, which gives the session back", async () => {
      const { world, positionOf, invite } = await workspaceWithTopology();
      const lead = positionOf("payments/lead");
      await sendTo(world, lead, "Waiting.");
      const text = await invite("payments/lead");

      const first = await cli(["join", text]);
      const second = await cli(["join", text]);

      expect([second.exit, second.stderr]).toEqual([EXIT.ok, ""]);
      expect(stateOf(lead).generation).toBe(1);
      expect(mailPrinted(second.stdout)).toHaveLength(3);
      expect(mailPrinted(second.stdout)).toEqual(mailPrinted(first.stdout));
    });

    it("says the listener may print it too when join gives back a session whose listener had not reached it", async () => {
      const { world, positionOf, invite } = await workspaceWithTopology();
      const lead = positionOf("payments/lead");
      const text = await invite("payments/lead");
      await cli(["join", text]);
      const before = stateOf(lead).cursor;
      await sendTo(world, lead, "Not yet printed.");

      const again = await cli(["join", text]);
      const after = stateOf(lead).cursor;
      const listened = await cli(["listen", "--once"]);

      expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
      expect(again.stdout).toContain(
        "Report-in handed it over, and the listener may print it too, since this session's listener had not passed it: handle it once;",
      );
      expect(again.stdout).not.toContain("prints again when it starts");
      // The listener's cursor stays, so it prints the delivery join named.
      expect(after).toBe(before);
      const named = NOTICE.exec(mailPrinted(again.stdout)[1] ?? "")?.[1];
      expect(named).toEqual(expect.any(String));
      expect(listened.stdout.startsWith(`${named} `)).toBe(true);
    });

    it("leaves the cursor past them, so the listener receives only mail that came after", async () => {
      const { world, positionOf, invite } = await workspaceWithTopology();
      const lead = positionOf("payments/lead");
      await sendTo(world, lead, "Before.");
      const joined = await cli(["join", await invite("payments/lead")]);
      const handedOver = NOTICE.exec(mailPrinted(joined.stdout)[1] ?? "")?.[1];
      await sendTo(world, lead, "After.");

      // The first run prints join's mail again, as it is not acked (#523), and ends there;
      // the next receives from the cursor join kept.
      const caughtUp = await cli(["listen", "--once"]);
      const listened = await cli(["listen", "--once"]);
      const inbox = await cli(["inbox"]);

      expect([caughtUp.exit, caughtUp.stderr]).toEqual([EXIT.ok, ""]);
      expect(caughtUp.stdout.startsWith(`${handedOver} `)).toBe(true);
      expect([listened.exit, listened.stderr]).toEqual([EXIT.ok, ""]);
      expect(handedOver).toEqual(expect.any(String));
      const notices = listened.stdout.trimEnd().split("\n");
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatch(NOTICE);
      expect(notices[0]?.startsWith(`${handedOver} `)).toBe(false);
      const read = await cli(["read", notices[0]?.split(" ")[0] ?? ""]);
      expect(read.stdout).toContain("After.");
      expect(inbox.stdout).toBe("");
    });

    it("are printed again by the listener's first start, then not again within its window (#523)", async () => {
      const { world, positionOf, invite } = await workspaceWithTopology();
      const lead = positionOf("payments/lead");
      await sendTo(world, lead, "Before.");
      const joined = await cli(["join", await invite("payments/lead")]);
      const handedOver = NOTICE.exec(mailPrinted(joined.stdout)[1] ?? "")?.[1];
      const delivered = (text: string) =>
        text
          .trimEnd()
          .split("\n")
          .map((line) => line.split(" ")[0]);

      // Join's print is a first print, which starts no window: a session that lost that output,
      // as after a compaction, sees the mail from its listener a second later.
      const first = await cli(["listen", "--once"], { now: 11_000 });
      await sendTo(world, lead, "After.");
      // That showing again starts the window, so a listener within it passes over the mail.
      const second = await cli(["listen", "--once"], { now: 11_000 + LISTENER_REARM_MS - 1 });

      expect(handedOver).toEqual(expect.any(String));
      expect(first.exit).toBe(EXIT.ok);
      expect(delivered(first.stdout)).toEqual([handedOver]);
      expect(second.exit).toBe(EXIT.ok);
      expect(delivered(second.stdout)).toHaveLength(1);
      expect(delivered(second.stdout)).not.toContain(handedOver);
    });

    it("says no mail was waiting when none was", async () => {
      const { invite } = await workspaceWithTopology();

      const ran = await cli(["join", await invite("payments/lead")]);

      expect(ran.stdout).toContain("\nNo mail was waiting when this session joined.\n");
      expect(mailPrinted(ran.stdout)).toEqual([]);
    });
  });

  it("--again takes the position's key in --position, as #383 made every session command do, and refuses it in POLITBURO_POSITION", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    expect((await cli(["join", await invite("payments/lead")])).exit).toBe(EXIT.ok);
    // A second state in the home, so a --position the command did not read would not find the lead's.
    expect((await cli(["join", await invite("payments/worker")])).exit).toBe(EXIT.ok);
    const calls = server.seen.length;

    const byId = await cli(["join", "--again", "--position", lead], { now: claimLapsed(1) });
    const byKey = await cli(["join", "--again", "--position", "payments/lead"], { now: claimLapsed(2) });
    const fromEnv = await cli(["join", "--again"], {
      env: { POLITBURO_POSITION: "payments/lead" },
      now: claimLapsed(3),
    });

    expect([byKey.exit, byKey.stderr]).toEqual([EXIT.ok, ""]);
    expect(withoutClaim(byKey.stdout)).toBe(withoutClaim(byId.stdout));
    expect(byKey.stdout).toContain(`position payments/lead (id ${lead})`);
    expect([fromEnv.exit, fromEnv.stdout, fromEnv.stderr]).toEqual([
      EXIT.usage,
      "",
      "politburo: POLITBURO_POSITION takes a position's id alone, not its key: set it to the id, or name the key with --position.\n",
    ]);
    expect(server.seen.length).toBe(calls);
  });

  it("prints it all again with --again, from what was kept, without a call", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    const joined = await cli(["join", await invite("payments/lead")]);
    const calls = server.seen.length;

    const again = await cli(["join", "--again"], { now: claimLapsed(1) });

    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    expect(server.seen.length).toBe(calls);
    expect(withoutClaim(again.stdout)).toBe(
      withoutClaim(joined.stdout)
        .replace("Politburo: joined workspace", "Politburo: this session joined workspace")
        .replace(
          "No mail was waiting when this session joined.",
          reportInMailLine((text) => sessionCommand(CLI, text, lead)),
        ),
    );
    expect(withoutClaim(again.stdout)).toBe(
      `${headOf(lead, "this session joined")}Its role charter, as the control plane generated it:\n\n${charterOf(lead)}${againOf(lead)}`,
    );
  });

  it("ends as a refusal, printing the paragraph alone and keeping no claim, when the same invite gives back a session whose listener runs here (#380 reopened)", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    const text = await invite("payments/lead");
    expect((await cli(["join", text])).exit).toBe(EXIT.ok);
    const folder = join(home, "sessions", "acme");
    for (const name of readdirSync(folder)) if (name.endsWith(".binding-claim.json")) rmSync(join(folder, name));
    const kept = stateOf(lead);
    writeFileSync(
      join(folder, `${lead}.listener.json`),
      `${JSON.stringify({ format: 1, server: kept.server, workspace: "acme", position: lead, generation: kept.generation, id: "run", until: 10_000 + 60_000, machine: thisMachine().name, process: process.pid, state: "listening" })}\n`,
    );

    // As when the first join's record could not be kept: the run that ends at the paragraph keeps it all the same.
    rmSync(join(home, "joined.json"));

    const again = await cli(["join", text]);
    const shown = await cli(["join", "--again"]);

    expect(JSON.parse(readFileSync(join(home, "joined.json"), "utf8"))).toMatchObject({
      server: kept.server,
      workspace: "acme",
    });
    for (const ran of [again, shown]) {
      expect([ran.exit, ran.stdout]).toEqual([EXIT.refused, ""]);
      expect(ran.stderr.trimEnd().split("\n")).toHaveLength(1);
      expect(ran.stderr).not.toContain("listen");
    }
    expect(again.stderr).toMatch(
      new RegExp(
        `^Politburo: This join gave back the session this home keeps for position payments/lead \\(id ${lead}\\), `,
        "u",
      ),
    );
    expect(again.stderr).toContain(
      "run the same join again, its invite given as before, adding `--take-from-session-at-work`, which binds",
    );
    // A role invite run again from this home gives back this home's session, whichever session runs it, so one
    // after a position of its own is told what takes one; the line about an earlier join is never reached here.
    expect(again.stderr).toContain(
      "A session that joined by a role invite to take a position of its own needs a home of its own: set POLITBURO_HOME to a folder no other session uses, and keep it set for that session's later commands and its hooks, which read the home from the environment, then join with the invite again.",
    );
    expect(shown.stderr).not.toContain("home of its own");
    expect(shown.stderr).toMatch(
      new RegExp(`^Politburo: Position payments/lead \\(id ${lead}\\) is bound to no session, `, "u"),
    );
    expect(shown.stderr).toContain(`${CLI} join --again --take-from-session-at-work --position ${lead}`);
    expect(readdirSync(folder).filter((name) => name.endsWith(".binding-claim.json"))).toEqual([]);

    // The session at work runs its own join again to read what only a report-in reads, and is given its texts.
    const taken = await cli(["join", text, "--take-from-session-at-work"]);
    expect([taken.exit, taken.stderr]).toEqual([EXIT.ok, ""]);
    expect(taken.stdout).toContain(`join --again --take-from-session-at-work --position ${lead}\` while a monitor`);
    expect(readdirSync(folder).filter((name) => name.endsWith(".binding-claim.json"))).toEqual([
      `${lead}.binding-claim.json`,
    ]);
  });

  it("is a usage error with --again where no session has joined", async () => {
    const ran = await cli(["join", "--again"]);

    expect([ran.exit, ran.stdout, server.seen.length]).toEqual([EXIT.usage, "", 0]);
    expect(ran.stderr).toContain("No server");
  });

  it("is a usage error, calling nothing, for --position with an invite, which names its own position", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    const text = await invite("payments/lead");

    const ran = await cli(["join", text, "--position", positionOf("payments/worker")]);

    expect([ran.exit, ran.stdout, server.seen.length]).toEqual([EXIT.usage, "", 0]);
    expect(ran.stderr).toContain("--position to name the position whose session to print");
  });

  it("with --again prints the charter while the whole output is within the bound, and points to it one past", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    await cli(["join", await invite("payments/lead")]);
    const file = join(home, "sessions", "acme", `${lead}.charter.json`);
    const charters = JSON.parse(readFileSync(file, "utf8"));
    const keepCharterOf = (length: number): string => {
      const text = `${"x".repeat(length - 1)}\n`;
      writeFileSync(file, JSON.stringify({ ...charters, charters: [{ ...charters.charters[0], text }] }));
      return text;
    };
    const opening = headOf(lead, "this session joined");
    const fixed = `${opening}Its role charter, as the control plane generated it:\n\n\n${againOf(lead)}`.length - 1;

    const atBound = keepCharterOf(HOOK_OUTPUT_MAX - fixed);
    const whole = await cli(["join", "--again"], { now: claimLapsed(1) });
    keepCharterOf(HOOK_OUTPUT_MAX - fixed + 1);
    const pastBound = await cli(["join", "--again"], { now: claimLapsed(2) });
    rmSync(file);
    const absent = await cli(["join", "--again"], { now: claimLapsed(3) });

    expect(withoutClaim(whole.stdout)).toBe(
      `${opening}Its role charter, as the control plane generated it:\n\n${atBound}${againOf(lead)}`,
    );
    expect(withoutClaim(whole.stdout)).toHaveLength(HOOK_OUTPUT_MAX);
    expect(withoutClaim(pastBound.stdout)).toBe(
      `${opening}Its role charter is too long to print here: read it whole with \`${CLI} charter --position ${lead}\`.\n${againOf(lead)}`,
    );
    expect(withoutClaim(absent.stdout)).toBe(
      `${opening}The charter kept for this session cannot be printed (charter_absent): ${charterAgain(CLI, lead)}\n${againOf(lead)}`,
    );
  });

  it("with --again says to stop, and arms nothing, once a heartbeat learned the session was replaced", async () => {
    const { invite, positionOf } = await workspaceWithTopology();
    const position = positionOf("payments/lead");
    await cli(["join", await invite("payments/lead")]);
    const later = home;
    home = join(root, "later");
    await cli(["join", await invite("payments/lead")]);
    home = later;
    expect((await cli(["heartbeat"])).exit).toBe(EXIT.stop);

    const again = await cli(["join", "--again"]);

    expect([again.exit, again.stdout]).toEqual([
      EXIT.ok,
      `Politburo: this session was replaced (session_replaced): a later session holds position ${nameOf(position)}.\nStop working as position ${nameOf(position)}: send and ack nothing more as it, and do not arm its listener. To take the position again while the topology still holds it, ask an owner of the topology for a fresh invite or a new enrolment code; once it is retired, ask them which position to staff instead.\n`,
    ]);
  });
});

describe("join with a role invite", () => {
  const BUILDERS = {
    topology: "build",
    teams: { payments: { lead: { role: "lead" }, builders: { role: "worker", count: 2 } } },
  };
  const homeOf = (name: string): string => join(root, name);
  const keyIn = (stdout: string): string | undefined =>
    /^It is position payments\/(builders-[12]) \(id /m.exec(stdout)?.[1];

  it("takes a free position of the role under a command id of its own, and the same one when run again from the home", async () => {
    const { roleInvite } = await workspaceWithTopology(BUILDERS);
    const text = await roleInvite("payments", "worker", 2);

    const ran = await cli(["join", text]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    const [call, ...more] = server.seen;
    expect(more).toEqual([]);
    expect(call?.path).toBe("/w/acme/v1/report_in");
    const body: unknown = JSON.parse(call?.body ?? "");
    expect(body).toEqual({ commandId: expect.stringMatching(/^cli-/), code: text.split(".").slice(2).join(".") });
    const took = keyIn(ran.stdout);
    expect(took).toBeDefined();
    const position = /^It is position \S+ \(id (\S+)\)/m.exec(ran.stdout)?.[1] ?? "";
    expect(position).not.toBe("");

    // Run again from the same home, as after a restart: the same session, not a second position.
    const again = await cli(["join", text]);

    expect([again.exit, again.stderr, keyIn(again.stdout)]).toEqual([EXIT.ok, "", took]);
    const [, againCall] = server.seen;
    expect(JSON.parse(againCall?.body ?? "")).toEqual(body);
    // The first join was new; the second says it gave the same session back. Its claim binds the session that
    // ran it as the call ends where the kit's hooks run, and without them the home is every sharing session's.
    expect(ran.stdout).not.toContain("joined with this invite before");
    expect(withoutClaim(again.stdout).split("\n").slice(0, 4)).toEqual([
      "Politburo: this home has joined with this invite before, so join gave back the session it took then, not a new one.",
      "That is what running join again is for. But if another session joined by this invite from this home, both are now one session.",
      `Politburo: ${claimedHomeLine(CLI, namedPosition(position))}`,
      "",
    ]);
    expect(claimedHomeLine(CLI, namedPosition(position))).toBe(
      `This home's position, ${nameOf(position)}, is bound to this session as this call ends, if the kit's hooks run in the folder this session runs in and find the claim in this call's own output; if not, it is used by every session that shares this home: a session that did not enrol or join as it must not act as it, and should tell its person. \`${CLI} status --position ${position}\` says which.`,
    );
    expect(again.stdout).not.toContain(sharedHomeLine(namedPosition(position)));
    expect(again.stdout).not.toContain("POLITBURO_HOME");
    expect(withoutClaim(again.stdout).split("\n").slice(4).join("\n")).toBe(withoutClaim(ran.stdout));
  });

  it("says once that the home's position is every sharing session's, when it joins into a home that held that session alone and binds it to none", async () => {
    const { invite } = await workspaceWithTopology(BUILDERS);
    const text = await invite("payments/lead");

    const first = await cli(["join", text]);
    const position = /^It is position \S+ \(id (\S+)\)/m.exec(first.stdout)?.[1] ?? "";
    expect(position).not.toBe("");
    const folder = join(home, "sessions", "acme");
    const claimFile = join(folder, `${position}.binding-claim.json`);
    const claim: unknown = JSON.parse(readFileSync(claimFile, "utf8"));
    if (typeof claim !== "object" || claim === null) throw new Error("the claim kept is not an object");
    // The binding keeps what the claim keeps of the state, with the session in place of the claim's own text and time.
    const kept = Object.fromEntries(Object.entries(claim).filter(([key]) => key !== "claim" && key !== "keptAt"));
    expect(Object.keys(kept).sort()).toEqual(["format", "generation", "position", "server", "workspace"]);
    // A claim kept binds the session that ran join as the call ends where the kit's hooks run, which join cannot
    // tell: it is told both.
    const claimed = await cli(["join", text]);
    // A claim that cannot be kept leaves the state as it was: with no binding, every sharing session's.
    rmSync(claimFile, { force: true });
    mkdirSync(join(claimFile, "blocked"), { recursive: true });
    const unclaimed = await cli(["join", text]);
    const named = await cli(["join", text], { env: { POLITBURO_POSITION: position } });
    const empty = await cli(["join", text], { env: { POLITBURO_POSITION: "" } });
    // A binding kept for this generation is another session's, or this one's: not every sharing session's.
    writeFileSync(
      join(folder, `${position}.binding-${String(kept.generation)}.json`),
      JSON.stringify({ ...kept, session: "session-a" }),
    );
    const bound = await cli(["join", text]);
    // A claim kept beside a binding of the generation: the position is a session's already.
    rmSync(claimFile, { recursive: true, force: true });
    const boundClaimed = await cli(["join", text]);

    const line = `Politburo: ${sharedHomeLine(namedPosition(position))}`;
    const claimedLine = `Politburo: ${claimedHomeLine(CLI, namedPosition(position))}`;
    const linesOf = (ran: { readonly stdout: string }): readonly string[] =>
      ran.stdout.split("\n").filter((each) => each === line || each === claimedLine);
    expect([first.exit, claimed.exit, unclaimed.exit, named.exit, empty.exit, bound.exit]).toEqual([
      EXIT.ok,
      EXIT.ok,
      EXIT.ok,
      EXIT.ok,
      EXIT.ok,
      EXIT.ok,
    ]);
    // A new home held nothing, so no session shared it.
    expect(linesOf(first)).toEqual([]);
    expect(claimed.stdout).toContain("Politburo: binding claim ");
    expect(linesOf(claimed)).toEqual([claimedLine]);
    expect(unclaimed.stdout).not.toContain("Politburo: binding claim ");
    expect(linesOf(unclaimed)).toEqual([line]);
    // A session that names its position is told nothing of sharing.
    expect(named.stdout).not.toContain("is used by every session that shares this home");
    expect(named.stdout).not.toContain("so any session that shares this home may be acting as it");
    // An empty variable names no position.
    expect(linesOf(empty)).toEqual([line]);
    expect(bound.stdout).not.toContain("Politburo: binding claim ");
    expect(bound.stdout).not.toContain("is used by every session that shares this home");
    expect(bound.stdout).not.toContain("so any session that shares this home may be acting as it");
    expect([boundClaimed.exit, boundClaimed.stdout.includes("Politburo: binding claim ")]).toEqual([EXIT.ok, true]);
    expect(linesOf(boundClaimed)).toEqual([]);
  });

  it("says nothing of sharing to a replaced session that joins again, which is told to stop", async () => {
    const { invite } = await workspaceWithTopology();
    const text = await invite("payments/lead");
    await cli(["join", text]);
    const first = home;
    home = join(root, "later");
    await cli(["join", await invite("payments/lead")]);
    home = first;
    expect((await cli(["heartbeat"])).exit).toBe(EXIT.stop);

    const again = await cli(["join", text]);

    expect(again.exit).toBe(EXIT.ok);
    expect(again.stdout).toContain("Politburo: this session was replaced (session_replaced)");
    expect(again.stdout).toContain("Politburo: binding claim ");
    expect(again.stdout).not.toContain("is used by every session that shares this home");
    expect(again.stdout).not.toContain("so any session that shares this home may be acting as it");
  });

  it("changes nothing kept for an older invite where no state is kept but a later session's charters are", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    const text = await invite("payments/lead");
    expect((await cli(["join", text])).exit).toBe(EXIT.ok);
    expect((await cli(["join", await invite("payments/lead")])).exit).toBe(EXIT.ok);
    const charters = join(home, "sessions", "acme", `${lead}.charter.json`);
    const current = readFileSync(charters, "utf8");
    // The state is gone, as when a person removed it; the later session's charters stay.
    rmSync(join(home, "sessions", "acme", `${lead}.json`));

    const old = await cli(["join", text]);

    expect([old.exit, old.stdout]).toEqual([EXIT.stop, ""]);
    expect(old.stderr).toContain("this session must stop (session_replaced)");
    expect(readFileSync(charters, "utf8")).toBe(current);
    expect(existsSync(join(home, "sessions", "acme", `${lead}.json`))).toBe(false);
    expect(existsSync(join(home, "sessions", "acme", `${lead}.stop.json`))).toBe(false);
  });

  it("says nothing of sharing when the home held that position for another server", async () => {
    const { invite } = await workspaceWithTopology(BUILDERS);
    const text = await invite("payments/lead");
    const first = await cli(["join", text]);
    const position = /^It is position \S+ \(id (\S+)\)/m.exec(first.stdout)?.[1] ?? "";
    expect(position).not.toBe("");
    // As enrol against another server would leave it: the same workspace and position, and no join kept.
    const file = join(home, "sessions", "acme", `${position}.json`);
    const kept = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...kept, server: "https://politburo.example.org" }));
    rmSync(join(home, "joined.json"));

    const again = await cli(["join", text]);

    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    expect(again.stdout).not.toContain("is used by every session that shares this home");
    expect(again.stdout).not.toContain("so any session that shares this home may be acting as it");
  });

  it("says nothing of sharing when the home holds several positions", async () => {
    const { invite, roleInvite } = await workspaceWithTopology(BUILDERS);
    const lead = await invite("payments/lead");
    expect((await cli(["join", await roleInvite("payments", "worker", 2)])).exit).toBe(EXIT.ok);
    // The home held another position alone, which this session does not share.
    const second = await cli(["join", lead]);
    expect(second.exit).toBe(EXIT.ok);
    expect(second.stdout).not.toContain("is used by every session that shares this home");
    expect(second.stdout).not.toContain("so any session that shares this home may be acting as it");

    const again = await cli(["join", lead]);

    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    expect(again.stdout).toContain("joined with this invite before");
    expect(again.stdout).not.toContain("is used by every session that shares this home");
    expect(again.stdout).not.toContain("so any session that shares this home may be acting as it");
  });

  it("keeps a command id for each invite joined from one home, so a second invite does not take the first's", async () => {
    const { invite, roleInvite } = await workspaceWithTopology(BUILDERS);
    const role = await roleInvite("payments", "worker", 2);
    const lead = await invite("payments/lead");
    interceptions.push(() => ({ kind: "lose" }));
    expect((await cli(["join", role])).exit).toBe(EXIT.fault);
    interceptions.length = 0;

    expect((await cli(["join", lead])).exit).toBe(EXIT.ok);
    const again = await cli(["join", role]);

    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    const bodies = server.seen
      .filter((seen) => seen.path === "/w/acme/v1/report_in")
      .map((seen) => JSON.parse(seen.body).commandId);
    // The lost call's tries, the code's join, then the invite's again under the lost call's id.
    expect([bodies.at(-1) === bodies[0], bodies.at(-2) === bodies[0]]).toEqual([true, false]);
    // The role took one position, as the lost call did: a join from another home takes the other.
    home = homeOf("other");
    const other = await cli(["join", role]);
    expect(other.exit).toBe(EXIT.ok);
    expect(keyIn(other.stdout)).not.toBe(keyIn(again.stdout));
    // Another invite's join from the same home is not a join again.
    expect(other.stdout).not.toContain("joined with this invite before");
  });

  it("gives two joins at once two positions of the role", async () => {
    const { positionOf, roleInvite } = await workspaceWithTopology(BUILDERS);
    const text = await roleInvite("payments", "worker", 2);

    home = homeOf("first");
    const first = cli(["join", text]);
    home = homeOf("second");
    const second = cli(["join", text]);
    const both = await Promise.all([first, second]);

    expect(both.map((ran) => [ran.exit, ran.stderr])).toEqual([
      [EXIT.ok, ""],
      [EXIT.ok, ""],
    ]);
    expect(new Set(both.map((ran) => keyIn(ran.stdout)))).toEqual(new Set(["builders-1", "builders-2"]));
    home = homeOf("first");
    expect(stateOf(positionOf(`payments/${keyIn(both[0]?.stdout ?? "")}`)).generation).toBe(1);
    home = homeOf("second");
    expect(stateOf(positionOf(`payments/${keyIn(both[1]?.stdout ?? "")}`)).generation).toBe(1);
  });

  it("refuses the second of two joins at once, saying none is free, when the role has one free position", async () => {
    const { invite, roleInvite } = await workspaceWithTopology(BUILDERS);
    const text = await roleInvite("payments", "worker", 2);
    home = homeOf("staffed");
    expect((await cli(["join", await invite("payments/builders-1")])).exit).toBe(EXIT.ok);

    home = homeOf("first");
    const first = cli(["join", text]);
    home = homeOf("second");
    const second = cli(["join", text]);
    const both = await Promise.all([first, second]);

    const took = both.filter((ran) => ran.exit === EXIT.ok);
    const refused = both.filter((ran) => ran.exit !== EXIT.ok);
    expect(took.map((ran) => keyIn(ran.stdout))).toEqual(["builders-2"]);
    expect(refused.map((ran) => [ran.exit, ran.stdout, ran.stderr])).toEqual([
      [EXIT.refused, "", `politburo: refused: role_invite_no_position\n${REFUSAL_SENTENCES.role_invite_no_position}\n`],
    ]);
    // A refusal is stored against the command id, so the refused home forgets it; the one that joined keeps its own.
    const kept = ["first", "second"].map((name) => existsSync(join(homeOf(name), "report-in.json")));
    expect(kept.filter(Boolean)).toHaveLength(1);
    expect(kept.indexOf(true)).toBe(both.findIndex((ran) => ran.exit === EXIT.ok));
  });

  it("gives the same position back when run again with the same invite after every answer was lost", async () => {
    const { roleInvite } = await workspaceWithTopology(BUILDERS);
    const text = await roleInvite("payments", "worker", 2);
    interceptions.push(() => ({ kind: "lose" }));

    const lost = await cli(["join", text]);

    expect(lost.exit).toBe(EXIT.fault);
    expect(() => statSync(join(home, "report-in.json"))).not.toThrow();
    interceptions.length = 0;

    const again = await cli(["join", text]);

    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    const [lostCall, againCall] = server.seen.filter((seen) => seen.path === "/w/acme/v1/report_in");
    expect(JSON.parse(againCall?.body ?? "")).toEqual(JSON.parse(lostCall?.body ?? ""));
    const took = keyIn(again.stdout);
    expect(took).toBeDefined();

    // A join from another home takes the other position: the first took one, not two.
    home = homeOf("other");
    const other = await cli(["join", text]);
    expect(other.exit).toBe(EXIT.ok);
    expect(keyIn(other.stdout)).not.toBe(took);
  });

  // Re-apply is not yet supported (package 13), so no route can take a position
  // away from an issued invite: the core's role invite tests reach the refusal
  // with given events. Here the server answers it, and join tells it.
  it("is refused for an invite whose positions the topology no longer has, forgetting its command id", async () => {
    const { roleInvite } = await workspaceWithTopology(BUILDERS);
    const text = await roleInvite("payments", "worker", 2);
    interceptions.push((seen) =>
      seen.path === "/w/acme/v1/report_in"
        ? { kind: "answer", status: 409, body: JSON.stringify({ error: { code: "role_invite_outdated" } }) }
        : undefined,
    );

    const ran = await cli(["join", text]);

    expect([ran.exit, ran.stdout, ran.stderr]).toEqual([
      EXIT.refused,
      "",
      `politburo: refused: role_invite_outdated\n${REFUSAL_SENTENCES.role_invite_outdated}\n`,
    ]);
    expect(() => statSync(join(home, "report-in.json"))).toThrow();
  });
});

// The search covers every byte every test above wrote, every file they kept
// but where a session's tokens are meant to be, and every value of every
// table. It first finds a position id, which is printed and stored, so a
// search that finds nothing is not a search that could not find anything.
afterAll(() => {
  const output = written.join("");
  const tables = stored.join("\n");
  const files = kept.join("\n");
  expect(printedIds.size).toBeGreaterThan(1);
  for (const id of printedIds) {
    expect(output).toContain(id);
    expect(tables).toContain(id);
  }
  expect(invites.size).toBeGreaterThan(10);
  expect(tokens.size).toBeGreaterThan(3);
  for (const invite of invites) {
    // The invite's secret part is its code: no run of 16 characters of it is printed or kept in a file.
    const code = invite.split(".").slice(2).join(".");
    for (const searched of [output, files]) {
      expect(searched).not.toContain(invite);
      for (let start = 0; start + 16 <= code.length; start += 1) {
        expect(searched).not.toContain(code.slice(start, start + 16));
      }
    }
    // The tables hold the code's id, which is not secret, and no run of its authentication code.
    const mac = code.slice(code.lastIndexOf(".") + 1);
    expect(mac.length).toBeGreaterThanOrEqual(32);
    for (let start = 0; start + 16 <= mac.length; start += 1) {
      expect(tables).not.toContain(mac.slice(start, start + 16));
    }
  }
  for (const token of tokens) {
    const mac = token.slice(token.lastIndexOf(".") + 1);
    for (const searched of [output, tables, files]) {
      for (let start = 0; start + 16 <= mac.length; start += 1) {
        expect(searched).not.toContain(mac.slice(start, start + 16));
      }
    }
  }
});

/**
 * The time of the nth `--again` after a join at the test's own 10 000, each
 * past the claim the run before it kept, so none finds a claim waiting for
 * its hook.
 */
const claimLapsed = (nth: number): number => 10_000 + nth * (BINDING_CLAIM_LIFETIME_MS + 1);

/** Enrol's and join's output without the binding claim's line, which they print first, once it is checked to be there. */
function withoutClaim(stdout: string): string {
  const [first, ...rest] = stdout.split("\n");
  expect(first).toMatch(
    /^Politburo: binding claim [0-9a-f]{32}, for the kit's tool-use hook: this position is bound to this session only once that hook has run after this command, and a harness runs the hooks of the folder the session runs in, not of the repository it works on\. `[^`]+ status --position [A-Za-z0-9_-]+` says whether it is bound to a session\.$/,
  );
  return rest.join("\n");
}

// The deployment's owner closes the workspace a session works in, and opens it
// again: the session's stop is one of its own, which `join --again` ends once
// a call succeeds, so the session comes back as itself, with its mail and no
// new code (#455, the owners on PR #464).
describe("join --again after the workspace was closed (#455)", () => {
  const OWNER = { person: "owner-credential" } as const;
  const stopFile = (position: string): string => join(home, "sessions", "acme", `${position}.stop.json`);

  async function closedWorkspace() {
    const made = await workspaceWithTopology();
    const lead = made.positionOf("payments/lead");
    expect((await cli(["join", await made.invite("payments/lead")])).exit).toBe(EXIT.ok);
    made.world.host.identity.signIn(OWNER.person, "olu");
    made.world.host.identity.ownDeployment(OWNER.person);
    expect((await made.world.post("close_workspace", { commandId: commandId("close") }, OWNER)).status).toBe(200);
    const open = async () =>
      expect((await made.world.post("open_workspace", { commandId: commandId("open") }, OWNER)).status).toBe(200);
    return { ...made, lead, open };
  }

  /** The lines a session whose workspace is closed is told to stop with, as the CLI was run. */
  const closedLines = (position: string): string =>
    [
      `Politburo: this session must stop (workspace_closed): the server's owner closed the workspace of position ${nameOf(position)}, so no session works in it until they open it again.`,
      `Stop working as position ${nameOf(position)} while it is closed: send and ack nothing more as it, do not arm its listener, and do not run its commands again. The closing itself takes nothing away. A person will say when it is open again: then run \`${CLI} join --again --position ${position}\`, which takes the position back as this session.`,
      "",
    ].join("\n");

  it("comes back as the same session once open, from the listener's stop to the first message read", async () => {
    const { world, lead, open } = await closedWorkspace();
    const before = stateOf(lead);

    const heard = await cli(["listen", "--position", lead]);
    expect([heard.exit, heard.stdout]).toEqual([EXIT.stop, ""]);
    expect(heard.stderr).toBe(
      `1970-01-01T00:00:10Z politburo: after 0 s, this session must stop (workspace_closed): ${REFUSAL_SENTENCES.workspace_closed.replace("`politburo ", `\`${CLI} `)}\n`,
    );
    expect(existsSync(stopFile(lead))).toBe(true);

    const whileClosed = await cli(["join", "--again", "--position", lead]);
    expect([whileClosed.exit, whileClosed.stdout, whileClosed.stderr]).toEqual([EXIT.ok, closedLines(lead), ""]);
    expect(existsSync(stopFile(lead))).toBe(true);

    await open();
    const sent = await world.post(
      "send",
      {
        commandId: commandId("send"),
        topology: "build",
        to: { kind: "position", position: lead },
        kind: "direct",
        body: "Open again.",
      },
      ADA,
    );
    expect(sent.status).toBe(200);
    // After the claim the invite's join printed has lapsed, since no hook ran here to bind with it.
    const again = await cli(["join", "--again", "--position", lead], { now: claimLapsed(1) });

    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    expect(existsSync(stopFile(lead))).toBe(false);
    expect(withoutClaim(again.stdout)).toContain(standingInstructions(CLI, lead));
    // The same session, with its token: nothing was redeemed again.
    expect(stateOf(lead)).toMatchObject({
      generation: before.generation,
      sessionToken: before.sessionToken,
      cursor: before.cursor,
    });
    const inbox = await cli(["inbox", "--position", lead]);
    expect([inbox.exit, inbox.stderr]).toEqual([EXIT.ok, ""]);
    const [delivery] = inbox.stdout.split(" ");
    if (delivery === undefined) throw new Error("No delivery listed");
    const read = await cli(["read", delivery, "--ack", "--position", lead]);
    expect([read.exit, read.stderr]).toEqual([EXIT.ok, ""]);
    expect(read.stdout).toContain("Open again.");
  });

  it("keeps the stop and says the call's failure when the server cannot be asked", async () => {
    const { lead, open } = await closedWorkspace();
    expect((await cli(["listen", "--position", lead])).exit).toBe(EXIT.stop);
    await open();
    interceptions.push((seen) => (seen.path.endsWith("/v1/heartbeat") ? { kind: "lose" } : undefined));

    const again = await cli(["join", "--again", "--position", lead]);

    expect(again.exit).toBe(EXIT.fault);
    expect(again.stdout).toBe("");
    expect(existsSync(stopFile(lead))).toBe(true);
  });

  it("keeps the later session's stop, and binds nothing, when one holds the position by the opening", async () => {
    const { lead, invite, open } = await closedWorkspace();
    expect((await cli(["listen", "--position", lead])).exit).toBe(EXIT.stop);
    await open();
    const other = join(root, "other-home");
    const joined = await cli(["join", await invite("payments/lead")], { env: { POLITBURO_HOME: other } });
    expect(joined.exit).toBe(EXIT.ok);

    const again = await cli(["join", "--again", "--position", lead]);

    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    expect(again.stdout).toContain("Politburo: this session was replaced (session_replaced)");
    expect(JSON.parse(readFileSync(stopFile(lead), "utf8"))).toMatchObject({ code: "session_replaced" });
  });

  // Root writes through any mode, so only a run that is not root can see the folder refuse.
  it.skipIf(process.getuid?.() === 0)(
    "ends with 4 and keeps the stop when the closing's stop cannot be taken away (the second review of PR #468)",
    async () => {
      const { lead, open } = await closedWorkspace();
      expect((await cli(["listen", "--position", lead])).exit).toBe(EXIT.stop);
      await open();
      const folder = join(home, "sessions", "acme");
      chmodSync(folder, 0o555);
      let again: Awaited<ReturnType<typeof cli>>;
      try {
        again = await cli(["join", "--again", "--position", lead]);
      } finally {
        chmodSync(folder, 0o755);
      }

      expect([again.exit, again.stdout]).toEqual([EXIT.fault, ""]);
      expect(again.stderr).toBe(
        `politburo: the workspace is open again, but the stop kept for its closing could not be taken away from ${stopFile(lead)} (EACCES), so it is still kept and this session's hooks still say the workspace is closed: remove it and run this again.\n`,
      );
      expect(existsSync(stopFile(lead))).toBe(true);
    },
  );

  it("says the stop the server gave, not the file's, when that stop cannot be kept (the second review of PR #468)", async () => {
    const { lead, invite, open } = await closedWorkspace();
    expect((await cli(["listen", "--position", lead])).exit).toBe(EXIT.stop);
    await open();
    expect(
      (await cli(["join", await invite("payments/lead")], { env: { POLITBURO_HOME: join(root, "other-home") } })).exit,
    ).toBe(EXIT.ok);
    // While the heartbeat is out, a folder takes the stop file's place, so the stop it answers cannot be kept there.
    interceptions.push((seen) => {
      if (seen.path.endsWith("/v1/heartbeat")) {
        rmSync(stopFile(lead));
        mkdirSync(join(stopFile(lead), "inside"), { recursive: true });
      }
      return undefined;
    });

    const again = await cli(["join", "--again", "--position", lead]);

    expect(again.exit).toBe(EXIT.ok);
    expect(again.stdout).toContain("Politburo: this session was replaced (session_replaced)");
    expect(again.stdout).not.toContain("this session joined workspace");
    expect(again.stderr).toMatch(
      /^politburo: the stop could not be kept for the next hook \((EISDIR|ENOTEMPTY|EEXIST)\)\.\n$/,
    );
  });
});
