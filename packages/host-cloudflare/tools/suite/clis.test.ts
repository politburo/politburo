import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { npmClis } from "./clis.ts";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** A stand-in for npm that answers as the real one does on a machine where it has a notice to give. */
function npmThatPrints({ stdout, stderr }: { readonly stdout: string; readonly stderr: string }): string {
  const folder = mkdtempSync(path.join(tmpdir(), "politburo-suite-npm-"));
  folders.push(folder);
  const program = path.join(folder, "npm");
  writeFileSync(
    program,
    `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(stdout)});\nprocess.stderr.write(${JSON.stringify(stderr)});\n`,
  );
  chmodSync(program, 0o755);
  return program;
}

describe("npmClis", () => {
  it("names the newest CLI from npm's standard output alone, whatever npm prints to its standard error", async () => {
    const clis = npmClis(
      npmThatPrints({ stdout: "0.23.0\n", stderr: "npm notice New major version of npm available!\n" }),
    );
    try {
      expect(await clis.newest()).toBe("0.23.0");
    } finally {
      clis.dispose();
    }
  });
});
