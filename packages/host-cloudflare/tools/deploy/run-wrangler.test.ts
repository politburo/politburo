import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { runWrangler } from "./run-wrangler.ts";

// The runner with a stand-in for Wrangler's bin: a script that reads its input and writes to both streams.

const scratch = mkdtempSync(join(tmpdir(), "politburo-run-wrangler-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const bin = join(scratch, "wrangler.mjs");
writeFileSync(
  bin,
  `let input = "";
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  process.stdout.write("to standard output, given " + input.length + " characters\\n");
  process.stderr.write("to standard error\\n");
  process.stderr.write("banner hidden: " + process.env.WRANGLER_HIDE_BANNER + "\\n");
  process.stderr.write("log sanitised: " + process.env.WRANGLER_LOG_SANITIZE + "\\n");
  process.exitCode = 3;
});
`,
);

async function ran(show: boolean) {
  const written: string[] = [];
  const result = await runWrangler({
    bin,
    args: [],
    cwd: scratch,
    input: "abcde",
    show,
    write: (chunk) => written.push(chunk.toString("utf8")),
  });
  return { result, written: written.join("") };
}

describe("running Wrangler", () => {
  it("writes nothing while it runs unless asked to show it, and keeps both streams either way", async () => {
    const quiet = await ran(false);
    const shown = await ran(true);
    expect(quiet.written).toBe("");
    expect(shown.written).toContain("to standard output, given 5 characters");
    expect(shown.written).toContain("to standard error");
    for (const { result } of [quiet, shown]) {
      expect(result.code).toBe(3);
      expect(result.out).toContain("to standard output, given 5 characters\n");
      expect(result.out).toContain("to standard error\n");
      expect(result.stdout).toBe("to standard output, given 5 characters\n");
    }
  });

  it("runs Wrangler without its banner, whose advertisement in an agent's shell reads as a warning", async () => {
    const { result } = await ran(false);
    expect(result.out).toContain("banner hidden: true\n");
  });

  it("runs Wrangler with its log sanitised, though the shell turned sanitising off", async () => {
    vi.stubEnv("WRANGLER_LOG_SANITIZE", "false");
    try {
      const { result } = await ran(false);
      expect(result.out).toContain("log sanitised: true\n");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
