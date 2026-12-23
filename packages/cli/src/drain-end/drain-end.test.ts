import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { issuedEnrolmentCodeAnswer } from "@politburo/core";
import { giveDrain } from "@politburo/core/test-support/draining-session";
import { type LoopbackServer, loopbackServer } from "@politburo/core/test-support/http-server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT } from "../exit-code/exit-code.ts";
import type { Io } from "../io/io.ts";
import { thisMachine } from "../machine/machine.ts";
import { REFUSAL_SENTENCES } from "../refusal/refusal.ts";
import { run } from "../run/run.ts";

// End to end, with no stand-in for a drain's end (#258, the owners' condition
// 2 on #257): an apply that adds back a key whose earlier position drains is
// refused as held by `drain`, the server's own answer; the drain ends by the
// session's hand-over or an owner's end-drain, each run with the CLI; the
// same file applied again replays the refusal under its kept command id, and
// with --fresh it goes through, giving the key a new position. Nothing writes
// a drain's start until #259, so only the start is given, as the events a
// re-apply records.

const ADA_TOKEN = "ada-owner-token-for-tests-only-5e1b7c3d9f";
const NOW = Date.UTC(2026, 11, 23, 18, 0, 0);
const TEAM = "topology: build\nteams:\n  payments:\n    lead: { role: lead }\n    worker: { role: worker }\n";

let server: LoopbackServer;
let root: string;
let ids = 0;

beforeEach(async () => {
  server = await loopbackServer({ now: () => NOW });
  server.world("acme").host.identity.signIn(ADA_TOKEN, "ada");
  root = mkdtempSync(join(tmpdir(), "politburo-drain-end-"));
});
afterEach(async () => {
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

type Ran = { readonly exit: number; readonly stdout: string; readonly stderr: string };

async function cli(home: string, argv: readonly string[], env: Readonly<Record<string, string>> = {}): Promise<Ran> {
  let stdout = "";
  let stderr = "";
  const io: Io = {
    argv,
    env: {
      POLITBURO_URL: server.url,
      POLITBURO_WORKSPACE: "acme",
      POLITBURO_HOME: home,
      POLITBURO_TOPOLOGY: "build",
      ...env,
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
    stdoutIsTerminal: false,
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
  return { exit, stdout, stderr };
}

const asAda = (argv: readonly string[]): Promise<Ran> =>
  cli(join(root, "ada"), argv, { POLITBURO_OWNER_TOKEN: ADA_TOKEN });

function file(name: string, text: string): string {
  const path = join(root, name);
  writeFileSync(path, text);
  return path;
}

type PositionRow = { readonly id: string; readonly key: string; readonly retiredIn?: unknown };

async function positions(): Promise<readonly PositionRow[]> {
  const listed = await asAda(["positions", "--as-person", "--topology", "build", "--json"]);
  expect([listed.exit, listed.stderr]).toEqual([EXIT.ok, ""]);
  return JSON.parse(listed.stdout).positions;
}

/** `build` applied with the CLI, a session enrolled with the CLI to each position, and then the worker's drain given. */
async function draining(): Promise<{ readonly lead: string; readonly worker: string; readonly home: string }> {
  const first = await asAda(["apply", file("team.yaml", TEAM), "--base-version", "0"]);
  expect([first.exit, first.stderr]).toEqual([EXIT.ok, ""]);
  const idOf = async (key: string): Promise<string> => {
    const found = (await positions()).find((row) => row.key === key)?.id;
    if (found === undefined) throw new Error(`No position ${key}`);
    return found;
  };
  const enrol = async (key: string): Promise<string> => {
    const position = await idOf(key);
    const issued = await server
      .world("acme")
      .post(
        "issue_enrolment_code",
        { commandId: `issue-${key.replace("payments/", "")}`, topology: "build", position },
        { person: ADA_TOKEN, now: NOW },
      );
    const body = issued.body;
    if (issued.status !== 200 || typeof body !== "object" || body === null || !("result" in body)) {
      throw new Error(`No code for ${key}`);
    }
    const { code } = issuedEnrolmentCodeAnswer.parse(body.result);
    const enrolled = await cli(join(root, key.replace("payments/", "")), ["enrol"], {
      POLITBURO_ENROLMENT_CODE: code,
    });
    expect([enrolled.exit, enrolled.stderr]).toEqual([EXIT.ok, ""]);
    return position;
  };
  const lead = await enrol("payments/lead");
  const worker = await enrol("payments/worker");
  await giveDrain(server.world("acme"), { lead, worker, generation: 1 }, NOW);
  return { lead, worker, home: join(root, "worker") };
}

const REFUSED = `politburo: refused: topology_reapply_not_supported {"detail":{"change":"position_added","key":"payments/worker","heldBy":"drain"}}\n${REFUSAL_SENTENCES.topology_reapply_not_supported}\n`;

describe("an apply that adds back a draining key, end to end", () => {
  for (const ending of ["the session's hand-over", "an owner's end-drain"] as const) {
    it(`goes through with --fresh once ${ending} has ended the drain, under a new id for the key`, async () => {
      const { worker, home } = await draining();
      const back = file("back.yaml", TEAM);

      const planned = await asAda(["plan", back]);
      const refused = await asAda(["apply", back, "--base-version", "2"]);
      const ended =
        ending === "the session's hand-over"
          ? await cli(home, ["hand-over"])
          : await asAda(["end-drain", "--topology", "build", "--position", worker]);
      const replanned = await asAda(["plan", back]);
      const replayed = await asAda(["apply", back, "--base-version", "2"]);
      const fresh = await asAda(["apply", back, "--base-version", "2", "--fresh"]);
      const listed = await positions();
      const heartbeat = await cli(home, ["heartbeat"]);

      expect(planned.stdout).toContain(
        "  payments/worker added: refused, the position it had before is still draining: once its drain ends, the key is taken\n",
      );
      expect([refused.exit, refused.stdout, refused.stderr]).toEqual([EXIT.refused, "", REFUSED]);
      expect([ended.exit, ended.stderr]).toEqual([EXIT.ok, ""]);
      expect(replanned.stdout).toContain("  payments/worker added: taken\n");
      expect(replanned.stdout).not.toContain("refused");
      // The kept id is the file's, so the same file and base get the stored refusal back.
      expect([replayed.exit, replayed.stdout, replayed.stderr]).toEqual([EXIT.refused, "", REFUSED]);
      expect([fresh.exit, fresh.stderr]).toEqual([EXIT.ok, ""]);
      const added = listed.filter((row) => row.key === "payments/worker");
      expect(added).toHaveLength(1);
      expect(added[0]?.id).not.toBe(worker);
      expect(added[0]?.retiredIn).toBeUndefined();
      // A drain that has ended leaves no row in the owner's list, so the retired id is not listed beside the new one.
      expect(listed.find((row) => row.id === worker)).toBeUndefined();
      expect(heartbeat.exit).toBe(EXIT.stop);
    });
  }
});
