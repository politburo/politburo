import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { buildHostPackage } from "../build/build.ts";
import { cliAt } from "../suite/clis.ts";
import type { Clis } from "../suite/suite-run.ts";
import { type Install, runUpdate } from "./update-run.ts";

// The update run as CI runs it, but for npm's registry: two packages are
// built from this checkout and packed by the npm the host pins, one standing
// in for the version published before and one for the tarball, and each is
// installed by unpacking it beside the Wrangler this checkout has, so the
// test needs no network. The listener's CLI is this checkout's source.

const run = promisify(execFile);
const HOST = join(import.meta.dirname, "..", "..");
const NPM_BIN = join(HOST, "node_modules", "npm", "bin");
const SOURCE_CLI = join(HOST, "..", "cli", "src", "main.ts");
const scratch = mkdtempSync(join(tmpdir(), "politburo-update-run-test-"));
const PUBLISHED = "9.9.0";
const tarballs = new Map<string, string>();

async function packed(version: string): Promise<string> {
  const out = join(scratch, `host-${version}`);
  await buildHostPackage({ version, out });
  const into = join(scratch, `packed-${version}`);
  mkdirSync(into);
  const { stdout } = await run(
    process.execPath,
    [join(NPM_BIN, "npm-cli.js"), "pack", "--ignore-scripts", "--pack-destination", into],
    { cwd: out, env: { PATH: process.env.PATH ?? "", HOME: scratch, npm_config_update_notifier: "false" } },
  );
  return join(into, stdout.trim().split("\n").at(-1) ?? "");
}

/** What npm's install leaves, made without the registry, the version published before taken from a tarball of the test's own. */
const offline: Install = async ({ from, folder }) => {
  const tarball = tarballs.get(from) ?? from;
  await run("tar", ["-xzf", tarball, "-C", folder]);
  const scope = join(folder, "node_modules", "@politburo");
  mkdirSync(scope, { recursive: true });
  renameSync(join(folder, "package"), join(scope, "host-cloudflare"));
  symlinkSync(realpathSync(join(HOST, "node_modules", "wrangler")), join(folder, "node_modules", "wrangler"));
};

const clis: Clis = {
  newest: async () => "9.9.9",
  install: async () => {
    const home = mkdtempSync(join(scratch, "home-"));
    return cliAt(SOURCE_CLI, home);
  },
};

let tarball = "";

beforeAll(async () => {
  tarballs.set(`@politburo/host-cloudflare@${PUBLISHED}`, await packed(PUBLISHED));
  tarball = await packed("9.9.1");
}, 120_000);

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

async function updated(
  previous: (home: string) => Promise<string>,
  install: Install = offline,
): Promise<{ readonly outcome: string; readonly out: string }> {
  const lines: string[] = [];
  const outcome = await runUpdate({ tarball, install, previous, print: (line) => lines.push(line), clis });
  return { outcome, out: lines.join("\n") };
}

describe("the update run", () => {
  test("serves the version published before, then the tarball on its storage, and passes the update check", async () => {
    const { outcome, out } = await updated(async () => PUBLISHED);
    expect(outcome, out).toBe("passed");
    expect(out).toContain(
      `Installed @politburo/host-cloudflare ${PUBLISHED}, the version published before, and 9.9.1, the tarball`,
    );
    expect(out).toContain("| 17 | The worker's unread mail is all there after the update, each body as sent | pass |");
    expect(out).toContain(`The update from ${PUBLISHED} to 9.9.1 passed.`);
    expect(out).not.toMatch(/update-[0-9a-f]{48}/);
  }, 240_000);

  test("fails when npm names no version published before, with its reason", async () => {
    const { outcome, out } = await updated(() => Promise.reject(new Error("npm could not reach its registry")));
    expect(outcome).toBe("failed");
    expect(out).toContain("Not run further: npm named no version published before: npm could not reach its registry");
  });

  test("fails when npm cannot install a package, with its reason", async () => {
    const { outcome, out } = await updated(
      async () => PUBLISHED,
      () => Promise.reject(new Error("npm could not reach its registry")),
    );
    expect(outcome).toBe("failed");
    expect(out).toContain(
      `Not run further: npm could not install @politburo/host-cloudflare@${PUBLISHED}: npm could not reach its registry`,
    );
  });

  test("lets an exception it does not expect crash, as a bug, not a line of the record", async () => {
    const bug = new TypeError("a bug in the run");
    await expect(
      runUpdate({
        tarball,
        install: offline,
        previous: async () => PUBLISHED,
        print: (line) => {
          if (line.startsWith("Installed ")) throw bug;
        },
        clis,
      }),
    ).rejects.toBe(bug);
  });

  test("fails when npm names something other than a version", async () => {
    const { outcome, out } = await updated(async () => "");
    expect(outcome).toBe("failed");
    expect(out).toContain('Not run further: npm named no version published before, but "".');
  });

  test("fails when the version published before lacks the Worker where this run serves it from", async () => {
    const { outcome, out } = await updated(
      async () => PUBLISHED,
      async (install) => {
        await offline(install);
        if (install.from !== tarball)
          rmSync(join(install.folder, "node_modules", "@politburo", "host-cloudflare", "dist", "worker.js"));
      },
    );
    expect(outcome).toBe("failed");
    expect(out).toContain(
      `Not run further: @politburo/host-cloudflare ${PUBLISHED} lacks dist/worker.js, where this run serves its Worker from.`,
    );
  });

  test("fails when the tarball lacks a file the build packs", async () => {
    const { outcome, out } = await updated(
      async () => PUBLISHED,
      async (install) => {
        await offline(install);
        if (install.from === tarball)
          rmSync(
            join(install.folder, "node_modules", "@politburo", "host-cloudflare", "dist", "third-party-notices.txt"),
          );
      },
    );
    expect(outcome).toBe("failed");
    expect(out).toContain("it lacks dist/third-party-notices.txt.");
  });

  test("fails when the tarball is the version published already", async () => {
    tarballs.set("@politburo/host-cloudflare@9.9.1", tarball);
    const { outcome, out } = await updated(async () => "9.9.1");
    expect(outcome).toBe("failed");
    expect(out).toContain(
      "Not run further: the tarball is @politburo/host-cloudflare 9.9.1, the version published already.",
    );
  });
});
