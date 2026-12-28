import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { BUILT_COMMAND, BUILT_NOTICES, buildHostPackage, COMMAND_NAME } from "../build/build.ts";
import {
  filesUnder,
  type Install,
  judgeLocalSmoke,
  LOCAL_SMOKE_STEP,
  PACKED_FILES,
  runPacked,
  tarballDigest,
  wrongFiles,
} from "./packed-run.ts";

// The packed run is tested as CI runs it, but for npm's registry: the host is
// built and packed by the npm it pins, as the publish workflow packs it, and
// the tarball is installed by unpacking it beside the Wrangler this checkout
// has, so the test needs no network. Its Worker is served by that Wrangler on
// the loopback, and the suite runs against it over real HTTP.

const run = promisify(execFile);
const HOST = join(import.meta.dirname, "..", "..");
const NPM_BIN = join(HOST, "node_modules", "npm", "bin");
const scratch = mkdtempSync(join(tmpdir(), "politburo-packed-test-"));

async function pack(out: string): Promise<string> {
  const into = join(scratch, `packed-${Date.now().toString(36)}`);
  mkdirSync(into);
  const { stdout } = await run(
    process.execPath,
    [join(NPM_BIN, "npm-cli.js"), "pack", "--ignore-scripts", "--pack-destination", into],
    { cwd: out, env: { PATH: process.env.PATH ?? "", HOME: scratch, npm_config_update_notifier: "false" } },
  );
  return join(into, stdout.trim().split("\n").at(-1) ?? "");
}

/** What npm's install leaves, made without the registry: the package unpacked, Wrangler beside it and its command linked. */
const offline: Install = async ({ tarball, folder }) => {
  await run("tar", ["-xzf", tarball, "-C", folder]);
  const scope = join(folder, "node_modules", "@politburo");
  mkdirSync(scope, { recursive: true });
  renameSync(join(folder, "package"), join(scope, "host-cloudflare"));
  symlinkSync(realpathSync(join(HOST, "node_modules", "wrangler")), join(folder, "node_modules", "wrangler"));
  mkdirSync(join(folder, "node_modules", ".bin"));
  symlinkSync(
    join("..", "@politburo", "host-cloudflare", BUILT_COMMAND),
    join(folder, "node_modules", ".bin", COMMAND_NAME),
  );
};

let whole = "";
let lacking = "";

beforeAll(async () => {
  const out = join(scratch, "host");
  await buildHostPackage({ version: "0.1.0-packed.1", out });
  whole = await pack(out);
  rmSync(join(out, BUILT_NOTICES));
  lacking = await pack(out);
}, 120_000);

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe("the packed package", () => {
  test("installed, its dry run as the guide shows, served locally and passing the suite", async () => {
    const lines: string[] = [];
    const outcome = await runPacked({
      tarball: whole,
      install: offline,
      npx: join(NPM_BIN, "npx-cli.js"),
      print: (line) => lines.push(line),
      checks: ["session"],
    });
    const record = lines.join("\n");
    expect(record, record).toContain(`sha256 ${tarballDigest(whole)}`);
    expect(record).toContain("with the files the build packs.");
    expect(record).toContain("Its command's dry run printed what docs/your-own.md shows.");
    expect(record).toContain("Its Worker is served on the local runtime by the Wrangler it installed.");
    expect(record).toContain("All 1 checks passed.");
    expect(outcome).toBe("passed");
    expect(lines.at(-1)).toBe("The packed package passed.");
  }, 180_000);

  test("a tarball with a file left out fails before anything is served", async () => {
    const lines: string[] = [];
    const outcome = await runPacked({
      tarball: lacking,
      install: offline,
      npx: join(NPM_BIN, "npx-cli.js"),
      print: (line) => lines.push(line),
      checks: ["session"],
    });
    expect(outcome).toBe("failed");
    expect(lines.at(-1)).toBe(
      `Not run further: The installed package is not the one the build packs: it lacks ${BUILT_NOTICES}.`,
    );
    expect(lines.join("\n")).not.toContain("served");
  }, 60_000);
});

describe("the files a tarball holds", () => {
  test("are those npm packs, read from the tarball itself", async () => {
    const folder = join(scratch, "listed");
    mkdirSync(folder);
    await run("tar", ["-xzf", whole, "-C", folder]);
    expect(filesUnder(join(folder, "package"))).toEqual(PACKED_FILES);
    expect(JSON.parse(readFileSync(join(folder, "package", "package.json"), "utf8")).version).toBe("0.1.0-packed.1");
  });

  test("all present are right, one missing or one more is named", () => {
    expect(wrongFiles(PACKED_FILES)).toBeUndefined();
    expect(wrongFiles(PACKED_FILES.filter((file) => file !== "LICENSE"))).toBe(
      "The installed package is not the one the build packs: it lacks LICENSE.",
    );
    expect(wrongFiles([...PACKED_FILES, "dist/extra.js"])).toBe(
      "The installed package is not the one the build packs: it holds dist/extra.js, which no build writes.",
    );
  });
});

describe("the smoke run on the local runtime", () => {
  const row = (n: number, step: string, result: "pass" | "FAIL"): string =>
    `| ${n} | ${step} | ${result} | 1 ms | 200 |`;
  const failedAt = (n: number, step: string, reason: string): string => `Failed at step ${n}, "${step}": ${reason}.`;
  const disconnect = "expected 409 delivery_not_handed_over, got 200";

  test("passes whole", () => {
    expect(judgeLocalSmoke("passed", [row(1, "One", "pass")]).passed).toBe(true);
  });

  test("passes when only its last row fails, at the step the local runtime cannot pass, for the disconnect", () => {
    const lines = [
      row(1, "One", "pass"),
      row(2, LOCAL_SMOKE_STEP, "FAIL"),
      "",
      failedAt(2, LOCAL_SMOKE_STEP, disconnect),
    ];
    expect(judgeLocalSmoke("failed", lines).passed).toBe(true);
  });

  test("fails at that step for any other reason", () => {
    for (const reason of [
      "expected 409 delivery_not_handed_over, got 500",
      "expected 409 delivery_not_handed_over, got 409 other",
    ]) {
      const lines = [row(1, "One", "pass"), row(2, LOCAL_SMOKE_STEP, "FAIL"), failedAt(2, LOCAL_SMOKE_STEP, reason)];
      expect(judgeLocalSmoke("failed", lines).passed).toBe(false);
    }
  });

  test("fails at any other step, or when an earlier one failed", () => {
    expect(
      judgeLocalSmoke("failed", [row(1, "One", "pass"), row(2, "Two", "FAIL"), failedAt(2, "Two", disconnect)]).passed,
    ).toBe(false);
    expect(
      judgeLocalSmoke("failed", [
        row(1, "One", "FAIL"),
        row(2, LOCAL_SMOKE_STEP, "FAIL"),
        failedAt(2, LOCAL_SMOKE_STEP, disconnect),
      ]).passed,
    ).toBe(false);
    expect(
      judgeLocalSmoke("failed", [
        row(1, LOCAL_SMOKE_STEP, "FAIL"),
        row(2, "Two", "pass"),
        failedAt(1, LOCAL_SMOKE_STEP, disconnect),
      ]).passed,
    ).toBe(false);
    expect(judgeLocalSmoke("failed", []).passed).toBe(false);
  });
});

describe("the suite beside the smoke run", () => {
  test("must run at least one check", async () => {
    const lines: string[] = [];
    const outcome = await runPacked({
      tarball: whole,
      install: offline,
      npx: join(NPM_BIN, "npx-cli.js"),
      print: (line) => lines.push(line),
      checks: ["smoke"],
    });
    expect(outcome).toBe("failed");
    expect(lines.at(-1)).toBe("Not run further: no check of the suite's was given beside the smoke run.");
  }, 120_000);
});
