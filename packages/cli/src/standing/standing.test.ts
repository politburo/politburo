import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Secret } from "@politburo/core";
import { describe, expect, it } from "vitest";
import { type WorkspaceId, workspaceId } from "../configuration/configuration.ts";
import { keepStandingSession, keptByHarness, keptInCommand, standingFolder } from "../state/kept-standing.ts";
import {
  HARNESS_ID_VARIABLES,
  harnessFrom,
  missingSettings,
  STANDING_INVITE,
  standingInviteFrom,
  standingReportInBody,
} from "./standing.ts";

// A placeholder of the form a proxy that fills secrets gives a program (the owners' test on #483).
const PLACEHOLDER = "__SECRET[codex_secret_0a1b2c3d]__";

function made(id: string): WorkspaceId {
  const parsed = workspaceId(id);
  if (!parsed.ok) throw new Error(`Expected a workspace id, got ${id}`);
  return parsed.value;
}

describe("the standing invite in the environment", () => {
  it("is read into a Secret as it is, square brackets and all", () => {
    const invite = standingInviteFrom({ [STANDING_INVITE]: PLACEHOLDER });

    expect(invite?.reveal()).toBe(PLACEHOLDER);
    expect(String(invite)).not.toContain("codex_secret");
  });

  it("is nothing when the variable is unset or empty, and anything else is taken", () => {
    expect([
      standingInviteFrom({}),
      standingInviteFrom({ [STANDING_INVITE]: "" }),
      standingInviteFrom({ [STANDING_INVITE]: " " })?.reveal(),
    ]).toEqual([undefined, undefined, " "]);
  });

  it("goes out in the credential field unchanged, beside the harness id and the session kept under it", () => {
    const invite = standingInviteFrom({ [STANDING_INVITE]: PLACEHOLDER });
    if (invite === undefined) throw new Error("The test's invite was not read");

    expect(
      standingReportInBody({
        commandId: "command-1",
        invite,
        harness: { variable: "CLAUDE_CODE_SESSION_ID", id: "conversation-1" },
        own: { position: "position-1", generation: 3 },
      }),
    ).toEqual({
      commandId: "command-1",
      code: PLACEHOLDER,
      harness: { variable: "CLAUDE_CODE_SESSION_ID", id: "conversation-1" },
      session: { position: "position-1", generation: 3 },
    });
    expect(standingReportInBody({ commandId: "command-2", invite, harness: undefined, own: undefined })).toEqual({
      commandId: "command-2",
      code: PLACEHOLDER,
    });
  });
});

describe("the harness's id", () => {
  it("comes from the first of the list that is set and not empty, the harnesses' own before ours", () => {
    expect(HARNESS_ID_VARIABLES).toEqual(["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "POLITBURO_HARNESS_ID"]);
    expect([
      harnessFrom({ CLAUDE_CODE_SESSION_ID: "a", CODEX_THREAD_ID: "b", POLITBURO_HARNESS_ID: "c" }),
      harnessFrom({ CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "b", POLITBURO_HARNESS_ID: "c" }),
      harnessFrom({ POLITBURO_HARNESS_ID: "c" }),
      harnessFrom({ POLITBURO_HARNESS_ID: "" }),
    ]).toEqual([
      { variable: "CLAUDE_CODE_SESSION_ID", id: "a" },
      { variable: "CODEX_THREAD_ID", id: "b" },
      { variable: "POLITBURO_HARNESS_ID", id: "c" },
      undefined,
    ]);
  });
});

describe("the settings a standing join needs", () => {
  it("names each of the server, the workspace and the topology that is unset or empty", () => {
    expect([
      missingSettings({}),
      missingSettings({ POLITBURO_URL: "https://politburo.example.org", POLITBURO_WORKSPACE: "" }),
      missingSettings({ POLITBURO_URL: "u", POLITBURO_WORKSPACE: "w", POLITBURO_TOPOLOGY: "t" }),
    ]).toEqual([
      ["POLITBURO_URL", "POLITBURO_WORKSPACE", "POLITBURO_TOPOLOGY"],
      ["POLITBURO_WORKSPACE", "POLITBURO_TOPOLOGY"],
      [],
    ]);
  });
});

describe("a standing join kept in the home", () => {
  const server = { base: "https://politburo.example.org", workspace: made("acme") };
  // Each run's claim is let go before the next starts, so nothing waits; the join's tests run two at once.
  const claiming = { now: () => 10_000, sleep: () => Promise.resolve() };
  const first = {
    server,
    topology: "build",
    harness: { variable: "CLAUDE_CODE_SESSION_ID", id: "one" },
    claiming,
  } as const;
  const second = { ...first, harness: { variable: "CLAUDE_CODE_SESSION_ID", id: "two" } } as const;
  const invite = new Secret(PLACEHOLDER);
  // Every kept session's state opens, but where a test says otherwise.
  const opens = () => Promise.resolve(true);

  it("keeps one command id per harness id until its answer is read, so a join whose answer was lost is replayed", async () => {
    const home = mkdtempSync(join(tmpdir(), "politburo-standing-"));

    const made1 = await (await keptByHarness(home, { ...first, invite, opens })).commandId("command-1");
    const lost = await (await keptByHarness(home, { ...first, invite, opens })).commandId("command-x");
    const other = await (await keptByHarness(home, { ...second, invite, opens })).commandId("command-2");

    expect([made1, lost, other]).toEqual([
      { commandId: "command-1", earlier: false },
      { commandId: "command-1", earlier: true },
      { commandId: "command-2", earlier: false },
    ]);
  });

  it("keeps the session in place of the command id once a join's answer is read, so the next join is a new command that sends it", async () => {
    const home = mkdtempSync(join(tmpdir(), "politburo-standing-"));

    await (await keptByHarness(home, { ...first, invite, opens })).commandId("command-1");
    await keepStandingSession(home, { ...first, sent: "command-1", session: { position: "p-1", generation: 2 } });
    const again = await keptByHarness(home, { ...first, invite, opens });
    const other = await keptByHarness(home, { ...second, invite, opens });

    expect([await again.commandId("command-3"), await other.commandId("command-2")]).toEqual([
      { commandId: "command-3", earlier: false },
      { commandId: "command-2", earlier: false },
    ]);
    expect([again.body("command-3"), other.body("command-2")]).toEqual([
      {
        commandId: "command-3",
        code: PLACEHOLDER,
        harness: first.harness,
        session: { position: "p-1", generation: 2 },
      },
      { commandId: "command-2", code: PLACEHOLDER, harness: second.harness },
    ]);
    for (const name of readdirSync(standingFolder(home))) {
      expect(readFileSync(join(standingFolder(home), name), "utf8")).not.toContain("SECRET");
    }
  });

  it("keeps two conversations' joins apart when they keep at the same moment", async () => {
    const home = mkdtempSync(join(tmpdir(), "politburo-standing-"));
    const [one, two] = await Promise.all([
      keptByHarness(home, { ...first, invite, opens }),
      keptByHarness(home, { ...second, invite, opens }),
    ]);

    await Promise.all([one.commandId("command-1"), two.commandId("command-2")]);
    await Promise.all([
      keepStandingSession(home, { ...first, sent: "command-1", session: { position: "p-1", generation: 1 } }),
      // A run keeps with the keeping it took its id from, since it keeps one only in place of its own.
      two.keep("command-2", { position: "p-2" }),
    ]);

    expect([
      (await keptByHarness(home, { ...first, invite, opens })).own,
      await (await keptByHarness(home, { ...second, invite, opens })).commandId("command-x"),
    ]).toEqual([
      { position: "p-1", generation: 1 },
      { commandId: "command-2", earlier: true, position: "p-2" },
    ]);
  });

  it("forgets the command id after a refusal, keeping the session beside it, so the next join is a new command", async () => {
    const home = mkdtempSync(join(tmpdir(), "politburo-standing-"));
    // One run's keeping throughout, as a run takes its id, keeps it and forgets it.
    const run = await keptByHarness(home, { ...first, invite, opens });
    await run.commandId("command-1");
    await keepStandingSession(home, { ...first, sent: run.sent, session: { position: "p-1", generation: 2 } });
    await run.keep("command-1", { position: "p-1" });

    await run.forget();
    const next = await keptByHarness(home, { ...first, invite, opens });

    expect([await next.commandId("command-3"), next.body("command-3")]).toEqual([
      { commandId: "command-3", earlier: false },
      {
        commandId: "command-3",
        code: PLACEHOLDER,
        harness: first.harness,
        session: { position: "p-1", generation: 2 },
      },
    ]);
  });

  it("sends no session whose state does not open, asking for the one kept, and keeps it for a later join", async () => {
    const home = mkdtempSync(join(tmpdir(), "politburo-standing-"));
    await keepStandingSession(home, { ...first, sent: undefined, session: { position: "p-1", generation: 2 } });
    const asked: unknown[] = [];

    const gone = await keptByHarness(home, {
      ...first,
      invite,
      opens: (own) => {
        asked.push(own);
        return Promise.resolve(false);
      },
    });
    const back = await keptByHarness(home, { ...first, invite, opens });

    expect([asked, gone.own, gone.body("command-1")]).toEqual([
      [{ position: "p-1", generation: 2 }],
      undefined,
      { commandId: "command-1", code: PLACEHOLDER, harness: first.harness },
    ]);
    expect(back.own).toEqual({ position: "p-1", generation: 2 });
  });

  it("keeps nothing in the home for a join that gives no harness id, only in the running command", async () => {
    const keeping = keptInCommand(invite);

    const firstId = await keeping.commandId("command-1");
    const retried = await keeping.commandId("command-x");
    await keeping.forget();

    expect([firstId, retried, await keeping.commandId("command-2")]).toEqual([
      { commandId: "command-1", earlier: false },
      { commandId: "command-1", earlier: false },
      { commandId: "command-2", earlier: false },
    ]);
  });
});
