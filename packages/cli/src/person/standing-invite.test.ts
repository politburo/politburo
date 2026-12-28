import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { run } from "../run/run.ts";

// The owner's side of a standing invite (#491), run in-process over real HTTP
// on the loopback. Its routes are #490's, not yet built, so each test answers
// at the boundary with the shape the CLI reads, and reads what it sent.

const TEXT = "pbsi_inv-1.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const DAY = 86_400_000;

let server: LoopbackServer;
let root: string;
let answers: Map<string, { readonly status: number; readonly body: unknown }>;
let commands = 0;

beforeEach(async () => {
  answers = new Map();
  commands = 0;
  server = await loopbackServer({
    intercept: (seen: SeenRequest): Interception | undefined => {
      const operation = seen.path.split("/").at(-1) ?? "";
      const answer = answers.get(operation);
      return answer === undefined
        ? { kind: "answer", status: 404, body: JSON.stringify({ error: { code: "unknown_operation" } }) }
        : { kind: "answer", status: answer.status, body: JSON.stringify(answer.body) };
    },
  });
  root = mkdtempSync(join(tmpdir(), "politburo-standing-invite-"));
});
afterEach(async () => {
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

const issuedFor = (fields: Readonly<Record<string, unknown>>) => ({
  status: 200,
  body: { result: { invite: "inv-1", code: TEXT, topology: "build", expiresAt: 90 * DAY, ...fields } },
});

function sent(operation: string): Record<string, unknown> {
  const seen = server.seen.filter((each) => each.path.endsWith(`/v1/${operation}`)).at(-1);
  if (seen === undefined) throw new Error(`No ${operation} was sent`);
  const value: unknown = JSON.parse(seen.body);
  if (typeof value !== "object" || value === null) throw new Error("A body is an object");
  return Object.fromEntries(Object.entries(value));
}

type Ran = { readonly exit: number; readonly stdout: string; readonly stderr: string };

async function cli(argv: readonly string[]): Promise<Ran> {
  let stdout = "";
  let stderr = "";
  const io: Io = {
    argv,
    env: {
      POLITBURO_HOME: join(root, "home"),
      POLITBURO_URL: server.url,
      POLITBURO_WORKSPACE: "acme",
      POLITBURO_TOPOLOGY: "build",
      POLITBURO_OWNER_TOKEN: "owner-token",
    },
    stdinIsTerminal: true,
    stdin: () => Promise.resolve(new Uint8Array()),
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    print: (text) => {
      io.stdout(text);
      return Promise.resolve("written");
    },
    home: join(root, "user-home"),
    cwd: join(root, "user-home"),
    sleep: () => Promise.resolve(),
    now: () => 10_000,
    interrupt: new AbortController().signal,
    cli: "politburo",
    machine: thisMachine(),
    startDetached: () => "started",
    newCommandId: () => {
      commands += 1;
      return `cli-${commands}`;
    },
  };
  const exit = await run(io, "1.2.3");
  return { exit, stdout, stderr };
}

describe("issue-code --standing", () => {
  it("issues one for a position and prints the four settings and the command that joins, the invite only on its own line", async () => {
    answers.set("issue_standing_invite", issuedFor({ positions: ["p-1"] }));

    const ran = await cli(["issue-code", "--standing", "p-1"]);

    expect(ran.exit, ran.stderr).toBe(EXIT.ok);
    expect(sent("issue_standing_invite")).toEqual({ commandId: "cli-1", topology: "build", position: "p-1" });
    const lines = ran.stdout.split("\n");
    expect(lines).toContain(`POLITBURO_STANDING_INVITE=${TEXT}`);
    expect(lines).toContain(`POLITBURO_URL=${server.url}`);
    expect(lines).toContain("POLITBURO_WORKSPACE=acme");
    expect(lines).toContain("POLITBURO_TOPOLOGY=build");
    expect(lines).toContain("npx -y @politburo/cli@1.2.3 join --standing");
    expect(lines.filter((line) => line.includes(TEXT))).toHaveLength(1);
    expect(ran.stderr).toContain("Standing invite inv-1 expires at 1970-04-01T00:00:00.000Z.");
    expect(ran.stderr).not.toContain(TEXT);
  });

  it("sends a role's seats, its lifetime in days and the invite it replaces", async () => {
    answers.set(
      "issue_standing_invite",
      issuedFor({ positions: ["p-1", "p-2", "p-3"], team: "payments", role: "worker", seats: 2 }),
    );

    const ran = await cli([
      "issue-code",
      "--standing",
      "--team",
      "payments",
      "--role",
      "worker",
      "--seats",
      "2",
      "--days",
      "365",
      "--replaces",
      "inv-0",
    ]);

    expect(ran.exit, ran.stderr).toBe(EXIT.ok);
    expect(sent("issue_standing_invite")).toEqual({
      commandId: "cli-1",
      topology: "build",
      team: "payments",
      role: "worker",
      seats: 2,
      lifetime: 365 * DAY,
      replaces: "inv-0",
    });
    expect(ran.stdout).toContain("the role of worker in team payments, 2 seats among its 3 positions");
  });

  it("sends the owner's word for a role that may direct", async () => {
    answers.set("issue_standing_invite", issuedFor({ positions: ["p-1"] }));

    await cli(["issue-code", "--standing", "p-1", "--allow-direct"]);

    expect(sent("issue_standing_invite")).toEqual({
      commandId: "cli-1",
      topology: "build",
      position: "p-1",
      allowDirect: true,
    });
  });

  it("sends the owner's word for a role that may direct, which holds one seat", async () => {
    answers.set("issue_standing_invite", issuedFor({ positions: ["p-1"], team: "t", role: "r", seats: 1 }));

    const ran = await cli(["issue-code", "--standing", "--team", "t", "--role", "r", "--allow-direct", "--seats", "1"]);

    expect(ran.exit, ran.stderr).toBe(EXIT.ok);
    expect(sent("issue_standing_invite")).toEqual({
      commandId: "cli-1",
      topology: "build",
      team: "t",
      role: "r",
      seats: 1,
      allowDirect: true,
    });
    expect(ran.stdout).toContain("one seat among its one position");
  });

  it("refuses an answer for another number of seats, as a command id reused gives", async () => {
    answers.set("issue_standing_invite", issuedFor({ positions: ["p-1", "p-2"], team: "t", role: "r", seats: 1 }));

    const ran = await cli(["issue-code", "--standing", "--team", "t", "--role", "r", "--seats", "2"]);

    expect(ran.exit).toBe(EXIT.usage);
    expect(ran.stdout + ran.stderr).not.toContain(TEXT);
  });

  it.each([
    ["a line break", "abc\nPOLITBURO_URL=https://elsewhere.example"],
    ["a space", "abc def"],
    ["a control character", "abc\u0007"],
  ])("prints no settings for an invite whose text holds %s, and says to revoke it", async (_, code) => {
    answers.set("issue_standing_invite", issuedFor({ positions: ["p-1"], code }));

    const ran = await cli(["issue-code", "--standing", "p-1"]);

    expect(ran.exit).toBe(EXIT.fault);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toContain("cannot be written as a setting");
    expect(ran.stderr).toContain("revoke-invite inv-1");
  });

  it("prints the answer with the invite under --json, and no settings", async () => {
    answers.set("issue_standing_invite", issuedFor({ positions: ["p-1"] }));

    const ran = await cli(["issue-code", "--standing", "p-1", "--json"]);

    expect(ran.exit, ran.stderr).toBe(EXIT.ok);
    expect(JSON.parse(ran.stdout)).toEqual({
      invite: "inv-1",
      code: TEXT,
      topology: "build",
      positions: ["p-1"],
      expiresAt: 90 * DAY,
    });
    expect(ran.stderr).toBe("");
  });

  it("refuses an answer for other places, as a command id reused gives, and prints no invite", async () => {
    answers.set("issue_standing_invite", issuedFor({ positions: ["p-2"] }));

    const ran = await cli(["issue-code", "--standing", "p-1", "--command-id", "reused"]);

    expect(ran.exit).toBe(EXIT.usage);
    expect(ran.stderr).toContain("issued a standing invite for other places");
    expect(ran.stdout + ran.stderr).not.toContain(TEXT);
  });

  it.each([
    [["issue-code", "p-1", "--seats", "2"], "go with --standing"],
    [["issue-code", "p-1", "--days", "2"], "go with --standing"],
    [["issue-code", "--standing", "--team", "t", "--role", "r", "--uses", "2"], "counts no uses"],
    [["issue-code", "--standing", "p-1", "--seats", "2"], "--seats goes with --team"],
    [["issue-code", "--standing", "--team", "t", "--role", "r", "--seats", "0"], "--seats takes a whole number"],
    [["issue-code", "--standing", "p-1", "--days", "366"], "from 1 to 365"],
    [["issue-code", "--standing", "p-1", "--days", "0"], "from 1 to 365"],
    [["issue-code", "--standing", "p-1", "--replaces", TEXT], "--replaces takes a standing invite's id"],
    [["issue-code", "--standing", "--team", "t", "--role", "r", "--allow-direct", "--seats", "2"], "holds one seat"],
    [["issue-code", "--standing", "--team", "t", "--role", "r"], "takes --seats"],
  ])("refuses %j before any call", async (argv, said) => {
    const ran = await cli(argv);

    expect(ran.exit).toBe(EXIT.usage);
    expect(ran.stderr).toContain(said);
    expect(ran.stderr).not.toContain(TEXT);
    expect(server.seen).toEqual([]);
  });
});

describe("standing-invites", () => {
  it("lists each invite on a line, its state and last use, and never asks for or prints a text", async () => {
    answers.set("list_standing_invites", {
      status: 200,
      body: {
        result: {
          invites: [
            { invite: "inv-1", position: "p-1", positions: ["p-1"], expiresAt: 90 * DAY, lastUsedAt: DAY },
            {
              invite: "inv-2",
              team: "payments",
              role: "lead",
              seats: 1,
              positions: ["p-2"],
              expiresAt: 90 * DAY,
              revokedAt: 2 * DAY,
              replaces: "inv-0",
              refused: "standing_invite_direct_not_allowed",
            },
          ],
        },
      },
    });

    const ran = await cli(["standing-invites"]);

    expect(ran.exit, ran.stderr).toBe(EXIT.ok);
    expect(sent("list_standing_invites")).toEqual({ topology: "build" });
    expect(ran.stdout.split("\n")).toEqual([
      "inv-1  position p-1  positions p-1  expires 1970-04-01T00:00:00.000Z  last used 1970-01-02T00:00:00.000Z",
      "inv-2  role lead in team payments, one seat  positions p-2  revoked 1970-01-03T00:00:00.000Z, admits no one new  never used  replaces inv-0  refused: standing_invite_direct_not_allowed",
      "",
    ]);
  });

  it("says when a topology has none", async () => {
    answers.set("list_standing_invites", { status: 200, body: { result: { invites: [] } } });

    const ran = await cli(["standing-invites"]);

    expect(ran.stdout).toBe("Topology build has no standing invites.\n");
  });

  it("takes no argument", async () => {
    const ran = await cli(["standing-invites", "inv-1"]);

    expect(ran.exit).toBe(EXIT.usage);
    expect(server.seen).toEqual([]);
  });
});

describe("revoke-invite", () => {
  it("revokes the invite named by its id under a new command id", async () => {
    answers.set("revoke_standing_invite", { status: 200, body: { result: { invite: "inv-1", revokedAt: DAY } } });

    const ran = await cli(["revoke-invite", "inv-1"]);

    expect(ran.exit, ran.stderr).toBe(EXIT.ok);
    expect(sent("revoke_standing_invite")).toEqual({ commandId: "cli-1", topology: "build", invite: "inv-1" });
    expect(ran.stdout).toContain("Revoked standing invite inv-1 at 1970-01-02T00:00:00.000Z");
  });

  it("refuses an invite's text in place of its id, without repeating it, before any call", async () => {
    const ran = await cli(["revoke-invite", TEXT]);

    expect(ran.exit).toBe(EXIT.usage);
    expect(ran.stderr).toContain("Give the invite's id");
    expect(ran.stderr).not.toContain("0123456789abcdef");
    expect(server.seen).toEqual([]);
  });

  it("says the server's refusal, its code named", async () => {
    answers.set("revoke_standing_invite", {
      status: 409,
      body: { error: { code: "standing_invite_not_owner" } },
    });

    const ran = await cli(["revoke-invite", "inv-1"]);

    expect(ran.exit).toBe(EXIT.refused);
    expect(ran.stderr).toContain("standing_invite_not_owner");
  });
});
