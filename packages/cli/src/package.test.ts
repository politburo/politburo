import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { type LoopbackServer, loopbackServer } from "@politburo/core/test-support/http-server";
import { afterEach, beforeEach, expect, it } from "vitest";
import { EXIT } from "./exit-code/exit-code.ts";
import type { Io } from "./io/io.ts";
import { thisMachine } from "./machine/machine.ts";
import { run } from "./run/run.ts";

// The package's path with the CLI alone, every step a command run in-process
// against the core over real HTTP on the loopback: an owner applies a
// topology file and issues two codes, two sessions enrol, one sends, the
// other's `listen` prints the notice from a held receive, and it reads and
// acks; then a person's own mail both ways; then a lead that finds the
// worker it directs with `positions`. Each run has its own environment
// and state folder; nothing is set up through the server's routes directly.

const OWNER_TOKEN = "owner-token-for-the-package-path-test-9c41e7";
/** How long the server holds a waiting receive at most, in real time. */
const HOLD_LIMIT = 5_000;

let server: LoopbackServer;
let root: string;
let onHeld: () => void;

beforeEach(async () => {
  // Each test's search starts empty, so finding what it printed shows its own output was searched.
  written.length = 0;
  onHeld = () => {};
  server = await loopbackServer({
    hold: { limit: (longest) => setTimeout(Math.min(longest, HOLD_LIMIT)), held: () => onHeld() },
  });
  server.world("acme").host.identity.signIn(OWNER_TOKEN, "ada");
  root = mkdtempSync(join(tmpdir(), "politburo-package-"));
});
afterEach(async () => {
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

type Ran = { readonly exit: number; readonly stdout: string; readonly stderr: string };

/** Everything every run wrote, but issue-code's standard output, which holds the invite and its code. */
const written: string[] = [];
let ids = 0;

/** Runs the CLI in-process as `who`, with a state folder and an environment of its own. */
async function as(who: string, argv: readonly string[], env: Readonly<Record<string, string>> = {}): Promise<Ran> {
  let stdout = "";
  let stderr = "";
  const io: Io = {
    argv,
    env: { POLITBURO_URL: server.url, POLITBURO_WORKSPACE: "acme", POLITBURO_HOME: join(root, who), ...env },
    stdinIsTerminal: true,
    stdin: () => Promise.reject(new Error("No command on the path reads standard input")),
    stdout: (text) => {
      stdout += text;
      if (argv[0] !== "issue-code") written.push(text);
    },
    print: (text) => {
      io.stdout(text);
      return Promise.resolve("written");
    },
    stdoutIsTerminal: false,
    stderr: (text) => {
      stderr += text;
      written.push(text);
    },
    home: join(root, "user-home"),
    cwd: join(root, "user-home"),
    sleep: () => Promise.resolve(),
    now: () => 10_000,
    interrupt: new AbortController().signal,
    cli: "politburo",
    machine: thisMachine(),
    startDetached: () => {
      throw new Error("Only a hook starts a process of its own");
    },
    newCommandId: () => {
      ids += 1;
      return `${who}-command-${ids}`;
    },
  };
  const exit = await run(io, "0.0.0-test");
  return { exit, stdout, stderr };
}

/** The invite in the prompt issue-code printed, and the code it holds. */
function inviteIn(ran: Ran): { readonly invite: string; readonly code: string } {
  expect(ran.exit).toBe(EXIT.ok);
  const invite = /^npx -y @politburo\/cli@0\.0\.0-test join - <<'INVITE'\n(\S+)\nINVITE$/m.exec(ran.stdout)?.[1] ?? "";
  const code = /^pb1\.[A-Za-z0-9_-]+\.(.+)$/.exec(invite)?.[1] ?? "";
  expect(code).not.toBe("");
  return { invite, code };
}

/** What a session that joined from a paste has: no server or workspace in its environment. */
const PASTED = { POLITBURO_URL: "", POLITBURO_WORKSPACE: "" } as const;

it("runs the package's path: apply, two codes, two enrols, a send, listen's notice, read and acks", async () => {
  const owner = { POLITBURO_OWNER_TOKEN: OWNER_TOKEN, POLITBURO_TOPOLOGY: "build" };
  const topology = join(root, "build.yaml");
  writeFileSync(
    topology,
    "topology: build\nteams:\n  payments:\n    lead: { role: lead }\n    worker: { role: worker }\n",
  );

  const applied = await as("owner", ["apply", topology], owner);
  expect([applied.exit, applied.stderr]).toEqual([EXIT.ok, ""]);
  const [heading, ...positions] = applied.stdout.trimEnd().split("\n");
  expect(heading).toBe("Applied topology build at version 1.");
  const idOf = (key: string): string => positions.find((line) => line.endsWith(` ${key}`))?.split(" ")[0] ?? "";
  const lead = idOf("payments/lead");
  const worker = idOf("payments/worker");

  const leadInvite = inviteIn(await as("owner", ["issue-code", lead], owner));
  const workerInvite = inviteIn(await as("owner", ["issue-code", worker], owner));
  const codes = [leadInvite.code, workerInvite.code, leadInvite.invite, workerInvite.invite];

  // The lead enrols with the code alone; the worker joins from the paste, with nothing of Politburo in its environment.
  const leadEnrolled = await as("lead", ["enrol"], { POLITBURO_ENROLMENT_CODE: leadInvite.code });
  const workerJoined = await as("worker", ["join", workerInvite.invite], PASTED);
  expect([leadEnrolled.exit, workerJoined.exit, workerJoined.stderr]).toEqual([EXIT.ok, EXIT.ok, ""]);
  expect(workerJoined.stdout).toContain(`It is position payments/worker (id ${worker})`);

  // The send goes once the worker's receive is held, so its notice is what ends the hold.
  const held = new Promise<void>((resolve) => {
    onHeld = resolve;
  });
  const started = Date.now();
  const [heard, sent] = await Promise.all([
    as("worker", ["listen", "--once"], PASTED),
    held.then(() => as("lead", ["send", "--to", worker, "--body", "Ship the release notes."])),
  ]);
  expect([sent.exit, sent.stderr]).toEqual([EXIT.ok, ""]);
  expect([heard.exit, heard.stderr]).toEqual([EXIT.ok, ""]);
  expect(Date.now() - started).toBeLessThan(HOLD_LIMIT);
  const message = sent.stdout.trimEnd();
  const [delivery = "", noticed = ""] = heard.stdout.trimEnd().split(" ");
  expect(noticed).toBe(message);

  const read = await as("worker", ["read", delivery], PASTED);
  expect([read.exit, read.stdout]).toEqual([
    EXIT.ok,
    `kind: direct\nfrom: payments/lead (position ${lead}, generation 1)\n\nShip the release notes.`,
  ]);
  const receipt = await as("worker", ["ack", delivery], PASTED);
  const processed = await as("worker", ["ack", delivery, "--done"], PASTED);
  expect([receipt.exit, receipt.stdout]).toEqual([EXIT.ok, `Acked receipt of ${delivery}.\n`]);
  expect([processed.exit, processed.stdout]).toEqual([EXIT.ok, `Acked ${delivery} as done.\n`]);

  // Only the CLI's own routes were called, and no token or code it was given or kept was printed.
  expect(new Set(server.seen.map((seen) => seen.path.split("/").at(-1)))).toEqual(
    new Set([
      "apply_topology",
      "issue_enrolment_code",
      "report_in",
      "receive",
      "send",
      "fetch",
      "ack_receipt",
      "ack_processing",
    ]),
  );
  expectNoSecret({
    printed: [delivery],
    secrets: [OWNER_TOKEN, ...codes, tokensIn("lead", lead), tokensIn("worker", worker)].flat(),
  });
});

it("runs a person's mail both ways with the CLI alone: the owner to a position, and a position to the owners", async () => {
  const owner = { POLITBURO_OWNER_TOKEN: OWNER_TOKEN, POLITBURO_TOPOLOGY: "build" };
  const topology = join(root, "build.yaml");
  writeFileSync(topology, "topology: build\nteams:\n  payments:\n    worker: { role: worker }\n");
  const applied = await as("owner", ["apply", topology], owner);
  expect(applied.exit).toBe(EXIT.ok);
  const worker = applied.stdout.trimEnd().split("\n")[1]?.split(" ")[0] ?? "";
  const code = inviteIn(await as("owner", ["issue-code", worker], owner)).code;
  const enrolled = await as("worker", ["enrol"], { POLITBURO_ENROLMENT_CODE: code });
  expect(enrolled.exit).toBe(EXIT.ok);

  // The owner directs the position, and the session lists, reads and acks it.
  const directed = await as("owner", ["send", "--as-person", "--to", worker, "--body", "Cut the release."], owner);
  expect([directed.exit, directed.stderr]).toEqual([EXIT.ok, ""]);
  const listed = await as("worker", ["inbox"]);
  const [toWorker = "", noticed = ""] = listed.stdout.trimEnd().split(" ");
  expect([listed.exit, noticed]).toEqual([EXIT.ok, directed.stdout.trimEnd()]);
  const read = await as("worker", ["read", toWorker]);
  expect([read.exit, read.stdout]).toEqual([EXIT.ok, "kind: direct\nfrom: person ada\n\nCut the release."]);
  const workerAcks = [await as("worker", ["ack", toWorker]), await as("worker", ["ack", toWorker, "--done"])];
  expect(workerAcks.map((ran) => ran.exit)).toEqual([EXIT.ok, EXIT.ok]);

  // The session tells the owners, and the owner lists, reads and acks it, keeping nothing on disk.
  const told = await as("worker", ["send", "--to-owners", "--kind", "inform", "--body", "Released."]);
  expect([told.exit, told.stderr]).toEqual([EXIT.ok, ""]);
  const inbox = await as("owner", ["inbox", "--as-person"], owner);
  const [toOwner = "", message = "", cursor = ""] = inbox.stdout.trimEnd().split(" ");
  expect([inbox.exit, message]).toEqual([EXIT.ok, told.stdout.trimEnd()]);
  expect(inbox.stderr).toBe(
    `politburo: next cursor ${cursor}: run inbox --as-person --after ${cursor} to list only mail that comes after this.\n`,
  );
  const ownerRead = await as("owner", ["read", "--as-person", toOwner], owner);
  expect([ownerRead.exit, ownerRead.stdout]).toEqual([
    EXIT.ok,
    `kind: inform\nfrom: payments/worker (position ${worker}, generation 1)\n\nReleased.`,
  ]);
  const receipt = await as("owner", ["ack", "--as-person", toOwner], owner);
  const processed = await as("owner", ["ack", "--as-person", toOwner, "--done"], owner);
  expect([receipt.exit, receipt.stdout]).toEqual([EXIT.ok, `Acked receipt of ${toOwner}.\n`]);
  expect([processed.exit, processed.stdout]).toEqual([EXIT.ok, `Acked ${toOwner} as done.\n`]);
  const after = await as("owner", ["inbox", "--as-person", "--after", cursor], owner);
  expect([after.exit, after.stdout]).toEqual([EXIT.ok, ""]);
  expect(existsSync(join(root, "owner"))).toBe(false);

  expectNoSecret({
    printed: [toWorker, toOwner],
    secrets: [OWNER_TOKEN, code, ...tokensIn("worker", worker)],
  });
});

it("runs a lead's path with the CLI alone: it finds the worker's id with positions and directs it, and the worker informs it back", async () => {
  const owner = { POLITBURO_OWNER_TOKEN: OWNER_TOKEN, POLITBURO_TOPOLOGY: "build" };
  const topology = join(root, "build.yaml");
  writeFileSync(
    topology,
    "topology: build\nteams:\n  payments:\n    lead: { role: lead }\n    worker: { role: worker }\n  ledger:\n    worker: { role: worker }\n",
  );
  const applied = await as("owner", ["apply", topology], owner);
  expect(applied.exit).toBe(EXIT.ok);
  // The owner hands the lead its code; the lead is told no other position's id.
  const lead =
    applied.stdout
      .split("\n")
      .find((line) => line.endsWith(" payments/lead"))
      ?.split(" ")[0] ?? "";
  const code = inviteIn(await as("owner", ["issue-code", lead], owner)).code;
  const enrolled = await as("lead", ["enrol"], { POLITBURO_ENROLMENT_CODE: code });
  expect(enrolled.exit).toBe(EXIT.ok);

  const listed = await as("lead", ["positions"]);
  expect([listed.exit, listed.stderr]).toEqual([EXIT.ok, ""]);
  const lines = listed.stdout.trimEnd().split("\n");
  // Its own position and the worker it may direct; the ledger's worker, which no grant of its reaches, is not listed.
  expect(lines).toHaveLength(2);
  const line = lines.find((each) => each.startsWith("payments/worker ")) ?? "";
  expect(line).toMatch(/ {2}may direct$/);
  const worker = / {2}id (?<id>\S+) {2}/.exec(line)?.groups?.id ?? "";

  const sent = await as("lead", ["send", "--to", worker, "--body", "Ship the release notes."]);
  expect([sent.exit, sent.stderr]).toEqual([EXIT.ok, ""]);

  // The worker the list named is the one the owner applied, and the directive is in its mailbox.
  const workerCode = inviteIn(await as("owner", ["issue-code", worker], owner)).code;
  const workerEnrolled = await as("worker", ["enrol"], { POLITBURO_ENROLMENT_CODE: workerCode });
  expect(workerEnrolled.stdout).toContain(`Reported in as position ${worker} (payments/worker)`);
  // Report-in handed over the mail that waited, so it is listed from the start.
  const inbox = await as("worker", ["inbox", "--all"]);
  const [delivery = "", message = ""] = inbox.stdout.trimEnd().split(" ");
  expect(message).toBe(sent.stdout.trimEnd());
  const read = await as("worker", ["read", delivery]);
  expect(read.stdout).toBe(
    `kind: direct\nfrom: payments/lead (position ${lead}, generation 1)\n\nShip the release notes.`,
  );

  // The worker finds the lead it may only message the same way, and informs it, as the standing instructions say.
  const workerListed = await as("worker", ["positions"]);
  const leadLine = workerListed.stdout.split("\n").find((each) => each.startsWith("payments/lead ")) ?? "";
  expect(leadLine).toMatch(/ {2}may message$/);
  const leadId = / {2}id (?<id>\S+) {2}/.exec(leadLine)?.groups?.id ?? "";
  const reply = await as("worker", ["send", "--to", leadId, "--kind", "inform", "--body", "Shipped."]);
  expect([reply.exit, reply.stderr]).toEqual([EXIT.ok, ""]);
  const leadInbox = await as("lead", ["inbox"]);
  const [toLead = "", replied = ""] = leadInbox.stdout.trimEnd().split(" ");
  expect(replied).toBe(reply.stdout.trimEnd());
  const leadRead = await as("lead", ["read", toLead]);
  expect(leadRead.stdout).toBe(`kind: inform\nfrom: payments/worker (position ${worker}, generation 1)\n\nShipped.`);

  expectNoSecret({
    printed: [worker, delivery, toLead],
    secrets: [OWNER_TOKEN, code, workerCode, ...tokensIn("lead", lead), ...tokensIn("worker", worker)],
  });
});

/**
 * Searches everything every run wrote, but issue-code's standard output, for
 * each secret, whole and every run of 16 characters of its secret part (a
 * code's or token's authentication code, the owner token whole), after
 * checking the same search finds ids that were printed.
 */
function expectNoSecret(given: { readonly printed: readonly string[]; readonly secrets: readonly string[] }): void {
  const everything = written.join("");
  for (const id of given.printed) expect(everything).toContain(id);
  for (const secret of given.secrets) {
    expect(everything).not.toContain(secret);
    const mac = secret.slice(secret.lastIndexOf(".") + 1);
    expect(mac.length).toBeGreaterThanOrEqual(32);
    for (let start = 0; start + 16 <= mac.length; start += 1) {
      expect(everything).not.toContain(mac.slice(start, start + 16));
    }
  }
}

/** The session and mailbox tokens kept in the state of `who`'s position. */
function tokensIn(who: string, position: string): readonly string[] {
  const state: unknown = JSON.parse(readFileSync(join(root, who, "sessions", "acme", `${position}.json`), "utf8"));
  if (
    typeof state !== "object" ||
    state === null ||
    !("sessionToken" in state) ||
    typeof state.sessionToken !== "string" ||
    !("mailboxToken" in state) ||
    typeof state.mailboxToken !== "object" ||
    state.mailboxToken === null ||
    !("text" in state.mailboxToken) ||
    typeof state.mailboxToken.text !== "string"
  ) {
    throw new Error("Not state");
  }
  return [state.sessionToken, state.mailboxToken.text];
}
