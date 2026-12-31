import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { INSTALLED_CLI } from "./shell-word.ts";
import { positionName, standingInstructions } from "./standing-instructions.ts";

describe("positionName", () => {
  // A kept key is read as any string, and every line built with this goes to an agent's context and a terminal.
  it("names a position by its key first with its id beside it, the key's controls escaped (#374)", () => {
    expect(positionName({ position: "effee576", key: "app/workers-1" })).toBe("app/workers-1 (id effee576)");
    expect(positionName({ position: "effee576", key: "app/\u001b[2Jw\u009bx\u007fy" })).toBe(
      "app/\\x1b[2Jw\\u009bx\\x7fy (id effee576)",
    );
  });
});

describe("the session kit page", () => {
  // The page summarises the standing instructions, and this is the one rule of
  // the summary a test pins: read and ack listed mail before arming (#538).
  it("says to read and ack mail enrol or join listed before arming the listener", () => {
    const page = readFileSync(new URL("../../../../docs/session-kit.md", import.meta.url), "utf8");
    expect(page).toContain(
      "read and ack mail `enrol` or `join` listed the same way, once, and before arming the listener, since a listener prints again at its start what is not yet acked",
    );
  });
});

describe("directives to several sessions (#598)", () => {
  it("distinguishes work for everyone from work only one session can claim", () => {
    const guide = readFileSync(new URL("../../../../docs/your-own.md", import.meta.url), "utf8");
    expect(guide).toContain("everyone to push and stop, each session pushes its own work and stops");
    expect(guide).toContain("a different issue for each session, each takes its own issue");
    expect(guide).toContain("agree on one branch name per issue");
    expect(guide).toContain("shared repository to create that branch only if it does not exist");
    expect(guide).toContain("Assigning yourself to an issue cannot secure the claim");

    const instructions = [standingInstructions(INSTALLED_CLI), standingInstructions("node cli.ts", "worker")];
    for (const text of instructions) {
      expect(text).toContain("On directives to several, do what applies to all and your own part");
      expect(text).toContain("Claim unassigned work in the system of record first");
      expect(text).toContain("creating the agreed branch per issue on the shared remote only if absent");
      expect(text).toContain("Self-assignment is no claim. Issues allow several assignees");
      expect(text).toContain("If another wins, leave it to them");
    }
    for (const text of [...instructions, guide]) expect(text).toContain("only one session can win");
    expect(guide).toContain("claim it in the system of record before starting");
    expect(guide).toContain("If another session wins, leave the work to it");
    expect(guide).toContain("several sessions may still do the same work");
  });
});

it("points to offline team help using this CLI without a position flag", () => {
  const lines = standingInstructions(INSTALLED_CLI, "id-1")
    .split("\n")
    .filter((line) => line.includes("help add-position"));
  expect(lines).toEqual([
    `- When your person asks how to change the team, see \`${INSTALLED_CLI} help add-position\`.`,
  ]);
});
