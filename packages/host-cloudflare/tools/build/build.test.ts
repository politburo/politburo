import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { experimental_readRawConfig, unstable_startWorker } from "wrangler";
import {
  BUILT_NOTICES,
  BUILT_SETTINGS,
  BUILT_WORKER,
  buildHostPackage,
  bundledNotices,
  unpublishable,
  workerSettings,
} from "./build.ts";

// What would be published as @politburo/host-cloudflare (#375, step 2): the
// package is built into a folder of the test's own and packed with npm, and
// the built Worker is deployed in a dry run and run by Wrangler's local
// server, from a deployment's file that names it, with the smoke run against
// it. npm and Wrangler run with an empty home and configuration of the
// test's own, so no login a developer keeps is read and no account is asked.

const run = promisify(execFile);
const PACKAGE = join(import.meta.dirname, "..", "..");
const VERSION = "0.1.0-test.1";
const scratch = mkdtempSync(join(tmpdir(), "politburo-host-build-"));
const out = join(scratch, "package");
const home = join(scratch, "home");
let packed: readonly string[] = [];

// Values for this test alone, as the smoke run's own test has.
const OWNER_TOKEN = "build-test-owner-token-for-tests-only-0001";
const DEPLOYMENT_SECRET = "build-test-deployment-secret-for-tests-only";

/** A deployment's own file, as the deploy command will write one: the built Worker, uploaded as it is, and its settings. */
function deploymentFile(name: string): string {
  const settings: unknown = JSON.parse(readFileSync(join(out, BUILT_SETTINGS), "utf8"));
  const file = join(scratch, `${name}.json`);
  const config: Record<string, unknown> = {
    name,
    main: join(out, BUILT_WORKER),
    no_bundle: true,
    ...(typeof settings === "object" && settings !== null ? settings : {}),
  };
  // The deployment's own variables join the version the package names, as the deploy command will join them.
  config.vars = { ...Object(Object(settings).vars), OWNER_PERSON_ID: "build-owner" };
  writeFileSync(file, JSON.stringify(config));
  return file;
}

beforeAll(async () => {
  await buildHostPackage({ version: VERSION, out });
  const user = join(scratch, "user-npmrc");
  const global = join(scratch, "global-npmrc");
  for (const config of [user, global]) writeFileSync(config, "");
  const { stdout } = await run("npm", ["pack", "--json", "--dry-run"], {
    cwd: out,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      npm_config_cache: join(scratch, "npm-cache"),
      npm_config_userconfig: user,
      npm_config_globalconfig: global,
      npm_config_update_notifier: "false",
    },
  });
  const [result]: unknown[] = JSON.parse(stdout);
  const files = typeof result === "object" && result !== null ? Reflect.get(result, "files") : undefined;
  if (!Array.isArray(files)) throw new Error(`npm pack said ${stdout}`);
  packed = files.map((file: unknown) => String(typeof file === "object" && file !== null && Reflect.get(file, "path")));
}, 120_000);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("the host's package", () => {
  it("holds only the built Worker, its settings, the licence and the readme, beside the manifest", () => {
    expect([...packed].sort()).toEqual([
      "LICENSE",
      "README.md",
      BUILT_NOTICES,
      BUILT_SETTINGS,
      BUILT_WORKER,
      "package.json",
    ]);
  });

  it("carries the licence of Zod, which the Worker bundles, as Zod's own file has it", () => {
    const zod = realpathSync(join(PACKAGE, "..", "core", "node_modules", "zod"));
    const version = Reflect.get(JSON.parse(readFileSync(join(zod, "package.json"), "utf8")), "version");
    const licence = readFileSync(join(zod, "LICENSE"), "utf8").trimEnd();
    const notices = readFileSync(join(out, BUILT_NOTICES), "utf8");

    expect(readFileSync(join(out, BUILT_WORKER), "utf8")).toContain("ZodError");
    expect(licence).toMatch(/^MIT License\n\nCopyright/);
    expect(notices).toContain(`zod ${version}\n\n${licence}\n`);
    expect(notices).not.toContain("@politburo/");
  });

  it("has a manifest of its own: the version given, public, with the pinned Wrangler as its one dependency", () => {
    const manifest: unknown = JSON.parse(readFileSync(join(out, "package.json"), "utf8"));
    const source: unknown = JSON.parse(readFileSync(join(PACKAGE, "package.json"), "utf8"));
    const root: unknown = JSON.parse(readFileSync(join(PACKAGE, "..", "..", "package.json"), "utf8"));
    const wrangler = Reflect.get(Reflect.get(Object(source), "devDependencies"), "wrangler");

    expect(wrangler).toMatch(/^\d+\.\d+\.\d+$/);
    expect(manifest).toEqual({
      name: "@politburo/host-cloudflare",
      version: VERSION,
      description: Reflect.get(Object(source), "description"),
      license: "Apache-2.0",
      type: "module",
      files: ["dist"],
      engines: Reflect.get(Object(root), "engines"),
      repository: {
        type: "git",
        url: "git+https://github.com/politburo/politburo.git",
        directory: "packages/host-cloudflare",
      },
      dependencies: { wrangler },
    });
    expect(Object.hasOwn(Object(manifest), "private")).toBe(false);
  });

  it("refuses to bundle a package that carries no licence file, and takes one that does", () => {
    const modules = join(scratch, "notices", "node_modules");
    const bundled = (name: string, files: Readonly<Record<string, string>>) => {
      mkdirSync(join(modules, name), { recursive: true });
      writeFileSync(join(modules, name, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
      for (const [file, text] of Object.entries(files)) writeFileSync(join(modules, name, file), text);
      return join(modules, name, "index.js");
    };
    const licensed = bundled("@scope/licensed", { "LICENSE.md": "The licensed package's licence.\n" });
    const unlicensed = bundled("unlicensed", { "README.md": "No licence here.\n" });

    expect(bundledNotices([licensed])).toContain("@scope/licensed 1.0.0\n\nThe licensed package's licence.\n");
    expect(() => bundledNotices([licensed, unlicensed])).toThrow(
      `The Worker bundles a package with no licence file: ${join(modules, "unlicensed")}`,
    );
  });

  it("refuses a folder that holds anything, which the manifest would publish", async () => {
    await expect(buildHostPackage({ version: VERSION, out })).rejects.toThrow(`${out} is not empty`);
  });

  it("is built whole into a relative folder named from another working folder", async () => {
    const elsewhere = join(scratch, "elsewhere");
    mkdirSync(elsewhere);
    // A build that went wrong puts the folder in the source package, where it
    // would fail every later run, so the test takes away what it made there,
    // whatever it finds. The name is the test's own, and the test refuses to
    // start where the package already holds it, so it never takes away a
    // folder of a developer's.
    const name = "built-by-the-relative-folder-test";
    const strayed = join(PACKAGE, name);
    if (existsSync(strayed)) throw new Error(`${strayed} is there already: take it away before running this test`);
    try {
      // The package has no command and no shrinkwrap until step 4, so the script builds it and then refuses it.
      const refused = await run(
        process.execPath,
        [join(import.meta.dirname, "build.ts"), "--version", VERSION, "--out", name],
        { cwd: elsewhere, env: { PATH: process.env.PATH ?? "", HOME: home } },
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(Reflect.get(Object(refused), "code")).toBe(1);
      expect(Reflect.get(Object(refused), "stdout")).toBe("");
      expect(Reflect.get(Object(refused), "stderr")).toContain(
        `Built @politburo/host-cloudflare ${VERSION} in ${name}, but not to publish: it lacks a command and a shrinkwrap the manifest names`,
      );

      for (const file of ["package.json", BUILT_NOTICES, BUILT_SETTINGS, BUILT_WORKER]) {
        expect(existsSync(join(elsewhere, name, file)), file).toBe(true);
      }
      expect(existsSync(strayed)).toBe(false);
    } finally {
      rmSync(strayed, { recursive: true, force: true });
    }
  }, 60_000);

  it("is not one to publish until it has a command and a shrinkwrap the manifest names", () => {
    expect(unpublishable(out)).toEqual(["a command", "a shrinkwrap the manifest names"]);

    // A package that has both is one to publish, and one that lacks either part is not.
    const manifest: unknown = JSON.parse(readFileSync(join(out, "package.json"), "utf8"));
    const given = (name: string, edit: Readonly<Record<string, unknown>>, shrinkwrap: "kept" | "absent"): string => {
      const folder = join(scratch, `publishable-${name}`);
      mkdirSync(folder);
      writeFileSync(join(folder, "package.json"), JSON.stringify({ ...Object(manifest), ...edit }));
      if (shrinkwrap === "kept") writeFileSync(join(folder, "npm-shrinkwrap.json"), "{}");
      return folder;
    };
    const whole = { bin: { "politburo-host": "dist/deploy.js" }, files: ["dist", "npm-shrinkwrap.json"] };
    expect(unpublishable(given("whole", whole, "kept"))).toEqual([]);
    expect(unpublishable(given("bin-path", { ...whole, bin: "dist/deploy.js" }, "kept"))).toEqual([]);
    expect(unpublishable(given("no-bin", { files: whole.files }, "kept"))).toEqual(["a command"]);
    expect(unpublishable(given("empty-bin", { ...whole, bin: {} }, "kept"))).toEqual(["a command"]);
    expect(unpublishable(given("blank-bin", { ...whole, bin: "" }, "kept"))).toEqual(["a command"]);
    expect(unpublishable(given("no-file", whole, "absent"))).toEqual(["a shrinkwrap the manifest names"]);
    // npm pack leaves a shrinkwrap out of the tarball unless the manifest's files name it.
    expect(unpublishable(given("unnamed", { ...whole, files: ["dist"] }, "kept"))).toEqual([
      "a shrinkwrap the manifest names",
    ]);
  });

  it("refuses a version that is not one to publish", async () => {
    for (const version of [
      "0.0.0",
      "1.2",
      "v1.2.3",
      "1.2.3+build",
      "latest",
      "1.2.3-01",
      "9007199254740992.0.0",
      `1.0.0-${"a".repeat(251)}`,
    ]) {
      await expect(buildHostPackage({ version, out: join(scratch, "refused") })).rejects.toThrow(
        `"${version}" is not a version to publish`,
      );
    }
  });
});

describe("the built Worker", () => {
  it("is one module that imports only the platform's own, and no TypeScript", () => {
    const worker = readFileSync(join(out, BUILT_WORKER), "utf8");
    const imported = [...worker.matchAll(/(?:\bfrom\s*|\bimport\s*(?:\(\s*)?)["']([^"']+)["']/g)].map(
      (match) => match[1],
    );

    expect(new Set(imported)).toEqual(new Set(["cloudflare:workers"]));
    expect(worker).not.toMatch(/\brequire\s*\(/);
  });

  it("has the settings of wrangler.jsonc, but the name and the entry point, which are a deployment's", () => {
    const tested = experimental_readRawConfig({ config: join(PACKAGE, "wrangler.jsonc") }).rawConfig;
    const built: unknown = JSON.parse(readFileSync(join(out, BUILT_SETTINGS), "utf8"));
    const { name: _name, main: _main, ...worker } = tested;

    expect(built).toEqual({ ...worker, vars: { HOST_VERSION: VERSION } });
    expect(workerSettings(VERSION)).toEqual(built);
    expect(Object.keys(Object(built)).sort()).toEqual(["compatibility_date", "durable_objects", "migrations", "vars"]);
  });

  it("deploys as it was built, in a dry run that needs no account", async () => {
    const config = deploymentFile("politburo-build-test");
    const dryOut = join(scratch, "dry-run");
    const child = spawn(
      join(PACKAGE, "node_modules", ".bin", "wrangler"),
      ["deploy", "--config", config, "--dry-run", "--outdir", dryOut],
      { cwd: scratch, env: { PATH: process.env.PATH ?? "", HOME: home, WRANGLER_SEND_METRICS: "false", CI: "true" } },
    );
    let printed = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8").on("data", (text: string) => {
        printed += text;
      });
    }
    const [code] = await once(child, "close");

    expect(printed).toContain("--dry-run: exiting now.");
    expect(code).toBe(0);
    expect(printed).toMatch(/env\.WORKSPACE \(WorkspaceObject\)\s+Durable Object/);
    // Uploaded as it is: Wrangler bundles nothing again, so the bytes are the package's.
    expect(readFileSync(join(dryOut, "worker.js"))).toEqual(readFileSync(join(out, BUILT_WORKER)));
  }, 60_000);

  // The smoke run's own test says why its last step cannot pass on the local server.
  it("passes the smoke run up to the step the local server cannot pass, as the Worker from source does", async () => {
    const worker = await unstable_startWorker({
      config: deploymentFile("politburo-build-smoke"),
      envFiles: [],
      sendMetrics: false,
      bindings: {
        OWNER_TOKEN: { type: "secret_text", value: OWNER_TOKEN },
        DEPLOYMENT_SECRET: { type: "secret_text", value: DEPLOYMENT_SECRET },
        RECEIVE_HOLD_LIMIT_MS: { type: "plain_text", value: "5000" },
      },
      dev: {
        server: { hostname: "127.0.0.1", port: 0 },
        inspector: false,
        persist: false,
        watch: false,
        remote: false,
        logLevel: "none",
      },
    });
    try {
      const child = spawn(process.execPath, [join(PACKAGE, "tools", "smoke", "smoke.ts")], {
        env: {
          PATH: process.env.PATH ?? "",
          POLITBURO_BASE_URL: (await worker.url).origin,
          POLITBURO_WORKSPACE: "smoke",
          POLITBURO_OWNER_TOKEN: OWNER_TOKEN,
        },
      });
      let printed = "";
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding("utf8").on("data", (text: string) => {
          printed += text;
        });
      }
      await once(child, "close");
      const record = printed.split("\n").filter((line) => /^\| \d+ \|/.test(line));

      expect(record).toHaveLength(17);
      expect(record.slice(0, 16).every((line) => line.includes("| pass |"))).toBe(true);
      expect(record[16]).toContain("| 17 | No handover was recorded for the listener that went away | FAIL |");

      // The owner learns the version the package was built for; a stranger learns nothing of it.
      const origin = (await worker.url).origin;
      const owner = await fetch(`${origin}/elsewhere`, { headers: { authorization: `Owner ${OWNER_TOKEN}` } });
      const stranger = await fetch(`${origin}/elsewhere`);
      await Promise.all([owner.arrayBuffer(), stranger.arrayBuffer()]);
      expect([owner.status, owner.headers.get("politburo-host-version")]).toEqual([404, VERSION]);
      expect([stranger.status, stranger.headers.get("politburo-host-version")]).toEqual([404, null]);
    } finally {
      await worker.dispose();
    }
  }, 90_000);
});
