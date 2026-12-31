import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { type Check, exercise, until } from "./workspace.ts";

for (const signal of ["SIGTERM", "SIGINT"]) {
  for (const stage of ["upload", "checks"]) {
    test(`${signal} during ${stage} stops any upload before deletion and waits for cleanup`, () => {
      const result = spawnSync(
        process.execPath,
        [join(import.meta.dirname, "interrupted", "interrupted.ts"), signal, stage],
        { encoding: "utf8", timeout: 20000, killSignal: "SIGKILL" },
      );
      expect(result.status, result.stderr).toBe(signal === "SIGTERM" ? 143 : 130);
      const [folder, ...steps] = result.stdout.trim().split("\n");
      expect(steps).toEqual(stage === "upload" ? ["stopped", "removed"] : ["removed"]);
      expect(existsSync(folder ?? "")).toBe(false);
    });
  }
}

// Only the CLI's join line and the invite token are read. The listener
// reports when it has installed its signal handler and ignores SIGTERM.
async function stub(test: Check): Promise<string | undefined> {
  const dir = mkdtempSync(join(tmpdir(), "listener-test-"));
  const cli = join(dir, "cli.mjs");
  writeFileSync(
    cli,
    `
 switch(process.argv[2]){
 case "issue-code":console.log("pb1.synthetic");break;
 case "join":console.log("It is position t/a: role worker in team t of topology rm, generation 1.");break;
 case "listen":
 process.on("SIGTERM",()=>{});
 console.log("listening");
 setTimeout(()=>process.exit(0),8000);
 break;
 }`,
  );
  try {
    return await exercise({
      server: { cli, folder: dir, stopping: new AbortController().signal, baseUrl: "unused", ownerToken: "unused" },
      workspace: "test",
      signal: AbortSignal.timeout(10000),
      test,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a listener that ignores termination is forced down and fails the check", async () => {
  const failure = await stub(async (team) => {
    const listening = team.listen(await team.joinAs("t/a"));
    await until(team, 5000, () => listening.text.includes("listening"), "listener started");
  });
  expect(failure).toContain("listener shutdown");
});

test("a replacement that still displays the first generation fails", async () => {
  const failure = await stub(async (team) => {
    await team.joinAs("t/a");
    await team.joinAs("t/a", 2);
  });
  expect(failure).toContain("generation");
});
