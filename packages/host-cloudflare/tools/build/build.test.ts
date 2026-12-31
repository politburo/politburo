import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { experimental_readRawConfig, unstable_startWorker } from "wrangler";
import { BUNDLED_ASSET_NOTICES } from "../../src/web-view/bundled-assets.ts";
import { checkWebView } from "../web-view-check/web-view-check.ts";
import { pageDeploys, pageVersion } from "../your-own-page/your-own-page.ts";
import {
  BUILT_COMMAND,
  BUILT_NOTICES,
  BUILT_SETTINGS,
  BUILT_WORKER,
  buildHostPackage,
  bundledNotices,
  COMMAND_NAME,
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
  it("holds only the built Worker, its settings, the command, the licence and the readme, beside the manifest, and no shrinkwrap", () => {
    expect([...packed].sort()).toEqual([
      "LICENSE",
      "README.md",
      BUILT_COMMAND,
      BUILT_NOTICES,
      BUILT_SETTINGS,
      BUILT_WORKER,
      "package.json",
    ]);
  });

  it("has a command that imports only Node's own modules, and runs from the package as it was built", async () => {
    const command = readFileSync(join(out, BUILT_COMMAND), "utf8");
    expect(command.startsWith("#!/usr/bin/env node\n")).toBe(true);
    const imports = [...command.matchAll(/^import .* from "([^"]+)";$/gm)].map((match) => match[1]);
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.filter((path) => !path?.startsWith("node:"))).toEqual([]);
    // Its usage error needs no Wrangler and no account, and names the version the package was built for.
    const usage = await run(process.execPath, [join(out, BUILT_COMMAND)], { env: { PATH: "", HOME: home } }).catch(
      (error: unknown) => error,
    );
    expect(Reflect.get(Object(usage), "code")).toBe(2);
    expect(String(Reflect.get(Object(usage), "stderr"))).toContain("The one command is deploy.");
    // A newcomer's first try lists the options and ends with 0, again needing no Wrangler.
    const help = await run(process.execPath, [join(out, BUILT_COMMAND), "deploy", "--help"], {
      env: { PATH: "", HOME: home },
    });
    expect(help.stdout).toContain("--tell-webhook-file <path>");
    expect(help.stderr).toBe("");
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

  it("carries the licences of the web view's scripts, which the Worker holds as text", () => {
    const notices = readFileSync(join(out, BUILT_NOTICES), "utf8");
    expect(notices).toContain(BUNDLED_ASSET_NOTICES);
    expect(notices).toContain("@hotwired/turbo ");
    expect(notices).toContain("@hotwired/stimulus ");
    expect(notices).toMatch(/^hono \d/m);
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
      bin: { [COMMAND_NAME]: BUILT_COMMAND },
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
      const built = await run(
        process.execPath,
        [join(import.meta.dirname, "build.ts"), "--version", VERSION, "--out", name],
        {
          cwd: elsewhere,
          env: { PATH: process.env.PATH ?? "", HOME: home },
        },
      );
      expect(built.stdout).toBe(`Built @politburo/host-cloudflare ${VERSION} in ${name}.\n`);

      for (const file of ["package.json", BUILT_COMMAND, BUILT_NOTICES, BUILT_SETTINGS, BUILT_WORKER]) {
        expect(existsSync(join(elsewhere, name, file)), file).toBe(true);
      }
      expect(existsSync(strayed)).toBe(false);
    } finally {
      rmSync(strayed, { recursive: true, force: true });
    }
  }, 60_000);

  it("is one to publish as it is built, and not once its command is hollow or it carries a shrinkwrap", () => {
    expect(unpublishable(out)).toEqual([]);
    expect(existsSync(join(out, "npm-shrinkwrap.json"))).toBe(false);

    const manifest: unknown = JSON.parse(readFileSync(join(out, "package.json"), "utf8"));
    const given = (
      name: string,
      edit: Readonly<Record<string, unknown>>,
      shrinkwrap: "none" | "held" = "none",
      command: "kept" | "absent" | "folder" = "kept",
    ): string => {
      const folder = join(scratch, `publishable-${name}`);
      mkdirSync(join(folder, "dist"), { recursive: true });
      writeFileSync(join(folder, "package.json"), JSON.stringify({ ...Object(manifest), ...edit }));
      if (shrinkwrap === "held") writeFileSync(join(folder, "npm-shrinkwrap.json"), "{}");
      if (command === "kept") writeFileSync(join(folder, BUILT_COMMAND), "");
      if (command === "folder") mkdirSync(join(folder, BUILT_COMMAND));
      return folder;
    };
    const command = ["it lacks a command that names a file the package holds"];
    const held = ["it holds a shrinkwrap"];
    const named = ["its manifest names a shrinkwrap"];

    expect(unpublishable(given("whole", {}))).toEqual([]);
    expect(unpublishable(given("bin-path", { bin: BUILT_COMMAND }))).toEqual([]);
    expect(unpublishable(given("no-bin", { bin: undefined }))).toEqual(command);
    expect(unpublishable(given("empty-bin", { bin: {} }))).toEqual(command);
    expect(unpublishable(given("blank-bin", { bin: "" }))).toEqual(command);
    expect(unpublishable(given("blank-path", { bin: { [COMMAND_NAME]: "" } }))).toEqual(command);
    expect(unpublishable(given("number-path", { bin: { [COMMAND_NAME]: 1 } }))).toEqual(command);
    expect(unpublishable(given("unbuilt", {}, "none", "absent"))).toEqual(command);
    expect(unpublishable(given("folder", {}, "none", "folder"))).toEqual(command);
    expect(
      unpublishable(given("one-unbuilt", { bin: { [COMMAND_NAME]: BUILT_COMMAND, other: "dist/other.js" } })),
    ).toEqual(command);
    // npm installs a registry package's shrinkwrap whole, every platform's entries
    // fetched (#442), so one is refused whether the folder holds it or `files` names it.
    expect(unpublishable(given("held", {}, "held"))).toEqual(held);
    expect(unpublishable(given("named", { files: ["dist", "npm-shrinkwrap.json"] }))).toEqual(named);
    expect(unpublishable(given("held-and-named", { files: ["dist", "npm-shrinkwrap.json"] }, "held"))).toEqual([
      ...held,
      ...named,
    ]);
    expect(unpublishable(given("files-a-string", { files: "npm-shrinkwrap.json" }))).toEqual([]);
    expect(unpublishable(given("all-three", { bin: undefined, files: ["npm-shrinkwrap.json"] }, "held"))).toEqual([
      ...command,
      ...held,
      ...named,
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

// Parse the finished JS. Kysely's examples and SQL strings contain both
// "import" and "from". Keep every path external so even a relative import
// shows up here instead of getting bundled into the test.
async function workerImports(worker: string): Promise<string[]> {
  const paths: string[] = [];
  const result = await build({
    stdin: { contents: worker, loader: "js" },
    bundle: true,
    treeShaking: false,
    platform: "neutral",
    format: "esm",
    write: false,
    plugins: [
      {
        name: "record-imports",
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, ({ path }) => {
            paths.push(path);
            return { path, external: true };
          });
        },
      },
    ],
  });
  expect(result.warnings).toEqual([]);
  return paths;
}

describe("the built Worker", () => {
  it("counts static and dynamic imports and re-exports, ignoring SQL and comments", async () => {
    const imports = await workerImports(`
      // import "comment"
      console.log('select * from "person"');
      import "node:crypto";
      export { value } from "./other.js";
      await import("package");
    `);
    expect(imports.sort()).toEqual(["./other.js", "node:crypto", "package"]);
  });

  it("is one module that imports only the platform's own, and no TypeScript", async () => {
    const worker = readFileSync(join(out, BUILT_WORKER), "utf8");
    const imported = await workerImports(worker);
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
    expect(printed).toMatch(/env\.DIRECTORY \(DirectoryObject\)\s+Durable Object/);
    // Uploaded as it is: Wrangler bundles nothing again, so the bytes are the package's.
    expect(readFileSync(join(dryOut, "worker.js"))).toEqual(readFileSync(join(out, BUILT_WORKER)));
  }, 60_000);

  it("runs docs/your-own.md's dry run as the page shows it, as installed beside the Wrangler it pins", async () => {
    // As npm installs it: the package as built, with its one dependency in its own node_modules, found from there.
    const installed = join(scratch, "installed");
    cpSync(out, installed, { recursive: true });
    mkdirSync(join(installed, "node_modules"));
    symlinkSync(realpathSync(join(PACKAGE, "node_modules", "wrangler")), join(installed, "node_modules", "wrangler"));
    const dry = pageDeploys().filter(({ args }) => args.includes("--dry-run"));
    expect(dry.map(({ shown }) => shown !== undefined)).toEqual([true]);
    const [{ args, shown } = { args: [] }] = dry;

    const ran = await run(process.execPath, [join(installed, BUILT_COMMAND), ...args], {
      cwd: scratch,
      env: { PATH: process.env.PATH ?? "", HOME: home, WRANGLER_SEND_METRICS: "false", CI: "true" },
    });

    // The page names the version it pins, this test the one it built.
    expect(ran.stdout.split(VERSION).join(pageVersion())).toBe(`${(shown ?? []).join("\n")}\n`);
    expect(existsSync(join(home, ".config", "politburo"))).toBe(false);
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
        // The run pauses 6 seconds on this machine, and its first receive asks to be held for two pauses.
        RECEIVE_HOLD_LIMIT_MS: { type: "plain_text", value: "50000" },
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

      // The built Worker serves the web view's page and the assets bundled into it, with no asset binding (#642).
      expect(await checkWebView({ fetch, baseUrl: origin })).toBeUndefined();
    } finally {
      await worker.dispose();
    }
    // Six pauses of 6 seconds, as the smoke run's own test has.
  }, 150_000);
});
