import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { appliedTopologyAnswer, issuedEnrolmentCodeAnswer } from "@politburo/core";
import { type LoopbackServer, loopbackServer } from "@politburo/core/test-support/http-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BUILT_MAIN, buildPackage, runtimeDependencies } from "./build.ts";

// What would be published: the package is built into a folder of the test's
// own, packed with npm as the publish workflow packs it, and the tarball is
// installed into an empty folder and run there against the loopback server.
// npm runs with an empty configuration and home of the test's own, so no
// login or registry a developer keeps is read; the CLI's two dependencies
// come from the public registry under the shrinkwrap, which checks the
// integrity it records.

const run = promisify(execFile);
const VERSION = "0.1.0-test.1";
const scratch = mkdtempSync(join(tmpdir(), "politburo-build-"));
const out = join(scratch, "package");
let tarball = "";
let packed: readonly string[] = [];

/** npm with nothing of the developer's: its own home, cache and empty configuration. */
function npm(args: readonly string[], cwd: string): Promise<{ readonly stdout: string }> {
  const user = join(scratch, "user-npmrc");
  const global = join(scratch, "global-npmrc");
  for (const config of [user, global]) writeFileSync(config, "");
  return run("npm", [...args, "--registry=https://registry.npmjs.org/"], {
    cwd,
    env: {
      ...process.env,
      HOME: join(scratch, "npm-home"),
      npm_config_cache: join(scratch, "npm-cache"),
      npm_config_userconfig: user,
      npm_config_globalconfig: global,
      npm_config_update_notifier: "false",
      npm_config_fund: "false",
      npm_config_audit: "false",
    },
    timeout: 120_000,
  });
}

beforeAll(async () => {
  await buildPackage({ version: VERSION, out });
  const { stdout } = await npm(["pack", "--json", "--pack-destination", scratch], out);
  const [result]: unknown[] = JSON.parse(stdout);
  const filename = typeof result === "object" && result !== null ? Reflect.get(result, "filename") : undefined;
  const files = typeof result === "object" && result !== null ? Reflect.get(result, "files") : undefined;
  if (typeof filename !== "string" || !Array.isArray(files)) throw new Error(`npm pack said ${stdout}`);
  tarball = join(scratch, filename);
  packed = files.map((file: unknown) => String(typeof file === "object" && file !== null && Reflect.get(file, "path")));
}, 120_000);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("the packed tarball", () => {
  it("holds only the built output, the licence and the readme, beside the manifest and shrinkwrap npm needs", () => {
    expect([...packed].sort()).toEqual(["LICENSE", "README.md", BUILT_MAIN, "npm-shrinkwrap.json", "package.json"]);
  });

  it("bundles the core, so the module imports nothing of this workspace and no TypeScript", () => {
    const main = readFileSync(join(out, BUILT_MAIN), "utf8");
    expect(main.startsWith("#!/usr/bin/env node\n")).toBe(true);
    // Static imports and the dynamic one `apply` makes of yaml.
    const imported = [...main.matchAll(/(?:\bfrom |\bimport\()"([^"]+)"/g)].map((match) => match[1] ?? "");
    expect(new Set(imported.filter((specifier) => !specifier.startsWith("node:")))).toEqual(new Set(["zod", "yaml"]));
    // The text `@politburo/cli` is in the bundle on purpose, in the npx command
    // the CLI prints for itself; what must not be there is an import of it.
    expect(main).not.toMatch(/(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)["']@politburo\//);
    expect(main).not.toMatch(/from "[^"]+\.ts"/);
  });

  it("has a manifest of its own: the version given, public, with only the pinned runtime dependencies", () => {
    const manifest: unknown = JSON.parse(readFileSync(join(out, "package.json"), "utf8"));
    const source: unknown = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "package.json"), "utf8"));
    expect(manifest).toEqual({
      name: "@politburo/cli",
      version: VERSION,
      description: Reflect.get(Object(source), "description"),
      license: "Apache-2.0",
      type: "module",
      bin: { politburo: BUILT_MAIN },
      files: ["dist", "npm-shrinkwrap.json"],
      engines: { node: "^22.21.0 || ^24.0.0 || >=26.0.0" },
      repository: Reflect.get(Object(source), "repository"),
      dependencies: { yaml: "2.9.1", zod: "4.6.7" },
    });
    const shrinkwrap: unknown = JSON.parse(readFileSync(join(out, "npm-shrinkwrap.json"), "utf8"));
    expect([
      Reflect.get(Object(shrinkwrap), "version"),
      Reflect.get(Object(shrinkwrap), "packages")[""]?.version,
    ]).toEqual([VERSION, VERSION]);
  });
});

describe("the first run from the tarball, with no registry for the CLI", () => {
  let server: LoopbackServer;
  let installed = "";
  beforeAll(async () => {
    server = await loopbackServer();
    installed = join(scratch, "empty");
    mkdirSync(installed);
    await npm(["install", "--no-save", tarball], installed);
  }, 120_000);
  afterAll(() => server.close());

  /** Runs the installed CLI with an environment of the test's own. */
  async function politburo(
    argv: readonly string[],
    env: Readonly<Record<string, string>> = {},
    cwd: string = installed,
  ): Promise<string> {
    const { stdout } = await run(join(installed, "node_modules", ".bin", "politburo"), argv, {
      cwd,
      env: { PATH: process.env.PATH ?? "", HOME: join(scratch, "user-home"), ...env },
      timeout: 30_000,
    });
    return stdout;
  }

  it("prints the version it was built for", async () => {
    expect(await politburo(["--version"])).toBe(`politburo ${VERSION}\n`);
  });

  it("enrols with a code against the loopback server, status then finds the session, and the hook names the published version", async () => {
    const world = server.world("acme");
    world.host.identity.signIn("ada-credential", "ada");
    const document = { topology: "build", teams: { payments: { lead: { role: "lead" } } } };
    const person = { person: "ada-credential" } as const;
    const applied = await world.post(
      "apply_topology",
      { commandId: "apply", topology: "build", baseVersion: 0, document },
      person,
    );
    const position = appliedTopologyAnswer.parse(Reflect.get(Object(applied.body), "result")).positions[0]?.id ?? "";
    const issued = await world.post(
      "issue_enrolment_code",
      { commandId: "issue", topology: "build", position },
      person,
    );
    const code = issuedEnrolmentCodeAnswer.parse(Reflect.get(Object(issued.body), "result")).code;

    const env = { POLITBURO_URL: server.url, POLITBURO_WORKSPACE: "acme", POLITBURO_HOME: join(scratch, "state") };
    const enrolled = await politburo(["enrol"], { ...env, POLITBURO_ENROLMENT_CODE: code });
    expect(enrolled).toContain(`Enrolled as position ${position} (payments/lead)`);
    expect(await politburo(["status"], env)).toContain(position);
    // Run from the folder it is installed in, the CLI names that copy in the commands it prints for an agent, which
    // the allow rules `init` writes match (#288); run from any other folder, it names its published version.
    expect(await politburo(["hook", "session-start"], env)).toContain(
      `Now arm the listener: run \`./node_modules/.bin/politburo listen --once --position ${position}\``,
    );
    expect(await politburo(["hook", "session-start"], env, scratch)).toContain(
      `Now arm the listener: run \`npx -y @politburo/cli@${VERSION} listen --once --position ${position}\``,
    );
  }, 30_000);
});

describe("what the build refuses", () => {
  it.each(["0.0.0", "1.2", "v1.2.3", "1.2.3 ", "latest"])("refuses to build version %j", async (version) => {
    await expect(buildPackage({ version, out: join(scratch, "refused") })).rejects.toThrow(
      "is not a version to publish",
    );
  });

  it("keeps the CLI's own dependencies but the workspace's, and refuses a core dependency the CLI lacks at its version", () => {
    const cli = { dependencies: { "@politburo/core": "workspace:*", yaml: "2.9.1", zod: "4.6.7" } };
    expect(runtimeDependencies(cli, { dependencies: { zod: "4.6.7" } })).toEqual({ yaml: "2.9.1", zod: "4.6.7" });
    expect(() => runtimeDependencies(cli, { dependencies: { zod: "4.6.8" } })).toThrow(
      "The core depends on zod 4.6.8, which the CLI must declare at the same version to bundle it",
    );
    expect(() => runtimeDependencies(cli, { dependencies: { tslib: "2.0.0" } })).toThrow("The core depends on tslib");
  });
});
