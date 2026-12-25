#!/usr/bin/env node
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { build } from "esbuild";
import { experimental_readRawConfig } from "wrangler";
import { isReleaseVersion } from "../../src/release-version/release-version.ts";

// Builds the package that would be published as @politburo/host-cloudflare
// (#375, step 2): the Worker as one module with the core and Zod bundled in,
// the Worker's own settings beside it, and a manifest that names Wrangler, to
// deploy them, as its one dependency. Running from source needs none of this;
// it exists only when publishing, and in the tests that pack what it builds.

const PACKAGE = join(import.meta.dirname, "..", "..");
const ROOT = join(PACKAGE, "..", "..");
/** The Worker's one module, relative to the package's folder. */
export const BUILT_WORKER = "dist/worker.js";
/** The Worker's own settings, relative to the package's folder: what a deployment's file must hold as wrangler.jsonc does. */
export const BUILT_SETTINGS = "dist/worker-settings.json";

type Manifest = Readonly<Record<string, unknown>>;

/**
 * Builds the package for `version` into `out`, an empty or absent folder, and returns the manifest it wrote.
 * A folder that holds anything is refused, since the manifest publishes all of `dist`, and a relative `out`
 * is read from the working folder, as esbuild, which runs from the package's folder, would not.
 */
export async function buildHostPackage(given: { readonly version: string; readonly out: string }): Promise<Manifest> {
  // The Worker tells the owner only a release's version, so a package is built for no other (#375, step 1).
  if (!isReleaseVersion(given.version) || given.version === "0.0.0") {
    throw new Error(`"${given.version}" is not a version to publish: give one such as 1.2.3 or 1.2.3-rc.1`);
  }
  const out = resolve(given.out);
  if (entriesOf(out).length > 0) throw new Error(`${out} is not empty: build into an empty or absent folder`);
  const source = readManifest(join(PACKAGE, "package.json"));
  const root = readManifest(join(ROOT, "package.json"));
  const wrangler = stringRecord(source, "devDependencies").wrangler;
  // The pin check holds every dependency to an exact version, so the package names the Wrangler its tests ran.
  if (wrangler === undefined) throw new Error("The host declares no wrangler to deploy with");

  mkdirSync(join(out, "dist"), { recursive: true });
  // Everything but the platform's own modules is bundled, so the Worker a
  // deployment uploads is this file as it is, with nothing resolved at deploy.
  const result = await build({
    absWorkingDir: PACKAGE,
    entryPoints: ["src/index.ts"],
    outfile: join(out, BUILT_WORKER),
    bundle: true,
    platform: "neutral",
    format: "esm",
    target: "es2024",
    conditions: ["workerd", "worker", "browser"],
    mainFields: ["module", "main"],
    external: ["cloudflare:*"],
    logLevel: "silent",
    legalComments: "none",
  });
  if (result.errors.length > 0 || result.warnings.length > 0) {
    throw new Error(`The Worker did not build cleanly: ${JSON.stringify([...result.errors, ...result.warnings])}`);
  }
  writeFileSync(join(out, BUILT_SETTINGS), `${JSON.stringify(workerSettings(given.version), null, 2)}\n`);

  const manifest: Manifest = {
    name: field(source, "name"),
    version: given.version,
    description: field(source, "description"),
    license: field(source, "license"),
    type: "module",
    files: ["dist"],
    engines: field(root, "engines"),
    repository: field(source, "repository"),
    dependencies: { wrangler },
  };
  writeFileSync(join(out, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  copyFileSync(join(ROOT, "LICENSE"), join(out, "LICENSE"));
  copyFileSync(join(PACKAGE, "README.md"), join(out, "README.md"));
  return manifest;
}

/**
 * The Worker's own settings for `version`: every key of wrangler.jsonc,
 * which the tests run, but the Worker's name and entry point, which belong
 * to a deployment, and `HOST_VERSION`, so the deployment tells its owner
 * the version it runs (#375, step 1).
 */
export function workerSettings(version: string): Readonly<Record<string, unknown>> {
  const { rawConfig } = experimental_readRawConfig({ config: join(PACKAGE, "wrangler.jsonc") });
  const tested = Object.entries(rawConfig).filter(([key]) => key !== "name" && key !== "main");
  return { ...Object.fromEntries(tested), vars: { ...rawConfig.vars, HOST_VERSION: version } };
}

function entriesOf(folder: string): readonly string[] {
  try {
    return readdirSync(folder);
  } catch (error) {
    if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") return [];
    throw error;
  }
}

function readManifest(path: string): Manifest {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(parsed)) throw new Error(`${path} is not a JSON object`);
  return parsed;
}

function field(manifest: Manifest, key: string): unknown {
  const value = manifest[key];
  if (value === undefined) throw new Error(`The manifest has no ${key}`);
  return value;
}

function stringRecord(manifest: Manifest, key: string): Readonly<Record<string, string>> {
  const value = manifest[key] ?? {};
  if (!isRecord(value)) throw new Error(`${key} is not an object`);
  const entries = Object.entries(value);
  const strings = entries.flatMap(([name, spec]) => (typeof spec === "string" ? [[name, spec] as const] : []));
  if (strings.length !== entries.length) throw new Error(`${key} holds a value that is not a string`);
  return Object.fromEntries(strings);
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Run as a script: node tools/build/build.ts --version 1.2.3 --out <folder>
if (process.argv[1] === import.meta.filename) {
  const { values } = parseArgs({
    options: { version: { type: "string" }, out: { type: "string" } },
    strict: true,
  });
  if (values.version === undefined || values.out === undefined) {
    process.stderr.write("usage: build.ts --version <version> --out <folder>\n");
    process.exitCode = 2;
  } else {
    await buildHostPackage({ version: values.version, out: values.out });
    process.stdout.write(`Built @politburo/host-cloudflare ${values.version} in ${values.out}.\n`);
  }
}
