import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  issuedRoleInviteAnswer,
  reportedInAnswer,
  Secret,
  topologyName,
} from "@politburo/core";
import { giveDrain } from "@politburo/core/test-support/draining-session";
import {
  hostileAnswers,
  type Interception,
  type LoopbackServer,
  loopbackServer,
  type Tampered,
} from "@politburo/core/test-support/http-server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { workspaceId } from "../configuration/configuration.ts";
import { EXIT } from "../exit-code/exit-code.ts";
import { hookNames } from "../hook/hook.ts";
import { inviteText } from "../invite/invite.ts";
import type { Io } from "../io/io.ts";
import { thisMachine } from "../machine/machine.ts";
import { run, serverCommandNames, takesOption } from "../run/run.ts";

// Given a server whose every answer carries text a terminal would act on, in
// every string its schema reads with it there, when any command that calls the
// server, or any hook, prints what it was given, then none of that text reaches
// either stream as it is (#130). The owners' rule names one function for all
// such text, `visible`; this test is what holds every command to it. It walks
// the commands from `COMMANDS` and the hooks from their table, so a command or
// hook added later fails here until it has a scenario.

/** The characters the rule escapes, one of each kind, at the end of every string an answer's schema still reads. */
const HOSTILE = "\u001b]0;x\u0007\u009b2J\u007f\u2028\u2029\u202e\u2066\u{e0041}\u200b\ufe00";
const RAW = [
  "\u001b",
  "\u0007",
  "\u009b",
  "\u007f",
  "\u2028",
  "\u2029",
  "\u202e",
  "\u2066",
  "\u{e0041}",
  "\u200b",
  "\ufe00",
];

const ADA_TOKEN = "ada-owner-token-for-tests-only-5e1b7c3d9f";
const TEAM = { topology: "build", teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } };
const NOW = Date.UTC(2026, 11, 26, 9, 0, 0);

/**
 * A standing invite's answers, in the shapes #490's routes give, so the walk
 * reaches every string `standing-invites` prints without issuing one first.
 */
const STANDING_ANSWERS: { readonly [operation: string]: Tampered } = {
  list_standing_invites: {
    status: 200,
    body: {
      result: {
        invites: [
          {
            id: "inv-1",
            topology: "build",
            covers: {
              kind: "role",
              team: "payments",
              role: "worker",
              positions: ["p-1"],
              seats: 1,
              direct: "not_allowed",
            },
            issuedAt: NOW,
            issuedBy: "ada",
            expiresAt: NOW,
            joins: 1,
            lastJoinedAt: NOW,
            replaced: { at: NOW, by: "inv-2" },
            refused: "direct_not_allowed",
          },
        ],
        next: 1,
        more: false,
      },
    },
  },
  revoke_standing_invite: { status: 200, body: { result: { invite: "inv-1" } } },
};

let server: LoopbackServer;
let root: string;
let tampering: ((operation: string, answer: Tampered) => Tampered) | undefined;
let ids = 0;
let webCalls = 0;
let webRefusal = false;

beforeEach(async () => {
  tampering = undefined;
  server = await loopbackServer({
    now: () => NOW,
    tamper: (operation, answer) => (tampering === undefined ? answer : tampering(operation, answer)),
    intercept: (seen) => deploymentAnswer(seen.path),
  });
  server.world("acme").host.identity.signIn(ADA_TOKEN, "ada");
  root = mkdtempSync(join(tmpdir(), "politburo-server-text-"));
});
afterEach(async () => {
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

type Ran = { readonly exit: number; readonly stdout: string; readonly stderr: string };

/**
 * The routes no workspace's core serves yet, answered here through the same
 * tampering as a workspace's answers, so the commands that call them are
 * walked as every other command is: the deployment's own, as the host's route
 * answers its owner, and a standing invite's list and revoke, answered with
 * an invite so the walk needs none issued first.
 */
function deploymentAnswer(path: string): Interception | undefined {
  if (path === "/sign-in/link") {
    webCalls++;
    return {
      kind: "answer",
      status: webRefusal ? 401 : 200,
      body: JSON.stringify(webRefusal ? { error: HOSTILE } : { path: `/sign-in?token=${HOSTILE}` }),
    };
  }
  const standing = /^\/w\/acme\/v1\/(?<operation>[a-z_]+)$/.exec(path)?.groups?.operation;
  if (standing !== undefined) {
    const result = STANDING_ANSWERS[standing];
    if (result === undefined) return undefined;
    if (tampering === undefined) return { kind: "answer", status: result.status, body: JSON.stringify(result.body) };
    // The core's hostile tamper reads each answer by the core's own schema for its route.
    const answer = tampering(standing, result);
    return { kind: "answer", status: answer.status, body: JSON.stringify(answer.body) };
  }
  const operation = /^\/d\/v1\/(?<operation>[a-z_]+)$/.exec(path)?.groups?.operation;
  if (operation !== "list_people") return undefined;
  const plain: Tampered = {
    status: 200,
    body: {
      result: {
        people: [{ person: "p-00000000-0000-4000-8000-000000000001", name: "Bea", removed: false }],
        workspaces: [
          {
            workspace: "bea-work",
            maker: "p-00000000-0000-4000-8000-000000000001",
            opened: true,
            usage: { positionsHeard: 1, writtenInDay: 3 },
          },
        ],
      },
    },
  };
  const answer = tampering === undefined ? plain : tampering(operation, plain);
  return { kind: "answer", status: answer.status, body: JSON.stringify(answer.body) };
}

async function cli(
  home: string,
  argv: readonly string[],
  given: { readonly env?: Readonly<Record<string, string>> } = {},
): Promise<Ran> {
  let stdout = "";
  let stderr = "";
  const io: Io = {
    argv: asJson ? [...argv, "--json"] : argv,
    env: {
      POLITBURO_URL: server.url,
      POLITBURO_WORKSPACE: "acme",
      POLITBURO_HOME: home,
      POLITBURO_TOPOLOGY: "build",
      ...given.env,
    },
    stdinIsTerminal: false,
    stdin: () => Promise.resolve(new Uint8Array()),
    stdout: (text) => {
      stdout += text;
    },
    print: (text) => {
      stdout += text;
      return Promise.resolve("written");
    },
    stderr: (text) => {
      stderr += text;
    },
    home: join(root, "user-home"),
    cwd: join(root, "user-home"),
    sleep: () => Promise.resolve(),
    now: () => NOW,
    interrupt: new AbortController().signal,
    cli: "politburo",
    machine: thisMachine(),
    startDetached: () => "not_started",
    newCommandId: () => {
      ids += 1;
      return `command-${ids}`;
    },
  };
  const exit = await run(io, "0.0.0-test");
  return { exit, stdout, stderr };
}

const asAda = (argv: readonly string[]): Promise<Ran> =>
  cli(join(root, "ada"), argv, { env: { POLITBURO_OWNER_TOKEN: ADA_TOKEN } });

/** What a scenario ran under hostile answers, and how many strings took the text. */
type Seen = { readonly ran: Ran; readonly tainted: number };

/** Runs `step` with every answer the server writes carrying the hostile text. */
async function hostileWhile(step: () => Promise<Ran>, ...leave: readonly string[]): Promise<Seen> {
  const answers = hostileAnswers(HOSTILE, leave);
  tampering = answers.tamper;
  try {
    const ran = await step();
    return { ran, tainted: answers.tainted() };
  } finally {
    tampering = undefined;
  }
}

/** Whether the command under test is given `--json`, which every command that calls the server takes but `join`. */
let asJson = false;

/** Runs `step` as `hostileWhile` does, with `--json` added to the command under test. */
async function hostileAsJsonWhile(step: () => Promise<Ran>, ...leave: readonly string[]): Promise<Seen> {
  asJson = true;
  try {
    return await hostileWhile(step, ...leave);
  } finally {
    asJson = false;
  }
}

/**
 * Runs `step` with every call it makes refused as a request the server could
 * not read, with the hostile text in the refusal's path, as any route may
 * answer whatever it was sent. Counts the calls refused.
 */
async function refusedWhile(step: () => Promise<Ran>): Promise<Seen> {
  let refused = 0;
  tampering = () => {
    refused += 1;
    return { status: 400, body: { error: { code: "request_invalid", path: [`commandId${HOSTILE}`, 0] } } };
  };
  try {
    return { ran: await step(), tainted: refused };
  } finally {
    tampering = undefined;
  }
}

function resultOf(answer: { readonly status: number; readonly body: unknown }): unknown {
  const body = answer.body;
  if (answer.status !== 200 || typeof body !== "object" || body === null || !("result" in body)) {
    throw new Error(`Expected a result, got ${answer.status} ${JSON.stringify(body)}`);
  }
  return body.result;
}

type Session = { readonly position: string; readonly home: string };
type World = { readonly lead: Session; readonly worker: Session };

const asSession = (session: Session, argv: readonly string[]): Promise<Ran> =>
  cli(session.home, [...argv, "--position", session.position]);

/** `build` applied by Ada, with the CLI enrolled to each of its positions, as plain answers. */
async function enrolled(): Promise<World> {
  const world = server.world("acme");
  const applied = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: "apply", topology: "build", baseVersion: 0, document: TEAM },
        { person: ADA_TOKEN, now: NOW },
      ),
    ),
  );
  const enrol = async (key: string): Promise<Session> => {
    const position = applied.positions.find((each) => each.key === key)?.id;
    if (position === undefined) throw new Error(`No position ${key}`);
    const home = join(root, key.replace("payments/", ""));
    const issued = await codeFor(position, `issue-${key.replace("payments/", "")}`);
    const ran = await cli(home, ["enrol"], { env: { POLITBURO_ENROLMENT_CODE: issued } });
    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    return { position, home };
  };
  return { lead: await enrol("payments/lead"), worker: await enrol("payments/worker") };
}

async function codeFor(position: string, commandId: string): Promise<string> {
  return issuedEnrolmentCodeAnswer.parse(
    resultOf(
      await server
        .world("acme")
        .post("issue_enrolment_code", { commandId, topology: "build", position }, { person: ADA_TOKEN, now: NOW }),
    ),
  ).code;
}

/** Sends a message from the lead to the worker, as plain answers, and gives the worker's delivery. */
async function mailToWorker(world: World): Promise<string> {
  const sent = await asSession(world.lead, ["send", "--to", "payments/worker", "--body", "Take issue 12."]);
  expect(sent.exit).toBe(EXIT.ok);
  const listed = await asSession(world.worker, ["inbox"]);
  const delivery = /^(\S+) /.exec(listed.stdout)?.[1];
  if (delivery === undefined) throw new Error(`The worker lists no mail: ${listed.stdout}`);
  return delivery;
}

/** The worker's position draining, its session's mail returned once it hands over, as plain answers. */
async function drained(world: World): Promise<void> {
  await giveDrain(
    server.world("acme"),
    { lead: world.lead.position, worker: world.worker.position, generation: 1 },
    NOW,
  );
}

const BIGGER = {
  topology: "build",
  teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" }, reviewer: { role: "worker" } } },
};

function topologyFile(): string {
  const path = join(root, "build.json");
  writeFileSync(path, JSON.stringify(BIGGER));
  return path;
}

/**
 * How a scenario's command is answered. `leave` names the places, by their keys
 * joined with dots, whose strings a hostile answer leaves plain, where the
 * command must keep what they name, an id or a token, to print the rest at all.
 */
type Under = (step: () => Promise<Ran>, ...leave: readonly string[]) => Promise<Seen>;

/**
 * What a report-in's answer names for the CLI to keep and checks by its shape:
 * the position and its charters' topology. A charter's own text takes the
 * hostile text. The two tokens need no entry, since their schemas refuse the
 * hostile text and `hostileAnswer` puts back any string a schema refuses so.
 */
const KEPT_BY_REPORT_IN = ["position", "charters.topology"];

/**
 * One scenario for each command that calls the server and each hook, each
 * running the command under hostile answers once a world is set up with plain
 * ones. Each runs once, with no word of whether its output is a terminal:
 * `Io` gives a command no way to tell, so none can print differently to a pipe,
 * where an agent reads (#425), and a test below holds the CLI's source to that.
 */
/** What an owner's command that names a position by its key finds it by in the position list. */
const FOUND_BY_KEY = ["positions.key", "positions.id"];

const SCENARIOS: { readonly [name: string]: (under: Under) => Promise<Seen> } = {
  web: async (under) => {
    webCalls = 0;
    webRefusal = under === refusedWhile;
    const ran = await asAda(["web"]);
    expect(ran.exit).toBe(webRefusal ? EXIT.refused : EXIT.fault);
    return { ran, tainted: webCalls };
  },
  join: async (under) => {
    await enrolled();
    // A second worker's position, which the role invite can take.
    resultOf(
      await server
        .world("acme")
        .post(
          "apply_topology",
          { commandId: "apply-bigger", topology: "build", baseVersion: 1, document: BIGGER },
          { person: ADA_TOKEN, now: NOW },
        ),
    );
    const issued = issuedRoleInviteAnswer.parse(
      resultOf(
        await server
          .world("acme")
          .post(
            "issue_role_invite",
            { commandId: "invite", topology: "build", team: "payments", role: "worker", uses: 1 },
            { person: ADA_TOKEN, now: NOW },
          ),
      ),
    );
    const workspace = workspaceId("acme");
    const topology = topologyName("build");
    if (!workspace.ok || !topology.ok) throw new Error("A test's names are valid");
    const invite = inviteText({
      server: { base: server.url, workspace: workspace.value },
      topology: topology.value,
      code: new Secret(issued.code),
    }).reveal();
    return under(() => cli(join(root, "joined"), ["join", invite]), ...KEPT_BY_REPORT_IN);
  },
  enrol: async (under) => {
    const world = await enrolled();
    const code = await codeFor(world.worker.position, "issue-again");
    return under(
      () => cli(join(root, "again"), ["enrol"], { env: { POLITBURO_ENROLMENT_CODE: code } }),
      ...KEPT_BY_REPORT_IN,
    );
  },
  send: async (under) => {
    const world = await enrolled();
    return under(() =>
      asSession(world.worker, ["send", "--to", world.lead.position, "--kind", "inform", "--body", "Done."]),
    );
  },
  inbox: async (under) => {
    const world = await enrolled();
    await mailToWorker(world);
    return under(() => asSession(world.worker, ["inbox", "--all"]));
  },
  read: async (under) => {
    const world = await enrolled();
    const delivery = await mailToWorker(world);
    return under(() => asSession(world.worker, ["read", delivery, "--ack"]));
  },
  "fetch-return": async (under) => {
    const world = await enrolled();
    await mailToWorker(world);
    await drained(world);
    expect((await asSession(world.worker, ["hand-over"])).exit).toBe(EXIT.ok);
    const listed = await asSession(world.lead, ["inbox"]);
    const returned = /^(\S+) .* returned$/m.exec(listed.stdout)?.[1];
    if (returned === undefined) throw new Error(`The lead lists no return: ${listed.stdout}`);
    return under(() => asSession(world.lead, ["fetch-return", returned]));
  },
  sent: async (under) => {
    const world = await enrolled();
    await mailToWorker(world);
    return under(() => asSession(world.lead, ["sent"]));
  },
  ack: async (under) => {
    const world = await enrolled();
    const delivery = await mailToWorker(world);
    expect((await asSession(world.worker, ["ack", delivery])).exit).toBe(EXIT.ok);
    return under(() => asSession(world.worker, ["ack", delivery, "--done"]));
  },
  listen: async (under) => {
    const world = await enrolled();
    await mailToWorker(world);
    return under(() => asSession(world.worker, ["listen", "--once"]));
  },
  apply: async (under) => {
    await enrolled();
    const file = topologyFile();
    return under(() => asAda(["apply", file, "--base-version", "1"]));
  },
  topology: async (under) => {
    await enrolled();
    return under(() => asAda(["topology", "export", "--topology", "build"]));
  },
  plan: async (under) => {
    await enrolled();
    const file = topologyFile();
    return under(() => asAda(["plan", file]));
  },
  "issue-code": async (under) => {
    await enrolled();
    // It also checks the answer names the position it asked for, and puts the code in an invite.
    return under(() => asAda(["issue-code", "payments/worker"]), ...FOUND_BY_KEY, "position", "code");
  },
  "bind-role": async (under) => {
    await enrolled();
    return under(() => asAda(["bind-role", "--person", "bea"]));
  },
  "unbind-role": async (under) => {
    await enrolled();
    expect((await asAda(["bind-role", "--person", "bea"])).exit).toBe(EXIT.ok);
    return under(() => asAda(["unbind-role", "--person", "bea"]));
  },
  heartbeat: async (under) => {
    const world = await enrolled();
    return under(() => asSession(world.worker, ["heartbeat"]));
  },
  "fetch-charter": async (under) => {
    const world = await enrolled();
    return under(() => asSession(world.worker, ["fetch-charter"]));
  },
  positions: async (under) => {
    const world = await enrolled();
    return under(() => asSession(world.worker, ["positions"]));
  },
  "hand-over": async (under) => {
    const world = await enrolled();
    await mailToWorker(world);
    await drained(world);
    return under(() => asSession(world.worker, ["hand-over"]));
  },
  "end-session": async (under) => {
    const world = server.world("acme");
    const topology = "build";
    const owner = { person: ADA_TOKEN, now: NOW };
    const document = { topology, teams: { payments: { pool: { role: "worker", up_to: 1 } } } };
    resultOf(await world.post("apply_topology", { commandId: "apply", topology, baseVersion: 0, document }, owner));
    const { code } = issuedRoleInviteAnswer.parse(
      resultOf(await world.post("issue_role_invite", { commandId: "issue", topology, group: "payments/pool" }, owner)),
    );
    const { key } = reportedInAnswer.parse(
      resultOf(await world.post("report_in", { commandId: "join", code }, { now: NOW })),
    );
    return under(() => asAda(["end-session", key]), ...FOUND_BY_KEY);
  },
  "end-drain": async (under) => {
    const world = await enrolled();
    await drained(world);
    return under(() => asAda(["end-drain", "--position", "payments/worker"]), ...FOUND_BY_KEY);
  },
  "standing-invites": (under) => under(() => asAda(["standing-invites"])),
  "revoke-invite": (under) => under(() => asAda(["revoke-invite", "inv-1"])),
  // The list prints the most of the deployment's text; add's one line of it, the name, is walked in its own tests.
  person: (under) => under(() => asAda(["person", "list"])),
  // Close lists the positions it stops, from the server's words, before it closes.
  workspace: async (under) => {
    await enrolled();
    server.world("acme").host.identity.ownDeployment(ADA_TOKEN);
    return under(() => asAda(["workspace", "close", "--yes"]));
  },
};

/** A hook calls nothing, so its scenario keeps what a command took under hostile answers, then runs the hook on it. */
const HOOK_SCENARIOS: { readonly [name: string]: () => Promise<Seen> } = Object.fromEntries(
  ["session-start", "tool-use", "prompt-submit", "stop"].map((name) => [
    name,
    async (): Promise<Seen> => {
      const world = await enrolled();
      const fetched = await hostileWhile(() => asSession(world.worker, ["fetch-charter"]));
      const ran = await cli(world.worker.home, ["hook", name], { env: { POLITBURO_POSITION: world.worker.position } });
      return { ran, tainted: fetched.tainted };
    },
  ]),
);

/**
 * The commands that call nothing but print what an earlier command kept of a
 * server's answers: the charter, and the position's key, team and role. Each
 * runs on what `fetch-charter` and `enrol` kept under hostile answers, plainly
 * and with `--json`.
 */
const KEPT_SCENARIOS: { readonly [name: string]: (json: boolean) => Promise<Seen> } = Object.fromEntries(
  ["charter", "status"].map((name) => [
    name,
    async (json: boolean): Promise<Seen> => {
      const world = await enrolled();
      const home = join(root, "kept");
      const code = await codeFor(world.worker.position, "issue-kept");
      const enrolledHere = await hostileWhile(
        () => cli(home, ["enrol"], { env: { POLITBURO_ENROLMENT_CODE: code } }),
        ...KEPT_BY_REPORT_IN,
      );
      const env = { POLITBURO_POSITION: world.worker.position };
      const ran = await cli(home, json ? [name, "--json"] : [name], { env });
      return { ran, tainted: enrolledHere.tainted };
    },
  ]),
);

/** How the right-to-left override in the hostile text is written once escaped, in a line and in JSON alike. */
const SHOWN = "\\u202e";

/** Raw hostile characters in what a command wrote, by stream. */
function rawIn(ran: Ran): readonly string[] {
  return (["stdout", "stderr"] as const).flatMap((stream) =>
    RAW.filter((each) => ran[stream].includes(each)).map(
      (each) => `${stream}: U+${(each.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`,
    ),
  );
}

/**
 * The commands whose answers hold no string, so a hostile answer has nothing
 * to carry; their refusals are walked with the rest below.
 */
const NO_TEXT_ANSWERED: { readonly [name: string]: string } = {
  topology: "The document schema restricts every string to a name, path, grant or limit value.",
  ack: "An ack's answer is an empty result.",
  heartbeat: "A heartbeat's answer is an empty result; whether the charter changed comes in a header.",
  "hand-over": "A hand-over's answer is the version its position retired at, a number.",
};

/**
 * The commands whose lines name only what they were asked for and values a
 * schema reads by their shape, so they print none of an answer's text; their
 * `--json` forms print the answer and are held to showing it.
 */
const PRINTS_NO_TEXT_PLAINLY: { readonly [name: string]: string } = {
  web: "A malformed link is rejected without printing any server text.",
  "issue-code":
    "Its prompt names the position by the key it was asked for and the id the list gave, and carries the code, which the invite checks.",
};

/** The hooks that print none of a server's text, each with its reason; every other hook is held to showing it. */
const HOOKS_PRINTING_NO_TEXT: { readonly [name: string]: string } = {
  "tool-use":
    "It prints no charter: its lines tell a stop kept beside the state or a line its listener kept, which a fetched charter does not reach, and each goes through visibleLine.",
  "prompt-submit": "It prints one short line of its own, that a session's listener stopped, and no charter.",
  stop: "It prints no charter, only its one answer of its own when it holds a turn, which needs a session bound by the tool-use hook and so is not reached here; that answer names the position by its key through positionName, which passes the key through visibleLine.",
};

function scenarioFor(name: string): (under: Under) => Promise<Seen> {
  const scenario = Object.hasOwn(SCENARIOS, name) ? SCENARIOS[name] : undefined;
  if (scenario === undefined) throw new Error(`No scenario for ${name}: add one to SCENARIOS`);
  return scenario;
}

describe("text a server gave", () => {
  it("shows the server's role in a group invite without terminal controls", async () => {
    const document = { topology: "build", teams: { payments: { builders: { role: "worker", up_to: 2 } } } };
    resultOf(
      await server
        .world("acme")
        .post(
          "apply_topology",
          { commandId: "apply", topology: "build", baseVersion: 0, document },
          { person: ADA_TOKEN, now: NOW },
        ),
    );
    const { ran } = await hostileWhile(
      () => asAda(["issue-code", "--group", "payments/builders"]),
      "topology",
      "group",
      "code",
    );
    expect(ran.exit).toBe(EXIT.ok);
    expect(ran.stdout).toContain("in the role of worker");
    expect(rawIn(ran)).toEqual([]);
    expect(ran.stdout).toContain(SHOWN);
  });

  it.each(serverCommandNames())("is printed by %s with no character the rule escapes", async (name) => {
    const seen = await scenarioFor(name)(hostileWhile);
    const answered = `${name} was answered: ${JSON.stringify(seen.ran)}`;
    if (Object.hasOwn(NO_TEXT_ANSWERED, name)) expect(seen.tainted, answered).toBe(0);
    else expect(seen.tainted, answered).toBeGreaterThan(0);
    expect(rawIn(seen.ran), answered).toEqual([]);
    // A command that refused the answer, or printed nothing of it, would pass the check above for nothing.
    if (!Object.hasOwn(NO_TEXT_ANSWERED, name) && !Object.hasOwn(PRINTS_NO_TEXT_PLAINLY, name))
      expect(`${seen.ran.stdout}${seen.ran.stderr}`, answered).toContain(SHOWN);
  });

  it.each(serverCommandNames().filter((name) => takesOption(name, "json")))(
    "is printed by %s --json with no character the rule escapes",
    async (name) => {
      const seen = await scenarioFor(name)(hostileAsJsonWhile);
      const answered = `${name} --json was answered: ${JSON.stringify(seen.ran)}`;
      if (Object.hasOwn(NO_TEXT_ANSWERED, name)) expect(seen.tainted, answered).toBe(0);
      else expect(seen.tainted, answered).toBeGreaterThan(0);
      expect(rawIn(seen.ran), answered).toEqual([]);
      if (!Object.hasOwn(NO_TEXT_ANSWERED, name))
        expect(`${seen.ran.stdout}${seen.ran.stderr}`, answered).toContain(SHOWN);
    },
  );

  it.each(serverCommandNames())("is printed from a refusal by %s with no character the rule escapes", async (name) => {
    const seen = await scenarioFor(name)(refusedWhile);
    const answered = `${name} was refused: ${JSON.stringify(seen.ran)}`;
    expect(seen.tainted, answered).toBeGreaterThan(0);
    expect(seen.ran.exit, answered).not.toBe(EXIT.ok);
    expect(rawIn(seen.ran), answered).toEqual([]);
  });

  it.each(hookNames())("is printed by hook %s with no character the rule escapes", async (name) => {
    const scenario = Object.hasOwn(HOOK_SCENARIOS, name) ? HOOK_SCENARIOS[name] : undefined;
    if (scenario === undefined) throw new Error(`No scenario for hook ${name}: add one to HOOK_SCENARIOS`);
    const seen = await scenario();
    const printed = `hook ${name} printed: ${JSON.stringify(seen.ran)}`;
    expect(seen.tainted, "the hook was given hostile text").toBeGreaterThan(0);
    expect(rawIn(seen.ran), printed).toEqual([]);
    // A hook that printed none of the charter would pass the check above for nothing.
    if (!Object.hasOwn(HOOKS_PRINTING_NO_TEXT, name))
      expect(`${seen.ran.stdout}${seen.ran.stderr}`, printed).toContain(SHOWN);
  });

  it.each(Object.keys(KEPT_SCENARIOS).flatMap((name) => [[name, false] as const, [name, true] as const]))(
    "is printed from what was kept by %s (--json %s) with no character the rule escapes",
    async (name, json) => {
      const scenario = Object.hasOwn(KEPT_SCENARIOS, name) ? KEPT_SCENARIOS[name] : undefined;
      if (scenario === undefined) throw new Error(`No scenario for ${name}`);
      const seen = await scenario(json);
      const printed = `${name} printed: ${JSON.stringify(seen.ran)}`;
      expect(seen.tainted, "the kept answer was given hostile text").toBeGreaterThan(0);
      expect(seen.ran.exit, printed).toBe(EXIT.ok);
      expect(rawIn(seen.ran), printed).toEqual([]);
      expect(`${seen.ran.stdout}${seen.ran.stderr}`, printed).toContain(SHOWN);
    },
  );

  it("has a scenario only for commands that call the server, and for hooks", () => {
    expect(Object.keys(SCENARIOS).sort()).toEqual([...serverCommandNames()].sort());
    expect(Object.keys(HOOK_SCENARIOS).sort()).toEqual([...hookNames()].sort());
    for (const name of Object.keys(NO_TEXT_ANSWERED)) expect(serverCommandNames()).toContain(name);
    for (const name of Object.keys(PRINTS_NO_TEXT_PLAINLY)) expect(serverCommandNames()).toContain(name);
    for (const name of Object.keys(KEPT_SCENARIOS)) expect(serverCommandNames()).not.toContain(name);
    for (const name of Object.keys(HOOKS_PRINTING_NO_TEXT)) expect(hookNames()).toContain(name);
  });
});

// The walk above runs each command once, with no word of whether its output is
// a terminal, and that is enough only while no command can tell: a command that
// printed one way to a terminal and another to a pipe would be walked down one
// branch alone, as `read` and `fetch-return` were until #425, when an agent,
// whose output is a pipe, was given a body's hidden characters raw. `Io` gives
// a command no such word, so the entry point alone reads a stream's `isTTY`,
// and only standard input's, to tell a person typing from a pipe, and standard
// error's, to tell whether a question asked there can be seen.
describe("one run of each command covers every output (#425)", () => {
  const SOURCE = join(import.meta.dirname, "..");

  function sources(folder: string): readonly string[] {
    return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) return sources(path);
      return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
    });
  }

  // Standard error's is asked once more, only to decide whether a command may ask a person a question there, which
  // changes whether it asks, never what it prints (the second review of PR #468).
  it("asks whether a stream is a terminal only in the entry point, and only of standard input but for where to ask", () => {
    const asked = sources(SOURCE).flatMap((path) =>
      readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => /isTTY|isatty|hasColors|getWindowSize|columns/.test(line))
        .map((line) => `${path.slice(SOURCE.length + 1)}: ${line.trim()}`),
    );

    expect(asked).toEqual([
      "main.ts: stdinIsTerminal: process.stdin.isTTY === true,",
      "main.ts: ...(process.stderr.isTTY === true",
    ]);
  });
});
