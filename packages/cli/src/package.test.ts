import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { type LoopbackServer, loopbackServer } from "@politburo/core/test-support/http-server";
import { afterEach, beforeEach, expect, it } from "vitest";
import { EXIT } from "./exit-code/exit-code.ts";
import type { Io } from "./io/io.ts";
import { run } from "./run/run.ts";

// The package's path with the CLI alone, every step a command run in-process
// against the core over real HTTP on the loopback: an owner applies a
// topology file and issues two codes, two sessions enrol, one sends, the
// other's `listen` prints the notice from a held receive, and it reads and
// acks. Each run has its own environment and state folder; nothing is set up
// through the server's routes directly.

const OWNER_TOKEN = "owner-token-for-the-package-path-test-9c41e7";
/** How long the server holds a waiting receive at most, in real time. */
const HOLD_LIMIT = 5_000;

let server: LoopbackServer;
let root: string;
let onHeld: () => void;

beforeEach(async () => {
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

/** Everything every run wrote, but issue-code's standard output, which is the code. */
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
    sleep: () => Promise.resolve(),
    now: () => 10_000,
    interrupt: new AbortController().signal,
    newCommandId: () => {
      ids += 1;
      return `${who}-command-${ids}`;
    },
  };
  const exit = await run(io, "0.0.0-test");
  return { exit, stdout, stderr };
}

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

  const leadCode = await as("owner", ["issue-code", lead], owner);
  const workerCode = await as("owner", ["issue-code", worker], owner);
  expect([leadCode.exit, workerCode.exit]).toEqual([EXIT.ok, EXIT.ok]);
  const codes = [leadCode.stdout.trimEnd(), workerCode.stdout.trimEnd()];

  const leadEnrolled = await as("lead", ["enrol"], { POLITBURO_ENROLMENT_CODE: codes[0] ?? "" });
  const workerEnrolled = await as("worker", ["enrol"], { POLITBURO_ENROLMENT_CODE: codes[1] ?? "" });
  expect([leadEnrolled.exit, workerEnrolled.exit]).toEqual([EXIT.ok, EXIT.ok]);
  expect(workerEnrolled.stdout).toContain(`Enrolled as position ${worker} (payments/worker)`);

  // The send goes once the worker's receive is held, so its notice is what ends the hold.
  const held = new Promise<void>((resolve) => {
    onHeld = resolve;
  });
  const started = Date.now();
  const [heard, sent] = await Promise.all([
    as("worker", ["listen", "--once"]),
    held.then(() => as("lead", ["send", "--to", worker, "--body", "Ship the release notes."])),
  ]);
  expect([sent.exit, sent.stderr]).toEqual([EXIT.ok, ""]);
  expect([heard.exit, heard.stderr]).toEqual([EXIT.ok, ""]);
  expect(Date.now() - started).toBeLessThan(HOLD_LIMIT);
  const message = sent.stdout.trimEnd();
  const [delivery = "", noticed = ""] = heard.stdout.trimEnd().split(" ");
  expect(noticed).toBe(message);

  const read = await as("worker", ["read", delivery]);
  expect([read.exit, read.stdout]).toEqual([
    EXIT.ok,
    `kind: direct\nfrom: position ${lead} (generation 1)\n\nShip the release notes.`,
  ]);
  const receipt = await as("worker", ["ack", delivery]);
  const processed = await as("worker", ["ack", delivery, "--finished"]);
  expect([receipt.exit, receipt.stdout]).toEqual([EXIT.ok, `Acked receipt of ${delivery}.\n`]);
  expect([processed.exit, processed.stdout]).toEqual([EXIT.ok, `Acked processing of ${delivery}: finished.\n`]);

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
  const everything = written.join("");
  expect(everything).toContain(delivery);
  const kept = [tokensIn("lead", lead), tokensIn("worker", worker)].flat();
  for (const secret of [OWNER_TOKEN, ...codes, ...kept]) {
    expect(everything).not.toContain(secret);
    // Every run of 16 characters of its secret part: a code's or token's authentication code, the owner token whole.
    const mac = secret.slice(secret.lastIndexOf(".") + 1);
    expect(mac.length).toBeGreaterThanOrEqual(32);
    for (let start = 0; start + 16 <= mac.length; start += 1) {
      expect(everything).not.toContain(mac.slice(start, start + 16));
    }
  }
});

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
