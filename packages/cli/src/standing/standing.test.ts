import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type WorkspaceId, workspaceId } from "../configuration/configuration.ts";
import { forgetStandingCommand, keepStandingSession, standingCommandId, standingFile } from "../state/kept-standing.ts";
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
  const first = { server, topology: "build", harness: { variable: "CLAUDE_CODE_SESSION_ID", id: "one" } } as const;
  const second = { ...first, harness: { variable: "CLAUDE_CODE_SESSION_ID", id: "two" } } as const;

  it("keeps one command id per harness id, and gives a second conversation neither the first's id nor its session", async () => {
    const home = mkdtempSync(join(tmpdir(), "politburo-standing-"));

    const made1 = await standingCommandId(home, { ...first, made: "command-1" });
    await keepStandingSession(home, { ...first, commandId: "command-1", session: { position: "p-1", generation: 2 } });
    const again = await standingCommandId(home, { ...first, made: "command-x" });
    const other = await standingCommandId(home, { ...second, made: "command-2" });

    expect([made1, again, other]).toEqual([
      { commandId: "command-1", earlier: false },
      { commandId: "command-1", earlier: true, own: { position: "p-1", generation: 2 } },
      { commandId: "command-2", earlier: false },
    ]);
    expect(readFileSync(standingFile(home), "utf8")).not.toContain("SECRET");
  });

  it("forgets the command id after a refusal, keeping the session beside it, so the next join is a new command", async () => {
    const home = mkdtempSync(join(tmpdir(), "politburo-standing-"));
    await standingCommandId(home, { ...first, made: "command-1" });
    await keepStandingSession(home, { ...first, commandId: "command-1", session: { position: "p-1", generation: 2 } });

    await forgetStandingCommand(home, first);

    expect(await standingCommandId(home, { ...first, made: "command-3" })).toEqual({
      commandId: "command-3",
      earlier: false,
      own: { position: "p-1", generation: 2 },
    });
  });
});
