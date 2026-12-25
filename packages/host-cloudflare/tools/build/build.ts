#!/usr/bin/env node
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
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
/** The licences of the packages bundled into the Worker but the project's own, relative to the package's folder. */
export const BUILT_NOTICES = "dist/third-party-notices.txt";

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
    metafile: true,
  });
  if (result.errors.length > 0 || result.warnings.length > 0) {
    throw new Error(`The Worker did not build cleanly: ${JSON.stringify([...result.errors, ...result.warnings])}`);
  }
  // Code bundled from another package carries that package's licence with
  // it, as MIT asks of every copy, so the package holds each one's notice.
  writeFileSync(join(out, BUILT_NOTICES), bundledNotices(Object.keys(result.metafile.inputs)));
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
 * What the package built in `out` lacks that a published one must hold: a
 * command, which a deployment runs (`deploy --dry-run` from the registry
 * first), and a shrinkwrap the manifest names, which locks the tree the
 * owners ran, Wrangler's included. Step 4 brings both. The script the publish
 * workflow runs refuses a package that lacks either, so a `host-v` tag pushed
 * before step 4 publishes nothing under a version npm never takes again; the
 * refusal sits in this build, beside the workflow, since a tag builds the
 * commit it names, and a refusal that came only with step 4 would not stop
 * a tag on an earlier commit (#393, second review). The function that builds
 * stays free of it, so the Worker's tests can build the package as it is.
 */
export function unpublishable(out: string): readonly string[] {
  const folder = resolve(out);
  const manifest = readManifest(join(folder, "package.json"));
  const bin = manifest.bin;
  const command = (typeof bin === "string" && bin !== "") || (isRecord(bin) && Object.keys(bin).length > 0);
  const files = manifest.files;
  const named = Array.isArray(files) && files.includes("npm-shrinkwrap.json");
  return [
    ...(command ? [] : ["a command"]),
    ...(named && existsSync(join(folder, "npm-shrinkwrap.json")) ? [] : ["a shrinkwrap the manifest names"]),
  ];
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

/**
 * The licence of every package an input of the bundle comes from, but the
 * project's own, which the package's LICENSE covers: each package's name
 * and version, then its licence file as it is. A bundled package with no
 * licence file is refused, since nothing could then be published for it.
 * An input is a path from the package's folder, as esbuild's metafile
 * names it, or an absolute one.
 */
export function bundledNotices(inputs: readonly string[]): string {
  const marker = `${sep}node_modules${sep}`;
  const roots = new Set<string>();
  for (const input of inputs) {
    const path = resolve(PACKAGE, input);
    const at = path.lastIndexOf(marker);
    if (at === -1) continue;
    const segments = path.slice(at + marker.length).split(sep);
    const name = segments[0]?.startsWith("@") === true ? segments.slice(0, 2) : segments.slice(0, 1);
    roots.add(join(path.slice(0, at + marker.length), ...name));
  }
  const sections = [...roots].map((root) => {
    const manifest = readManifest(join(root, "package.json"));
    const licence = entriesOf(root).find((file) => /^(licen[cs]e|copying)(\.[a-z]+)?$/i.test(file));
    if (licence === undefined) throw new Error(`The Worker bundles a package with no licence file: ${root}`);
    const text = readFileSync(join(root, licence), "utf8").trimEnd();
    return `${String(field(manifest, "name"))} ${String(field(manifest, "version"))}\n\n${text}\n`;
  });
  sections.sort();
  return `The Worker bundles these packages, whose licences follow.\n\n${sections.join("\n")}`;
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

// Run as a script, as the publish workflow runs it: node tools/build/build.ts --version 1.2.3 --out <folder>.
// It builds, then refuses, ending with 1, a package that is not one to publish.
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
    const missing = unpublishable(values.out);
    if (missing.length > 0) {
      process.stderr.write(
        `Built @politburo/host-cloudflare ${values.version} in ${values.out}, but not to publish: it lacks ${missing.join(" and ")}, which step 4 of #375 brings.\n`,
      );
      process.exitCode = 1;
    } else {
      process.stdout.write(`Built @politburo/host-cloudflare ${values.version} in ${values.out}.\n`);
    }
  }
}
