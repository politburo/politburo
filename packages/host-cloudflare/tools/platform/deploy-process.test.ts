import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { runGroup } from "./deploy-process.ts";

// A stand-in for a deploy command: a script that starts a child of its own,
// as the package's deploy starts Wrangler, which writes a file later. A run
// that ended the command alone would leave that child to write it.

const scratch = mkdtempSync(join(tmpdir(), "politburo-deploy-process-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const LATE_MS = 1_500;

function standIn(
  name: string,
  { exits }: { readonly exits: "at once" | "never" },
): { readonly script: string; readonly late: string } {
  const late = join(scratch, `${name}.late`);
  const script = join(scratch, `${name}.mjs`);
  writeFileSync(
    script,
    `import { spawn } from "node:child_process";
spawn(process.execPath, ["-e", ${JSON.stringify(`setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(late)}, "late"), ${LATE_MS})`)}], { stdio: "ignore" });
console.log("Uploading...");
${exits === "at once" ? "process.exit(3);" : "setInterval(() => {}, 1000);"}
`,
  );
  return { script, late };
}

const run = (script: string, limitMs: number, signal = new AbortController().signal) =>
  runGroup({
    command: process.execPath,
    args: [script],
    cwd: scratch,
    env: { PATH: process.env.PATH ?? "" },
    limitMs,
    signal,
  });

describe("a deploy command run as a process group of its own", () => {
  test("at its limit, ends the command and what it started, which then writes nothing", async () => {
    const { script, late } = standIn("hung", { exits: "never" });
    const ran = await run(script, 500);
    expect(ran.stopped).toBe(true);
    expect(ran.out).toContain("Uploading...");
    await new Promise((resolve) => setTimeout(resolve, LATE_MS + 1_000));
    expect(existsSync(late)).toBe(false);
  });

  test("at an abort, as for an interrupt, ends the command and what it started", async () => {
    const { script, late } = standIn("interrupted", { exits: "never" });
    const interrupt = new AbortController();
    setTimeout(() => interrupt.abort(), 500);
    const ran = await run(script, 10_000, interrupt.signal);
    expect(ran.stopped).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, LATE_MS + 1_000));
    expect(existsSync(late)).toBe(false);
  });

  test("at its exit, gives its code and ends what it left running", async () => {
    const { script, late } = standIn("exited", { exits: "at once" });
    const ran = await run(script, 10_000);
    expect(ran).toEqual({ code: 3, out: "Uploading...\n", stopped: false });
    await new Promise((resolve) => setTimeout(resolve, LATE_MS + 1_000));
    expect(existsSync(late)).toBe(false);
  });
});
