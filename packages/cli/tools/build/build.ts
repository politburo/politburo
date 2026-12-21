#!/usr/bin/env node
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { build } from "esbuild";

// Builds the package that is published as @politburo/cli, and only that: the
// CLI's source with the core bundled in and the types stripped, one module
// beside a manifest written for it, the shrinkwrap, the licence and the
// readme. Running from source needs none of this; it exists only when
// publishing, and in the tests that pack and install what it builds.

const PACKAGE = join(import.meta.dirname, "..", "..");
const ROOT = join(PACKAGE, "..", "..");
/** The one module the package runs, relative to its folder. */
export const BUILT_MAIN = "dist/main.js";
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const WORKSPACE = "workspace:*";

type Manifest = Readonly<Record<string, unknown>>;

/** Builds the package for `version` into `out`, an empty or absent folder, and returns the manifest it wrote. */
export async function buildPackage(given: { readonly version: string; readonly out: string }): Promise<Manifest> {
  if (!EXACT_VERSION.test(given.version) || given.version === "0.0.0") {
    throw new Error(`"${given.version}" is not a version to publish: give one such as 1.2.3 or 1.2.3-rc.1`);
  }
  const source = readManifest(join(PACKAGE, "package.json"));
  const core = readManifest(join(PACKAGE, "..", "core", "package.json"));
  const root = readManifest(join(ROOT, "package.json"));
  const dependencies = runtimeDependencies(source, core);

  mkdirSync(join(given.out, "dist"), { recursive: true });
  // Only zod and yaml stay outside the bundle, so the tarball carries nothing of
  // this workspace but the CLI: the core is bundled in, never published alone.
  const external = Object.keys(dependencies).flatMap((name) => [name, `${name}/*`]);
  const result = await build({
    absWorkingDir: PACKAGE,
    entryPoints: ["src/main.ts"],
    outfile: join(given.out, BUILT_MAIN),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external,
    logLevel: "silent",
    legalComments: "none",
  });
  if (result.errors.length > 0 || result.warnings.length > 0) {
    throw new Error(`The bundle did not build cleanly: ${JSON.stringify([...result.errors, ...result.warnings])}`);
  }

  const manifest: Manifest = {
    name: field(source, "name"),
    version: given.version,
    description: field(source, "description"),
    license: field(source, "license"),
    type: "module",
    bin: { politburo: BUILT_MAIN },
    files: ["dist", "npm-shrinkwrap.json"],
    engines: field(root, "engines"),
    repository: field(source, "repository"),
    dependencies,
  };
  writeFileSync(join(given.out, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  // The shrinkwrap fixes the tree npx installs to the one the pin check
  // compared with the lockfile; it names the package's own version, as npm writes it.
  const shrinkwrap = readManifest(join(PACKAGE, "npm-shrinkwrap.json"));
  const packages = field(shrinkwrap, "packages");
  if (!isRecord(packages) || !isRecord(packages[""])) throw new Error("npm-shrinkwrap.json has no root package");
  const released = {
    ...shrinkwrap,
    version: given.version,
    packages: { ...packages, "": { ...packages[""], version: given.version } },
  };
  writeFileSync(join(given.out, "npm-shrinkwrap.json"), `${JSON.stringify(released, null, 2)}\n`);

  copyFileSync(join(ROOT, "LICENSE"), join(given.out, "LICENSE"));
  copyFileSync(join(PACKAGE, "README.md"), join(given.out, "README.md"));
  return manifest;
}

/**
 * The CLI's dependencies but the workspace's own, which are bundled. Every
 * dependency of the core must be one of them at the same version, since the
 * core's code lands in the bundle and imports it from the CLI's tree.
 */
export function runtimeDependencies(source: Manifest, core: Manifest): Readonly<Record<string, string>> {
  const declared = stringRecord(source, "dependencies");
  const dependencies = Object.fromEntries(Object.entries(declared).filter(([, spec]) => spec !== WORKSPACE));
  for (const [name, spec] of Object.entries(stringRecord(core, "dependencies"))) {
    if (dependencies[name] !== spec) {
      throw new Error(
        `The core depends on ${name} ${spec}, which the CLI must declare at the same version to bundle it`,
      );
    }
  }
  return dependencies;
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
    await buildPackage({ version: values.version, out: values.out });
    process.stdout.write(`Built @politburo/cli ${values.version} in ${values.out}.\n`);
  }
}
