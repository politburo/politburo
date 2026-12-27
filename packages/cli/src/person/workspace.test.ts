import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appliedTopologyAnswer, issuedEnrolmentCodeAnswer, reportedInAnswer } from "@politburo/core";
import {
  type Interception,
  type LoopbackServer,
  loopbackServer,
  type SeenRequest,
} from "@politburo/core/test-support/http-server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT } from "../exit-code/exit-code.ts";
import type { Io } from "../io/io.ts";
import { thisMachine } from "../machine/machine.ts";
import { REFUSAL_SENTENCES, WORKSPACE_SENTENCES } from "../refusal/refusal.ts";
import { run } from "../run/run.ts";
import { when } from "../time-text/time-text.ts";
import { CLOSE_ANSWER, openedText, WORKSPACE_PAGES_MAX } from "./workspace.ts";

// Given a workspace whose topology has a lead with a session reported in and a
// worker with none, when the deployment's owner runs `workspace close` or
// `workspace open`, then close lists first what it will stop and closes only
// on --yes or "yes" at the terminal, and open says it wakes nobody and how a
// stopped session comes back (#455, part 3). The CLI runs in-process against
// the real core over HTTP.

/** The deployment's owner token, signed in as Olu, who owns the deployment. */
const OWNER_TOKEN = "olu-owner-token-for-tests-only-4c9e2a7b1d";
/** Ada's token: she applies the topology, and owns no deployment. */
const ADA_TOKEN = "ada-owner-token-for-tests-only-7f3c9a1e5b";
const ADA = { person: ADA_TOKEN } as const;
/** The world's clock, at which the lead's session reported in, so it reads present. */
const NOW = 10_000;
const TEAM = { topology: "build", teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } };

let server: LoopbackServer;
let root: string;
let interceptions: ((seen: SeenRequest) => Interception | undefined)[];
let lead: { readonly id: string; readonly token: string };
let worker: string;

beforeEach(async () => {
  interceptions = [];
  server = await loopbackServer({
    intercept: (seen) => interceptions.map((intercept) => intercept(seen)).find(Boolean),
  });
  const world = server.world("acme");
  world.host.identity.signIn(ADA_TOKEN, "ada");
  world.host.identity.signIn(OWNER_TOKEN, "olu");
  world.host.identity.ownDeployment(OWNER_TOKEN);
  const applied = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: "apply", topology: "build", baseVersion: 0, document: TEAM },
        ADA,
      ),
    ),
  );
  const idOf = (key: string): string => {
    const found = applied.positions.find((position) => position.key === key);
    if (found === undefined) throw new Error(`No position ${key}`);
    return found.id;
  };
  worker = idOf("payments/worker");
  const issued = issuedEnrolmentCodeAnswer.parse(
    resultOf(
      await world.post(
        "issue_enrolment_code",
        { commandId: "issue", topology: "build", position: idOf("payments/lead") },
        ADA,
      ),
    ),
  );
  const reported = reportedInAnswer.parse(
    resultOf(await world.post("report_in", { commandId: "report", code: issued.code })),
  );
  lead = { id: idOf("payments/lead"), token: reported.token };
  root = mkdtempSync(join(tmpdir(), "politburo-workspace-"));
});
afterEach(async () => {
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

function resultOf(answer: { readonly status: number; readonly body: unknown }): unknown {
  expect(answer.status).toBe(200);
  if (typeof answer.body !== "object" || answer.body === null || !("result" in answer.body)) {
    throw new Error("An answer with no result");
  }
  return answer.body.result;
}

type Ran = {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly asked: readonly string[];
};

type Given = {
  readonly token?: string;
  readonly stdinIsTerminal?: boolean;
  /** What the person types at the question; `undefined` when standard input ends first. Absent: the Io cannot ask. */
  readonly answer?: { readonly typed: string | undefined };
  /** Standard output is closed, so a print is refused with EPIPE. */
  readonly outputClosed?: boolean;
};

let ids = 0;

/** Runs the CLI in-process with the deployment owner's token in the environment unless `given.token` says otherwise. */
async function cli(argv: readonly string[], given: Given = {}): Promise<Ran> {
  let stdout = "";
  let stderr = "";
  const asked: string[] = [];
  const answer = given.answer;
  const io: Io = {
    argv,
    env: {
      POLITBURO_URL: server.url,
      POLITBURO_WORKSPACE: "acme",
      POLITBURO_HOME: join(root, "home"),
      POLITBURO_OWNER_TOKEN: given.token ?? OWNER_TOKEN,
    },
    stdinIsTerminal: given.stdinIsTerminal ?? false,
    stdin: () => Promise.resolve(new Uint8Array()),
    ...(answer === undefined
      ? {}
      : {
          ask: (question: string) => {
            asked.push(question);
            return Promise.resolve(answer.typed);
          },
        }),
    stdout: (text) => {
      stdout += text;
    },
    print: (text) => {
      if (given.outputClosed === true) return Promise.resolve({ unwritten: "EPIPE" });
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
    startDetached: () => {
      throw new Error("Only a hook starts a process of its own");
    },
    newCommandId: () => {
      ids += 1;
      return `command-${ids}`;
    },
  };
  const exit = await run(io, "0.0.0-test");
  return { exit, stdout, stderr, asked };
}

function callsTo(operation: string): number {
  return server.seen.filter((seen) => seen.path === `/w/acme/v1/${operation}`).length;
}

/** Whether the lead's session is refused as closed at its next call. */
async function leadRefusedAsClosed(): Promise<boolean> {
  const answer = await server
    .world("acme")
    .post("heartbeat", { commandId: `beat-${ids++}` }, { authorization: `Bearer ${lead.token}` });
  return JSON.stringify(answer.body).includes('"workspace_closed"');
}

/** What close tells before it asks, for this test's workspace. */
const STOPS = [
  "Closing workspace acme stops every session in it: 2 positions, 1 with a session heard from lately.",
  `  build payments/lead (lead in payments): a session heard from lately, last heard from at ${when(NOW)}`,
  "  build payments/worker (worker in payments): no session",
  "The closing takes nothing away: no binding, code or mail.",
  "",
].join("\n");

const CLOSED = `Closed workspace acme at ${when(NOW)}. Every session in it is refused, and told to stop, at its next call until politburo workspace open opens it again; the closing took nothing away.\n`;

describe("workspace close", () => {
  it("lists what it will stop, then closes with --yes, after which a session is refused", async () => {
    const ran = await cli(["workspace", "close", "--yes"]);

    expect(ran).toEqual({ exit: EXIT.ok, stdout: CLOSED, stderr: STOPS, asked: [] });
    expect(await leadRefusedAsClosed()).toBe(true);
  });

  it("closes when the person types yes at the terminal, asking once", async () => {
    const ran = await cli(["workspace", "close"], { stdinIsTerminal: true, answer: { typed: ` ${CLOSE_ANSWER} ` } });

    expect(ran).toEqual({
      exit: EXIT.ok,
      stdout: CLOSED,
      stderr: STOPS,
      asked: ["Type yes to close workspace acme: "],
    });
    expect(await leadRefusedAsClosed()).toBe(true);
  });

  it.each([
    ["another answer", { typed: "y" }],
    ["standard input ending", { typed: undefined }],
  ])("closes nothing on %s at the terminal", async (_, answer) => {
    const ran = await cli(["workspace", "close"], { stdinIsTerminal: true, answer });

    expect(ran).toEqual({
      exit: EXIT.usage,
      stdout: "",
      stderr: `${STOPS}politburo: Closed nothing: the answer was not yes.\n`,
      asked: ["Type yes to close workspace acme: "],
    });
    expect(callsTo("close_workspace")).toBe(0);
    expect(await leadRefusedAsClosed()).toBe(false);
  });

  it.each([
    ["standard input is no terminal", { stdinIsTerminal: false, answer: { typed: CLOSE_ANSWER } }],
    ["the terminal cannot be asked", { stdinIsTerminal: true }],
  ])("closes nothing without --yes when %s, and says so", async (_, given) => {
    const ran = await cli(["workspace", "close"], given);

    expect(ran).toEqual({
      exit: EXIT.usage,
      stdout: "",
      stderr: `${STOPS}politburo: Closed nothing: there is no terminal to confirm at, so give --yes to close workspace acme.\n`,
      asked: [],
    });
    expect(callsTo("close_workspace")).toBe(0);
    expect(await leadRefusedAsClosed()).toBe(false);
  });

  it("refuses --json without --yes before asking the server anything", async () => {
    const ran = await cli(["workspace", "close", "--json"], { stdinIsTerminal: true, answer: { typed: "yes" } });

    expect(ran.exit).toBe(EXIT.usage);
    expect(JSON.parse(ran.stderr)).toEqual({
      error: { code: "usage", message: "Closed nothing: --json asks no question, so give --yes to close." },
    });
    expect([ran.stdout, ran.asked, server.seen.length]).toEqual(["", [], 0]);
  });

  it("gives the positions it stopped, and when, as JSON with --yes", async () => {
    const ran = await cli(["workspace", "close", "--yes", "--json"]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(JSON.parse(ran.stdout)).toEqual({
      closedAt: NOW,
      positions: [
        expect.objectContaining({ id: lead.id, key: "payments/lead", present: true, lastHeardAt: NOW }),
        expect.objectContaining({ id: worker, key: "payments/worker", present: false }),
      ],
      more: false,
    });
  });

  it("is refused as closed already when run again, and never calls the workspace not open", async () => {
    expect((await cli(["workspace", "close", "--yes"])).exit).toBe(EXIT.ok);

    const again = await cli(["workspace", "close", "--yes"]);

    expect(again.exit).toBe(EXIT.refused);
    expect(again.stderr).toContain(REFUSAL_SENTENCES.workspace_already_closed);
    expect(again.stderr).not.toContain("not open");
  });

  it("is refused for a person who does not own the deployment, and closes nothing", async () => {
    const ran = await cli(["workspace", "close", "--yes"], { token: ADA_TOKEN });

    expect(ran.exit).toBe(EXIT.refused);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toContain(WORKSPACE_SENTENCES.caller_not_allowed);
    expect(ran.stderr).not.toContain("bug");
    expect(await leadRefusedAsClosed()).toBe(false);
  });

  describe("reads at most WORKSPACE_PAGES_MAX pages of positions", () => {
    /** Answers `workspace_positions` itself, one position a page, saying more waits up to page `last`. */
    function pagesUntil(last: number): void {
      interceptions.push((seen) => {
        if (!seen.path.endsWith("/workspace_positions")) return undefined;
        const page = Number(JSON.parse(seen.body).after) + 1;
        return {
          kind: "answer",
          status: 200,
          body: JSON.stringify({
            result: {
              positions: [
                { topology: "build", id: `p-${page}`, key: `t/r-${page}`, team: "t", role: "r", present: false },
              ],
              next: page,
              more: page < last,
            },
          }),
        };
      });
    }

    it("reads all of them, and counts them exactly, at the bound", async () => {
      pagesUntil(WORKSPACE_PAGES_MAX);

      const ran = await cli(["workspace", "close", "--yes"]);

      expect([ran.exit, callsTo("workspace_positions")]).toEqual([EXIT.ok, WORKSPACE_PAGES_MAX]);
      expect(ran.stderr).toContain(`stops every session in it: ${WORKSPACE_PAGES_MAX} positions, 0 with a session`);
      expect(ran.stderr).not.toContain("this list stops short of");
    });

    it("stops one past it, and gives its counts as a least", async () => {
      pagesUntil(WORKSPACE_PAGES_MAX + 1);

      const ran = await cli(["workspace", "close", "--yes"]);

      expect([ran.exit, callsTo("workspace_positions")]).toEqual([EXIT.ok, WORKSPACE_PAGES_MAX]);
      expect(ran.stderr).toContain(
        `stops every session in it: at least ${WORKSPACE_PAGES_MAX} positions, at least 0 with a session`,
      );
      expect(ran.stderr).toContain("  and more, which this list stops short of.\n");
    });
  });
});

describe("workspace open", () => {
  it("opens a closed workspace, and says it wakes nobody and how each CLI's session comes back", async () => {
    expect((await cli(["workspace", "close", "--yes"])).exit).toBe(EXIT.ok);

    const ran = await cli(["workspace", "open"]);

    expect(ran).toEqual({
      exit: EXIT.ok,
      stdout: openedText({ cli: "politburo", workspace: "acme", openedAt: NOW, takeOvers: [] }),
      stderr: "",
      asked: [],
    });
    expect(ran.stdout).toBe(
      [
        `Opened workspace acme at ${when(NOW)}. The opening wakes nobody: run politburo positions --as-person --waiting for each topology to see whose mail waits with no session listening.`,
        "Every topology there has an owner who can sign in.",
        "A session on a CLI later than 0.21.0 comes back as itself, with its mail, when it runs join --again.",
        "A session on 0.21.0 or earlier keeps its stop, so it needs a new code from issue-code for its position, not a role's invite, which finds the position still bound, or binds a free one and leaves the old mail unread.",
        "",
      ].join("\n"),
    );
    expect(await leadRefusedAsClosed()).toBe(false);
  });

  it("gives when it opened as JSON", async () => {
    expect((await cli(["workspace", "close", "--yes"])).exit).toBe(EXIT.ok);

    const ran = await cli(["workspace", "open", "--json"]);

    expect([ran.exit, JSON.parse(ran.stdout), ran.stderr]).toEqual([EXIT.ok, { openedAt: NOW, takeOvers: [] }, ""]);
  });

  it("names each topology the opening gave to the deployment's owner, as no owner of it could sign in", async () => {
    expect((await cli(["workspace", "close", "--yes"])).exit).toBe(EXIT.ok);
    server.world("acme").host.identity.signsIn("ada", "removed");

    const ran = await cli(["workspace", "open"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(ran.stdout).toContain(
      "It made the deployment's owner an owner of these topologies, as no owner of theirs could sign in:\n  topology build: from ada, who is removed\n",
    );
    expect(ran.stdout).not.toContain("Every topology there has an owner who can sign in.");
  });

  it("names them too on an open refused as open already, which still makes them", async () => {
    server.world("acme").host.identity.signsIn("ada", "never_held");

    const ran = await cli(["workspace", "open"]);

    expect(ran.exit).toBe(EXIT.refused);
    expect(ran.stderr).toContain(REFUSAL_SENTENCES.workspace_already_open);
    expect(ran.stderr).toContain("  topology build: from ada, whom the directory never gave\n");
  });

  it("says, on an open refused as open already that made none, that every topology has an owner who can sign in", async () => {
    const ran = await cli(["workspace", "open"]);

    expect(ran.stderr).toContain("Every topology there has an owner who can sign in.\n");
  });

  it("names the takeovers in the JSON error when the answer could not be written, as a takeover is never silent", async () => {
    expect((await cli(["workspace", "close", "--yes"])).exit).toBe(EXIT.ok);
    server.world("acme").host.identity.signsIn("ada", "removed");

    const ran = await cli(["workspace", "open", "--json"], { outputClosed: true });

    expect([ran.exit, JSON.parse(ran.stderr)]).toEqual([
      EXIT.fault,
      {
        error: {
          openedAt: NOW,
          takeOvers: [{ topology: "build", from: "ada", reason: "removed" }],
          code: "output_closed",
          reason: "EPIPE",
        },
      },
    ]);
  });

  it("says, on an open refused as open already by a server that names no takeovers, that it cannot tell whether a role changed", async () => {
    interceptions.push((seen) =>
      seen.path.endsWith("/open_workspace")
        ? { kind: "answer", status: 409, body: JSON.stringify({ error: { code: "workspace_already_open" } }) }
        : undefined,
    );

    const ran = await cli(["workspace", "open"]);

    expect(ran.exit).toBe(EXIT.refused);
    expect(ran.stderr).toContain(REFUSAL_SENTENCES.workspace_already_open);
    expect(ran.stderr).toContain("This server does not say whether the opening changed a role.\n");
    expect(ran.stderr).not.toContain("Every topology there has an owner who can sign in.");
  });

  it("says it cannot tell whether a role changed when the server names no takeovers", () => {
    expect(openedText({ cli: "politburo", workspace: "acme", openedAt: NOW })).toContain(
      "This server does not say whether the opening changed a role.\n",
    );
  });

  it("tells a person who does not own the deployment that only its owner opens a workspace, and opens nothing", async () => {
    expect((await cli(["workspace", "close", "--yes"])).exit).toBe(EXIT.ok);

    const ran = await cli(["workspace", "open"], { token: ADA_TOKEN });

    expect(ran.exit).toBe(EXIT.refused);
    expect(ran.stderr).toContain(WORKSPACE_SENTENCES.caller_not_allowed);
    expect(ran.stderr).not.toContain("bug");
    expect(await leadRefusedAsClosed()).toBe(true);
  });

  it("is refused as open already on a workspace never closed", async () => {
    const ran = await cli(["workspace", "open"]);

    expect(ran.exit).toBe(EXIT.refused);
    expect(ran.stderr).toContain(REFUSAL_SENTENCES.workspace_already_open);
  });

  it("takes no --yes, since it asks nothing", async () => {
    const ran = await cli(["workspace", "open", "--yes"]);

    expect([ran.exit, server.seen.length]).toEqual([EXIT.usage, 0]);
  });
});

it("asks which of close and open is meant", async () => {
  const ran = await cli(["workspace"]);

  expect(ran).toEqual({
    exit: EXIT.usage,
    stdout: "",
    stderr: "politburo: Name what to do: politburo workspace close, or politburo workspace open.\n",
    asked: [],
  });
});

it("has a sentence for each refusal of the two routes, which never calls a closed workspace not open", () => {
  for (const sentence of [REFUSAL_SENTENCES.workspace_already_closed, REFUSAL_SENTENCES.workspace_already_open]) {
    expect(sentence).not.toContain("not open");
  }
});
