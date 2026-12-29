import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { BUILT_COMMAND, BUILT_NOTICES, BUILT_SETTINGS, buildHostPackage, COMMAND_NAME } from "../build/build.ts";
import { DEPLOYED_PAUSE_MS, LOCAL_PAUSE_MS } from "../smoke/smoke-run.ts";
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
    // The smoke run is given the local server's pause: its first receive asks to be held twice as long.
    const held = /A receive with no mail is held for the wait it asked[^\n]*\| 200, held (\d+) ms \|$/m.exec(record);
    expect(Number(held?.[1])).toBeGreaterThanOrEqual(2 * LOCAL_PAUSE_MS);
    expect(outcome).toBe("passed");
    expect(lines.at(-1)).toBe("The packed package passed.");
  }, 240_000);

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

/** The offline install, then one change to what it installed, as a package that drifted would hold. */
function changed(change: (given: { readonly installed: string; readonly folder: string }) => void): Install {
  return async (given) => {
    await offline(given);
    change({ installed: join(given.folder, "node_modules", "@politburo", "host-cloudflare"), folder: given.folder });
  };
}

async function packedWith(
  install: Install,
  pauseMs?: number,
): Promise<{ readonly outcome: string; readonly lines: readonly string[] }> {
  const lines: string[] = [];
  const outcome = await runPacked({
    tarball: whole,
    install,
    npx: join(NPM_BIN, "npx-cli.js"),
    print: (line) => lines.push(line),
    checks: ["session"],
    ...(pauseMs === undefined ? {} : { pauseMs }),
  });
  return { outcome, lines };
}

describe("a package that drifted", () => {
  test("fails when its command's dry run prints other than the guide shows", async () => {
    const { outcome, lines } = await packedWith(
      changed(({ installed }) =>
        writeFileSync(join(installed, BUILT_COMMAND), '#!/usr/bin/env node\nconsole.log("Another deploy.");\n'),
      ),
    );
    expect(outcome).toBe("failed");
    expect(lines.at(-1)).toMatch(
      /^Not run further: its command's dry run, `deploy .*`, did not print what docs\/your-own\.md shows, but: Another deploy\.$/,
    );
  }, 120_000);

  test("fails, with what it said, when its command's dry run exits with an error", async () => {
    const { outcome, lines } = await packedWith(
      changed(({ installed }) =>
        writeFileSync(
          join(installed, BUILT_COMMAND),
          '#!/usr/bin/env node\nprocess.stderr.write("No deploy today.\\n");\nprocess.exit(3);\n',
        ),
      ),
    );
    expect(outcome).toBe("failed");
    expect(lines.at(-1)).toMatch(
      /^Not run further: its command's dry run, `deploy .*`, failed: it exited 3, saying: No deploy today\.$/,
    );
  }, 120_000);

  test("fails, with what Wrangler printed, when the local runtime never serves its Worker", async () => {
    const { outcome, lines } = await packedWith(
      changed(({ folder }) => {
        // A Wrangler that hands the dry run to the real one, as a child, but serves nothing, printing the
        // arguments it was given instead, which hold both secrets the run made.
        const wrangler = join(folder, "node_modules", "wrangler");
        const real = realpathSync(wrangler);
        unlinkSync(wrangler);
        mkdirSync(join(wrangler, "bin"), { recursive: true });
        writeFileSync(join(wrangler, "package.json"), readFileSync(join(real, "package.json")));
        writeFileSync(
          join(wrangler, "bin", "wrangler.js"),
          [
            "const args = process.argv.slice(2);",
            'if (args[0] === "dev") {',
            '  console.log("No runtime here, given " + args.join(" ") + ".");',
            "  process.exit(1);",
            "}",
            `const ran = require("node:child_process").spawnSync(process.execPath, [${JSON.stringify(join(real, "bin", "wrangler.js"))}, ...args], { stdio: "inherit" });`,
            "process.exit(ran.status ?? 1);",
            "",
          ].join("\n"),
        );
      }),
    );
    expect(outcome).toBe("failed");
    const said = lines.at(-1) ?? "";
    expect(said).toMatch(
      /^Not run further: the local runtime did not serve the installed Worker\. Wrangler printed:\nNo runtime here, given dev /,
    );
    // Both secrets the run made are in what the stand-in printed, and neither reaches the record.
    expect(said).toContain("--var OWNER_TOKEN:<owner token> --var DEPLOYMENT_SECRET:<deployment secret>");
    expect(said).not.toMatch(/OWNER_TOKEN:packed-|DEPLOYMENT_SECRET:packed-/);
  }, 120_000);

  test("fails when its Worker tells its owner of a fault, as one with no directory does", async () => {
    const { outcome, lines } = await packedWith(
      changed(({ installed }) => {
        const file = join(installed, BUILT_SETTINGS);
        const settings: unknown = JSON.parse(readFileSync(file, "utf8"));
        const objects = Object(Reflect.get(Object(settings), "durable_objects"));
        const bindings: unknown = Reflect.get(objects, "bindings");
        const kept = Array.isArray(bindings)
          ? bindings.filter((binding) => Reflect.get(Object(binding), "name") !== "DIRECTORY")
          : [];
        writeFileSync(file, JSON.stringify({ ...Object(settings), durable_objects: { ...objects, bindings: kept } }));
      }),
      // What the Worker told its owner fails the run whatever its smoke run's step 6 found, so the pause is a second.
      DEPLOYED_PAUSE_MS,
    );
    expect(outcome).toBe("failed");
    expect(
      lines.some((line) => line.startsWith("The Worker told its owner, which no package that passes does: ")),
    ).toBe(true);
    expect(lines).toContain("### What the local server printed");
    expect(lines.at(-1)).toBe("The packed package failed.");
  }, 180_000);
});

describe("an interrupt", () => {
  test("ends the run and takes its folder away, during an install that writes nothing to it", async () => {
    const scripts = mkdtempSync(join(tmpdir(), "politburo-packed-interrupt-"));
    try {
      const script = join(scripts, "interrupted.ts");
      writeFileSync(
        script,
        [
          `import { runPacked } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "packed-run.ts")).href)};`,
          "await runPacked({",
          `  tarball: ${JSON.stringify(whole)},`,
          `  npx: "npx",`,
          "  print: () => {},",
          '  checks: ["session"],',
          "  install: async ({ folder }) => {",
          "    console.log(folder);",
          "    // A timer holds the process open: a promise alone does not, and Node would end it by itself, exit 13.",
          "    setInterval(() => {}, 1000);",
          "    await new Promise(() => {});",
          "  },",
          "});",
          "",
        ].join("\n"),
      );
      const child = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "inherit"] });
      const [printed] = await once(child.stdout.setEncoding("utf8"), "data");
      const project = String(printed).trim();
      expect(existsSync(project)).toBe(true);
      const exited = once(child, "exit");
      child.kill("SIGINT");
      const [code] = await exited;
      expect(code).toBe(130);
      expect(existsSync(dirname(project))).toBe(false);
    } finally {
      rmSync(scripts, { recursive: true, force: true });
    }
  }, 60_000);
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
