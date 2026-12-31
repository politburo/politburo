import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type IssuedStandingInviteAnswer,
  issueStandingInviteRequest,
  type ListedStandingInviteAnswer,
  listStandingInvitesRequest,
  revokeStandingInviteRequest,
} from "@politburo/core";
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

// The owner's side of a standing invite (#491), run in-process against the
// core over real HTTP on the loopback, so each command meets #490's routes as
// they are. A test answers at the boundary only with what the core would not
// give for what was asked, such as a text that would break a setting's line or
// a page whose cursor does not move, and each body the CLI sends is read with
// the route's own request schema.

const ADA_TOKEN = "ada-owner-token-for-tests-only-7f3c9a1e5b";
const YAML_TEAM = `topology: build
teams:
  payments:
    lead: { role: lead }
    worker-1: { role: worker }
    worker-2: { role: worker }
`;
const TEXT = "pbsi_inv-1.0123456789abcdef0123456789abcdef0123456789abcdeffedcba9876543210";
const DAY = 86_400_000;

function printsInvitePart({ stdout, stderr }: { readonly stdout: string; readonly stderr: string }): boolean {
  const output = stdout + stderr;
  for (let start = 0; start + 16 <= TEXT.length; start += 1) {
    const part = TEXT.slice(start, start + 16);
    if (output.includes(part)) return true;
  }
  return false;
}

it("detects a partial invite on either output stream", () => {
  for (const part of [TEXT.slice(0, 16), TEXT.slice(14, 34), TEXT.slice(-16)]) {
    expect(printsInvitePart({ stdout: `answer: ${part}\n`, stderr: "" })).toBe(true);
    expect(printsInvitePart({ stdout: "", stderr: `error: ${part}\n` })).toBe(true);
    expect(printsInvitePart({ stdout: part.slice(0, 8), stderr: part.slice(8) })).toBe(true);
  }
});

let server: LoopbackServer;
let root: string;
let answers: Map<string, readonly unknown[]>;
let commands = 0;

beforeEach(async () => {
  answers = new Map();
  commands = 0;
  server = await loopbackServer({
    intercept: (seen: SeenRequest): Interception | undefined => {
      const operation = seen.path.split("/").at(-1) ?? "";
      const [result, ...rest] = answers.get(operation) ?? [];
      if (result === undefined) return undefined;
      answers.set(operation, rest);
      return { kind: "answer", status: 200, body: JSON.stringify({ result }) };
    },
  });
  server.world("acme").host.identity.signIn(ADA_TOKEN, "ada");
  root = mkdtempSync(join(tmpdir(), "politburo-standing-invite-"));
});
afterEach(async () => {
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

/** Answers the next calls to `operation` at the boundary with these results, in turn. */
function answer(operation: string, ...results: readonly unknown[]): void {
  answers.set(operation, results);
}

/** The bodies sent to `operation`, in order. */
function sent(operation: string): readonly unknown[] {
  return server.seen.filter((each) => each.path.endsWith(`/v1/${operation}`)).map((each) => JSON.parse(each.body));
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
      POLITBURO_OWNER_TOKEN: ADA_TOKEN,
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

/** Applies the team as Ada, who so owns topology build, and gives each position's id by key. */
async function applied(): Promise<Readonly<Record<string, string>>> {
  const path = join(root, "team.yaml");
  writeFileSync(path, YAML_TEAM);
  const ran = await cli(["apply", path]);
  expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
  const positions: Record<string, string> = {};
  for (const line of ran.stdout.trimEnd().split("\n").slice(1)) {
    const [id = "", key = ""] = line.split(" ");
    positions[key] = id;
  }
  return positions;
}

/** The invite's id that issue-code's closing line names. */
function issuedId(ran: Ran): string {
  const [, id] = /^Standing invite (\S+) expires at /m.exec(ran.stderr) ?? [];
  if (id === undefined) throw new Error(`No invite in ${ran.stderr}`);
  return id;
}

/** Each body sent to issue_standing_invite, read by the route's own schema. */
function issueBodies(): readonly unknown[] {
  const bodies = sent("issue_standing_invite");
  for (const body of bodies)
    expect(issueStandingInviteRequest.safeParse(body).success, JSON.stringify(body)).toBe(true);
  return bodies;
}

/** An issued invite as the core would not answer it for what was asked, at the boundary. */
function issuedAnswer(fields: Partial<IssuedStandingInviteAnswer>): IssuedStandingInviteAnswer {
  return {
    id: "inv-1",
    topology: "build",
    covers: { kind: "position", position: "p-1", direct: "not_allowed" },
    expiresAt: 90 * DAY,
    code: TEXT,
    ...fields,
  };
}

describe("issue-code --standing", () => {
  it("issues one for a position by its key and prints the four settings and the command that joins, the invite only on its own line", async () => {
    const positions = await applied();

    const ran = await cli(["issue-code", "--standing", "payments/worker-1"]);

    expect(ran.exit, ran.stderr).toBe(EXIT.ok);
    expect(issueBodies()).toEqual([
      { commandId: "cli-1", topology: "build", covers: { kind: "position", position: "payments/worker-1" } },
    ]);
    const lines = ran.stdout.split("\n");
    const settings = lines.filter((line) => line.startsWith("POLITBURO_STANDING_INVITE="));
    expect(settings).toHaveLength(1);
    expect(lines).toContain(`POLITBURO_URL=${server.url}`);
    expect(lines).toContain("POLITBURO_WORKSPACE=acme");
    expect(lines).toContain("POLITBURO_TOPOLOGY=build");
    expect(lines).toContain("npx -y @politburo/cli@1.2.3 join --standing");
    expect(ran.stdout).toContain(
      `position payments/worker-1 (id ${positions["payments/worker-1"]}), of topology build.`,
    );
    const code = settings[0]?.slice("POLITBURO_STANDING_INVITE=".length) ?? "";
    expect(code.length).toBeGreaterThan(16);
    expect(ran.stderr).not.toContain(code);
    expect(ran.stderr).toMatch(/^Standing invite \S+ expires at 1970-04-01T00:00:10\.000Z\./m);
  });

  it("sends a role's seats and a lifetime in days, and says its seats among its positions", async () => {
    await applied();

    const two = await cli(["issue-code", "--standing", "--team", "payments", "--role", "worker", "--seats", "2"]);
    const year = await cli([
      "issue-code",
      "--standing",
      "--team",
      "payments",
      "--role",
      "worker",
      "--seats",
      "1",
      "--days",
      "365",
    ]);

    expect([two.exit, year.exit], two.stderr + year.stderr).toEqual([EXIT.ok, EXIT.ok]);
    expect(issueBodies()).toEqual([
      { commandId: "cli-1", topology: "build", covers: { kind: "role", team: "payments", role: "worker", seats: 2 } },
      {
        commandId: "cli-2",
        topology: "build",
        covers: { kind: "role", team: "payments", role: "worker", seats: 1 },
        lifetime: 365 * DAY,
      },
    ]);
    expect(two.stdout).toContain("the role of worker in team payments, 2 seats among its 2 positions");
    expect(year.stdout).toContain("one seat among its 2 positions");
    expect(year.stderr).toContain(`expires at ${new Date(10_000 + 365 * DAY).toISOString()}`);
  });

  it("sends the owner's word that its sessions may direct, for a position and for a role of one seat", async () => {
    await applied();

    const position = await cli(["issue-code", "--standing", "payments/lead", "--allow-direct"]);
    const role = await cli([
      "issue-code",
      "--standing",
      "--team",
      "payments",
      "--role",
      "lead",
      "--seats",
      "1",
      "--allow-direct",
    ]);

    expect([position.exit, role.exit], position.stderr + role.stderr).toEqual([EXIT.ok, EXIT.ok]);
    expect(issueBodies()).toEqual([
      {
        commandId: "cli-1",
        topology: "build",
        covers: { kind: "position", position: "payments/lead", direct: "allowed" },
      },
      {
        commandId: "cli-2",
        topology: "build",
        covers: { kind: "role", team: "payments", role: "lead", seats: 1, direct: "allowed" },
      },
    ]);
    expect(role.stdout).toContain("one seat among its one position");
  });

  it.each([[["payments/lead"]], [["--team", "payments", "--role", "lead", "--seats", "1"]]])(
    "names --allow-direct, and --seats 1 for a role, when the place %j may direct",
    async (place) => {
      await applied();

      const ran = await cli(["issue-code", "--standing", ...place]);

      expect(ran.exit).toBe(EXIT.refused);
      expect(ran.stderr).toContain("issue it again with --allow-direct, and for a role also --seats 1");
      expect(ran.stdout).toBe("");
    },
  );

  it("says that a --command-id an earlier run used gives back that run's invite, and says nothing of it without one", async () => {
    await applied();

    const first = await cli(["issue-code", "--standing", "payments/worker-1", "--command-id", "kept"]);
    const again = await cli(["issue-code", "--standing", "payments/worker-1", "--command-id", "kept"]);
    const fresh = await cli(["issue-code", "--standing", "payments/worker-1"]);

    expect([first.exit, again.exit, fresh.exit], first.stderr + again.stderr + fresh.stderr).toEqual([
      EXIT.ok,
      EXIT.ok,
      EXIT.ok,
    ]);
    expect(issuedId(again)).toBe(issuedId(first));
    expect(issuedId(fresh)).not.toBe(issuedId(first));
    const line = "Under a --command-id an earlier run used, this is that run's invite";
    expect([first.stderr, again.stderr, fresh.stderr].map((each) => each.includes(line))).toEqual([true, true, false]);
  });

  it("issues a replacement for the invite named, which the server then refuses to replace again or for other places", async () => {
    await applied();
    const first = issuedId(await cli(["issue-code", "--standing", "payments/worker-1"]));

    const replaced = await cli(["issue-code", "--standing", "payments/worker-1", "--replaces", first]);
    const again = await cli(["issue-code", "--standing", "payments/worker-1", "--replaces", first]);
    const elsewhere = await cli(["issue-code", "--standing", "payments/worker-2", "--replaces", issuedId(replaced)]);

    expect(replaced.exit, replaced.stderr).toBe(EXIT.ok);
    expect(issuedId(replaced)).not.toBe(first);
    expect(issueBodies().slice(1)).toEqual([
      {
        commandId: "cli-2",
        topology: "build",
        covers: { kind: "position", position: "payments/worker-1" },
        replaces: first,
      },
      {
        commandId: "cli-3",
        topology: "build",
        covers: { kind: "position", position: "payments/worker-1" },
        replaces: first,
      },
      {
        commandId: "cli-4",
        topology: "build",
        covers: { kind: "position", position: "payments/worker-2" },
        replaces: issuedId(replaced),
      },
    ]);
    expect([again.exit, elsewhere.exit]).toEqual([EXIT.refused, EXIT.refused]);
    expect(again.stderr).toContain("standing_invite_already_replaced");
    expect(again.stderr).toContain("only the newest invite of a chain can be replaced");
    expect(elsewhere.stderr).toContain("standing_invite_replacement_elsewhere");
    expect(elsewhere.stderr).toContain("covers the same position or the same team and role as the invite it replaces");
    expect([again.stdout, elsewhere.stdout]).toEqual(["", ""]);
  });

  it("refuses a position given by its id before issuing, since the route names it by key", async () => {
    const positions = await applied();

    const ran = await cli(["issue-code", "--standing", positions["payments/worker-1"] ?? ""]);

    expect(ran.exit).toBe(EXIT.usage);
    expect(ran.stderr).toContain("names its position by key");
    expect(sent("issue_standing_invite")).toEqual([]);
  });

  it.each([
    ["a line break", "abc\nPOLITBURO_URL=https://elsewhere.example"],
    ["a space", "abc def"],
    ["a control character", "abc\u0007"],
  ])("prints no settings for an invite whose text holds %s, and says to revoke it", async (_, code) => {
    const positions = await applied();
    const worker = positions["payments/worker-1"] ?? "";
    answer(
      "issue_standing_invite",
      issuedAnswer({ code, covers: { kind: "position", position: worker, direct: "not_allowed" } }),
    );

    const ran = await cli(["issue-code", "--standing", "payments/worker-1"]);

    expect(ran.exit).toBe(EXIT.fault);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toContain("cannot be written as a setting");
    expect(ran.stderr).toContain("revoke-invite inv-1");
  });

  it("prints the server's answer, the text in it, under --json, and no settings", async () => {
    const positions = await applied();

    const ran = await cli(["issue-code", "--standing", "payments/worker-1", "--json"]);

    expect(ran.exit, ran.stderr).toBe(EXIT.ok);
    const printed: unknown = JSON.parse(ran.stdout);
    expect(printed).toMatchObject({
      topology: "build",
      covers: { kind: "position", position: positions["payments/worker-1"], direct: "not_allowed" },
      expiresAt: 10_000 + 90 * DAY,
    });
    expect(Object.keys(printed ?? {}).sort()).toEqual(["code", "covers", "expiresAt", "id", "topology"]);
    expect(ran.stderr).toBe("");
  });

  it.each([
    [
      "another position",
      (worker: string): Partial<IssuedStandingInviteAnswer> => ({
        covers: { kind: "position", position: `${worker}x`, direct: "not_allowed" },
      }),
    ],
    [
      "the topology owner's word it was not given",
      (worker: string): Partial<IssuedStandingInviteAnswer> => ({
        covers: { kind: "position", position: worker, direct: "allowed" },
      }),
    ],
    [
      "a group",
      (): Partial<IssuedStandingInviteAnswer> => ({
        covers: {
          kind: "group",
          group: "payments/builders",
          role: "worker",
          appliedIn: 2,
          seats: 1,
          direct: "not_allowed",
        },
      }),
    ],
    [
      "another topology",
      (worker: string): Partial<IssuedStandingInviteAnswer> => ({
        topology: "other",
        covers: { kind: "position", position: worker, direct: "not_allowed" },
      }),
    ],
  ] as const)(
    "refuses an answer for %s, as a command id reused gives, and prints no invite",
    async (reason, fields) => {
      const positions = await applied();
      answer("issue_standing_invite", issuedAnswer(fields(positions["payments/worker-1"] ?? "")));

      const ran = await cli(["issue-code", "--standing", "payments/worker-1", "--command-id", "reused"]);

      expect(ran.exit).toBe(EXIT.usage);
      expect(ran.stderr).toContain(
        reason === "a group" ? "issued a standing invite for a group" : "issued a standing invite for other positions",
      );
      expect(printsInvitePart(ran)).toBe(false);
    },
  );

  it("refuses an answer for another number of a role's seats", async () => {
    await applied();
    answer(
      "issue_standing_invite",
      issuedAnswer({
        covers: {
          kind: "role",
          team: "payments",
          role: "worker",
          positions: ["p-1", "p-2"],
          seats: 1,
          direct: "not_allowed",
        },
      }),
    );

    const ran = await cli(["issue-code", "--standing", "--team", "payments", "--role", "worker", "--seats", "2"]);

    expect(ran.exit).toBe(EXIT.usage);
    expect(printsInvitePart(ran)).toBe(false);
  });

  it.each([
    [["issue-code", "payments/worker-1", "--seats", "2"], "go with --standing"],
    [["issue-code", "payments/worker-1", "--days", "2"], "go with --standing"],
    [["issue-code", "--standing", "--team", "t", "--role", "r", "--uses", "2"], "counts no uses"],
    [["issue-code", "--standing", "payments/worker-1", "--seats", "2"], "--seats goes with --team"],
    [["issue-code", "--standing", "--team", "t", "--role", "r", "--seats", "0"], "--seats takes a whole number"],
    [["issue-code", "--standing", "payments/worker-1", "--days", "366"], "from 1 to 365"],
    [["issue-code", "--standing", "payments/worker-1", "--days", "0"], "from 1 to 365"],
    [["issue-code", "--standing", "payments/worker-1", "--replaces", TEXT], "--replaces takes a standing invite's id"],
    [["issue-code", "--standing", "--team", "t", "--role", "r", "--allow-direct", "--seats", "2"], "holds one seat"],
    [["issue-code", "--standing", "--team", "t", "--role", "r"], "takes --seats"],
  ])("refuses %j before any call", async (argv, said) => {
    const ran = await cli(argv);

    expect(ran.exit).toBe(EXIT.usage);
    expect(ran.stderr).toContain(said);
    expect(printsInvitePart(ran)).toBe(false);
    expect(server.seen).toEqual([]);
  });
});

/** A listed invite, as the route answers one. */
function listedOne(id: string, fields: Partial<ListedStandingInviteAnswer> = {}): ListedStandingInviteAnswer {
  return {
    id,
    topology: "build",
    covers: { kind: "position", position: "p-1", direct: "not_allowed" },
    issuedAt: 0,
    issuedBy: "ada",
    expiresAt: 90 * DAY,
    joins: 0,
    ...fields,
  };
}

describe("standing-invites", () => {
  it("lists each invite on a line, what it covers, its state and its joins, and never a text", async () => {
    const positions = await applied();
    const one = issuedId(await cli(["issue-code", "--standing", "payments/lead", "--allow-direct"]));
    const two = issuedId(
      await cli(["issue-code", "--standing", "--team", "payments", "--role", "worker", "--seats", "2"]),
    );
    expect((await cli(["revoke-invite", two])).exit).toBe(EXIT.ok);

    const ran = await cli(["standing-invites"]);

    expect(ran.exit, ran.stderr).toBe(EXIT.ok);
    const bodies = sent("list_standing_invites");
    for (const body of bodies) expect(listStandingInvitesRequest.safeParse(body).success).toBe(true);
    expect(bodies).toEqual([{ topology: "build", after: 0 }]);
    const expires = new Date(10_000 + 90 * DAY).toISOString();
    expect(ran.stdout.split("\n")).toEqual([
      `${one}  position ${positions["payments/lead"]}, may direct  expires ${expires}  never joined`,
      `${two}  role worker in team payments, 2 seats  positions ${positions["payments/worker-1"]}, ${positions["payments/worker-2"]}  revoked 1970-01-01T00:00:10.000Z, admits no one new  never joined`,
      "",
    ]);
    expect(ran.stdout).not.toContain("pbsi_");
  });

  it("reads every page from the cursor each gives, and names the joins and a refusal for a direct grant", async () => {
    answer(
      "list_standing_invites",
      { invites: [listedOne("inv-1", { joins: 3, lastJoinedAt: DAY })], next: 5, more: true },
      {
        invites: [listedOne("inv-2", { joins: 1, lastJoinedAt: 2 * DAY, refused: "direct_not_allowed" })],
        next: 9,
        more: false,
      },
    );

    const ran = await cli(["standing-invites"]);

    expect(ran.exit, ran.stderr).toBe(EXIT.ok);
    expect(sent("list_standing_invites")).toEqual([
      { topology: "build", after: 0 },
      { topology: "build", after: 5 },
    ]);
    expect(ran.stdout.split("\n")).toEqual([
      "inv-1  position p-1  expires 1970-04-01T00:00:00.000Z  3 joins, the last 1970-01-02T00:00:00.000Z",
      "inv-2  position p-1  expires 1970-04-01T00:00:00.000Z  one join, the last 1970-01-03T00:00:00.000Z  refuses every join: its role holds a direct grant, and it was issued without --allow-direct",
      "",
    ]);
  });

  it("names an invite revoked or expired before its direct grant, which a join is refused for first", async () => {
    answer("list_standing_invites", {
      invites: [
        listedOne("inv-1", { revokedAt: 5_000, refused: "direct_not_allowed" }),
        listedOne("inv-2", { expiresAt: 10_000, refused: "direct_not_allowed" }),
        listedOne("inv-3", { expiresAt: 10_001 }),
      ],
      next: 3,
      more: false,
    });

    const ran = await cli(["standing-invites"]);

    expect(ran.exit, ran.stderr).toBe(EXIT.ok);
    expect(ran.stdout.split("\n")).toEqual([
      "inv-1  position p-1  revoked 1970-01-01T00:00:05.000Z, admits no one new  never joined",
      "inv-2  position p-1  expired 1970-01-01T00:00:10.000Z, admits no one new  never joined",
      "inv-3  position p-1  expires 1970-01-01T00:00:10.001Z  never joined",
      "",
    ]);
  });

  // Since #493's second change a replacement is no longer given as a revoke, so a replaced invite
  // that read as live before would read as admitting joins.
  it("names a replaced invite as admitting no one new, and an owner's revoke beside the replacement that followed", async () => {
    answer("list_standing_invites", {
      invites: [
        listedOne("inv-1", { replaced: { at: 5_000, by: "inv-2" }, refused: "direct_not_allowed" }),
        listedOne("inv-2", { revokedAt: 6_000, replaced: { at: 7_000, by: "inv-3" } }),
        listedOne("inv-3"),
      ],
      next: 3,
      more: false,
    });

    const ran = await cli(["standing-invites"]);

    expect(ran.exit, ran.stderr).toBe(EXIT.ok);
    expect(ran.stdout.split("\n")).toEqual([
      "inv-1  position p-1  replaced 1970-01-01T00:00:05.000Z by inv-2, admits no one new  never joined",
      "inv-2  position p-1  revoked 1970-01-01T00:00:06.000Z, replaced 1970-01-01T00:00:07.000Z by inv-3, admits no one new  never joined",
      "inv-3  position p-1  expires 1970-04-01T00:00:00.000Z  never joined",
      "",
    ]);
  });

  it("prints every page's invites as one list under --json", async () => {
    answer(
      "list_standing_invites",
      { invites: [listedOne("inv-1")], next: 5, more: true },
      { invites: [listedOne("inv-2")], next: 9, more: false },
    );

    const ran = await cli(["standing-invites", "--json"]);

    expect(ran.exit, ran.stderr).toBe(EXIT.ok);
    expect(JSON.parse(ran.stdout)).toEqual({ invites: [listedOne("inv-1"), listedOne("inv-2")] });
  });

  it.each([
    ["at", 5],
    ["before", 4],
  ])("ends as a fault when a page gives a next cursor %s the one it was asked from", async (_, next) => {
    answer(
      "list_standing_invites",
      { invites: [listedOne("inv-1")], next: 5, more: true },
      { invites: [listedOne("inv-2")], next, more: true },
    );

    const ran = await cli(["standing-invites"]);

    expect(ran.exit).toBe(EXIT.fault);
    expect(sent("list_standing_invites")).toHaveLength(2);
    expect(ran.stderr).toContain("next page at or before");
  });

  it("says when a topology has none", async () => {
    await applied();

    const ran = await cli(["standing-invites"]);

    expect([ran.exit, ran.stdout]).toEqual([EXIT.ok, "Topology build has no standing invites.\n"]);
  });

  it.each([
    [["inv-1"], "This command takes no arguments"],
    [["--topology"], "--topology"],
  ])("refuses %j with the parser's own words, and calls nothing", async (given, words) => {
    const ran = await cli(["standing-invites", ...given]);

    expect(ran.exit).toBe(EXIT.usage);
    expect(ran.stderr).toContain(words);
    expect(ran.stderr).not.toContain("takes no argument.");
    expect(server.seen).toEqual([]);
  });
});

describe("revoke-invite", () => {
  it("revokes the invite named by its id under a new command id each run, so a second run is refused as revoked already", async () => {
    await applied();
    const id = issuedId(await cli(["issue-code", "--standing", "payments/worker-1"]));

    const ran = await cli(["revoke-invite", id]);
    const again = await cli(["revoke-invite", id]);

    expect(ran.exit, ran.stderr).toBe(EXIT.ok);
    const bodies = sent("revoke_standing_invite");
    for (const body of bodies) expect(revokeStandingInviteRequest.safeParse(body).success).toBe(true);
    expect(bodies).toEqual([
      { commandId: "cli-2", topology: "build", invite: id },
      { commandId: "cli-3", topology: "build", invite: id },
    ]);
    expect(ran.stdout).toBe(
      `Revoked standing invite ${id}: it admits no new session, and the sessions that joined by it stay until they leave. \`politburo issue-code --standing <position> --replaces ${id} --topology build\` keeps their seats. For a role, replace <position> with --team <team> --role <role> --seats <n>. For a group, use --group <team/name> --seats <n>. A new invite without --replaces cannot take those seats. For a numbered position only, an enrolment code from \`politburo issue-code <position> --topology build\` takes that seat.\n`,
    );
    expect(again.exit).toBe(EXIT.refused);
    expect(again.stderr).toContain("standing_invite_already_revoked");
  });

  it("prints commands that run as given once their places are filled in: a replacement of the revoked invite and an enrolment code", async () => {
    await applied();
    const id = issuedId(await cli(["issue-code", "--standing", "payments/worker-1"]));
    const role = issuedId(
      await cli(["issue-code", "--standing", "--team", "payments", "--role", "worker", "--seats", "1"]),
    );
    const revoked = await cli(["revoke-invite", id]);
    const roleRevoked = await cli(["revoke-invite", role]);
    const commands = (text: string): readonly (readonly string[])[] =>
      [...text.matchAll(/`politburo ([^`]+)`/g)].map(([, line = ""]) => line.split(" "));
    const fill = (argv: readonly string[], places: readonly string[]): readonly string[] =>
      argv.flatMap((each) => (each === "<position>" ? places : [each]));

    const [replacement = [], code = []] = commands(revoked.stdout);
    const [roleReplacement = []] = commands(roleRevoked.stdout);
    const ranReplacement = await cli(fill(replacement, ["payments/worker-1"]));
    const ranRole = await cli(fill(roleReplacement, ["--team", "payments", "--role", "worker", "--seats", "1"]));
    const ranCode = await cli(fill(code, ["payments/worker-1"]));

    expect(commands(revoked.stdout)).toHaveLength(2);
    expect(roleRevoked.stdout).toContain("replace <position> with --team <team> --role <role> --seats <n>");
    expect(roleRevoked.stdout).toContain("For a group, use --group <team/name> --seats <n>");
    expect(roleRevoked.stdout).toContain("For a numbered position only, an enrolment code");
    expect(
      [ranReplacement, ranRole, ranCode].map((each) => [each.exit, each.stderr.includes("usage")]),
      ranReplacement.stderr + ranRole.stderr + ranCode.stderr,
    ).toEqual([
      [EXIT.ok, false],
      [EXIT.ok, false],
      [EXIT.ok, false],
    ]);
    expect(issueBodies().slice(2)).toEqual([
      {
        commandId: "cli-5",
        topology: "build",
        covers: { kind: "position", position: "payments/worker-1" },
        replaces: id,
      },
      {
        commandId: "cli-6",
        topology: "build",
        covers: { kind: "role", team: "payments", role: "worker", seats: 1 },
        replaces: role,
      },
    ]);
  });

  it("refuses an invite's text in place of its id, without repeating it, before any call", async () => {
    const ran = await cli(["revoke-invite", TEXT]);

    expect(ran.exit).toBe(EXIT.usage);
    expect(ran.stderr).toContain("Give the invite's id");
    expect(printsInvitePart(ran)).toBe(false);
    expect(server.seen).toEqual([]);
  });

  it("says the server's refusal of an invite it never issued, its code named", async () => {
    await applied();

    const ran = await cli(["revoke-invite", "inv-none"]);

    expect(ran.exit).toBe(EXIT.refused);
    expect(ran.stderr).toContain("standing_invite_unknown");
  });
});

it("lists a group by its key, role, seats and permission to direct", async () => {
  const covers = {
    kind: "group",
    group: "payments/web/builders",
    role: "lead",
    seats: 1,
    direct: "allowed",
    appliedIn: 2,
  } as const;
  answer("list_standing_invites", { invites: [listedOne("inv-1", { covers })], next: 1, more: false });
  const ran = await cli(["standing-invites"]);
  expect(ran.exit, ran.stderr).toBe(EXIT.ok);
  expect(ran.stdout).toContain("group payments/web/builders, role lead, one seat, may direct");
});
