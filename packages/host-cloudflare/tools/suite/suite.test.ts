import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The suite's script as a person runs it, with its settings in the
// environment: what is checked here is that it refuses bad settings before
// any request. That its checks pass, and what each would fail on, is shown in
// the Workers runtime by `suite-run.test.ts`.

const SCRIPT = join(import.meta.dirname, "suite.ts");

async function suite(
  env: Readonly<Record<string, string>>,
): Promise<{ readonly code: number | null; readonly out: string }> {
  const child = spawn(process.execPath, [SCRIPT], { env: { PATH: process.env.PATH ?? "", ...env } });
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => {
    out += text;
  });
  let err = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    err += text;
  });
  const [code] = await once(child, "close");
  return { code: typeof code === "number" ? code : null, out: out + withoutNodeWarnings(err) };
}

// Node writes its own warnings on some admitted versions: 24.0 to 24.2, for
// one, warn that type stripping is experimental. They are Node's, not the
// script's, as the CLI's own test of its entry point passes over them.
function withoutNodeWarnings(stderr: string): string {
  return stderr
    .split(/(?<=\n)/)
    .filter((line) => !/^\(node:\d+\) \w*Warning: /.test(line) && !line.startsWith("(Use `node --trace-warnings"))
    .join("");
}

describe("the release suite's script", () => {
  it("names every missing setting and exits 2", async () => {
    const { code, out } = await suite({});
    expect(code).toBe(2);
    expect(out).toBe("Release suite not started: Set POLITBURO_BASE_URL, POLITBURO_OWNER_TOKEN.\n");
  });

  it("refuses plain http to another machine, which would send the owner token in the clear", async () => {
    const { code, out } = await suite({
      POLITBURO_BASE_URL: "http://politburo.invalid",
      POLITBURO_OWNER_TOKEN: "a-token-for-this-test-only",
    });
    expect(code).toBe(2);
    expect(out).toContain("POLITBURO_BASE_URL is not the Worker's https origin");
    expect(out).not.toContain("politburo.invalid");
  });

  it("refuses an owner token a header cannot carry, without printing it", async () => {
    const { code, out } = await suite({
      POLITBURO_BASE_URL: "https://politburo.invalid",
      POLITBURO_OWNER_TOKEN: "a token with spaces",
    });
    expect(code).toBe(2);
    expect(out).toContain("POLITBURO_OWNER_TOKEN holds a character a header cannot carry");
    expect(out).not.toContain("a token with spaces");
  });
});
