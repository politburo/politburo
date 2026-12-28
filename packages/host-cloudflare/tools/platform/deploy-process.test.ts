import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { PIPES_GRACE_MS, runGroup } from "./deploy-process.ts";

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

  test("keeps all the command printed, its last line included, however much came before it (issue #535)", async () => {
    const script = join(scratch, "loud.mjs");
    writeFileSync(
      script,
      // Each write is waited for, as a pipe's is not done when it returns, so all of it reaches the pipe.
      `process.stdout.write("x".repeat(2 * 1024 * 1024) + "\\n", () =>
  process.stderr.write("✘ [ERROR] the last line\\n", () => process.exit(1)),
);
`,
    );
    const ran = await run(script, 10_000);
    expect(ran.code).toBe(1);
    expect(ran.out.length).toBe(2 * 1024 * 1024 + 1 + "✘ [ERROR] the last line\n".length);
    expect(ran.out).toContain("✘ [ERROR] the last line\n");
  });

  test("settles a second after its exit when a process that left the group holds its pipes open", async () => {
    const script = join(scratch, "escaped.mjs");
    const PID = join(scratch, "escaped.pid");
    writeFileSync(
      script,
      `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const escaped = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { detached: true, stdio: ["ignore", "inherit", "inherit"] });
escaped.unref();
writeFileSync(${JSON.stringify(PID)}, String(escaped.pid));
console.log("Uploading...");
process.exit(0);
`,
    );
    const started = Date.now();
    const ran = await run(script, 10_000);
    const took = Date.now() - started;
    expect(ran).toEqual({ code: 0, out: "Uploading...\n", stopped: false });
    expect(took).toBeGreaterThanOrEqual(PIPES_GRACE_MS);
    // Well short of the 5 seconds the escaped process holds the pipes, which a run that waited for it would take.
    expect(took).toBeLessThan(PIPES_GRACE_MS + 3_000);
    process.kill(Number(readFileSync(PID, "utf8")), "SIGKILL");
  });

  test("at an abort after its exit, closes the pipes a process that left the group holds, at once", async () => {
    const script = join(scratch, "escaped-interrupted.mjs");
    const PID = join(scratch, "escaped-interrupted.pid");
    writeFileSync(
      script,
      `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const escaped = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { detached: true, stdio: ["ignore", "inherit", "inherit"] });
escaped.unref();
writeFileSync(${JSON.stringify(PID)}, String(escaped.pid));
process.exit(0);
`,
    );
    const interrupt = new AbortController();
    const started = Date.now();
    const running = run(script, 10_000, interrupt.signal);
    while (!existsSync(PID)) await new Promise((resolve) => setTimeout(resolve, 20));
    await new Promise((resolve) => setTimeout(resolve, 100));
    interrupt.abort();
    expect(await running).toEqual({ code: 0, out: "", stopped: false });
    expect(Date.now() - started).toBeLessThan(PIPES_GRACE_MS);
    process.kill(Number(readFileSync(PID, "utf8")), "SIGKILL");
  });

  test("at its limit inside the second after its exit, says it was not stopped", async () => {
    const script = join(scratch, "escaped-at-limit.mjs");
    const PID = join(scratch, "escaped-at-limit.pid");
    writeFileSync(
      script,
      `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const escaped = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { detached: true, stdio: ["ignore", "inherit", "inherit"] });
escaped.unref();
writeFileSync(${JSON.stringify(PID)}, String(escaped.pid));
process.exit(0);
`,
    );
    // The command exits within a few hundred milliseconds, and the limit falls inside the second after.
    const ran = await run(script, 700);
    expect(ran).toEqual({ code: 0, out: "", stopped: false });
    process.kill(Number(readFileSync(PID, "utf8")), "SIGKILL");
  });
});
