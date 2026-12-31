#!/usr/bin/env node
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { build } from "esbuild";
import { experimental_readRawConfig } from "wrangler";
import { isReleaseVersion } from "../../src/release-version/release-version.ts";
import { BUNDLED_ASSET_NOTICES } from "../../src/web-view/bundled-assets.ts";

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
/** The deploy command, relative to the package's folder: the package's one command. */
export const BUILT_COMMAND = "dist/deploy.js";
/** The command's name, which `npx @politburo/host-cloudflare` runs, as the package's only one. */
export const COMMAND_NAME = "politburo-host-cloudflare";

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
    // The workerd export of @better-auth/utils selects node:crypto.
    // Use its portable import as Wrangler does without Node compatibility.
    conditions: ["worker", "browser"],
    mainFields: ["module", "main"],
    external: ["cloudflare:*"],
    logLevel: "silent",
    legalComments: "none",
    metafile: true,
  });
  if (result.errors.length > 0 || result.warnings.length > 0) {
    throw new Error(`The Worker did not build cleanly: ${JSON.stringify([...result.errors, ...result.warnings])}`);
  }
  // The command runs in Node and starts the Wrangler the package depends on,
  // so nothing but its own code and Node's modules goes into it.
  const command = await build({
    absWorkingDir: PACKAGE,
    entryPoints: ["tools/deploy/main.ts"],
    outfile: join(out, BUILT_COMMAND),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    packages: "external",
    logLevel: "silent",
    legalComments: "none",
    metafile: true,
  });
  if (command.errors.length > 0 || command.warnings.length > 0) {
    throw new Error(`The command did not build cleanly: ${JSON.stringify([...command.errors, ...command.warnings])}`);
  }
  const imported = Object.values(command.metafile.outputs).flatMap((output) => output.imports.map((each) => each.path));
  const beyondNode = imported.filter((path) => !path.startsWith("node:"));
  if (beyondNode.length > 0)
    throw new Error(`The command imports what the package does not hold: ${beyondNode.join(", ")}`);
  // Code bundled from another package carries that package's licence with
  // it, as MIT asks of every copy, so the package holds each one's notice.
  // The web view's scripts come in as text in a generated module, which
  // esbuild cannot trace to their packages, so their notices come with it.
  writeFileSync(
    join(out, BUILT_NOTICES),
    `${bundledNotices([...Object.keys(result.metafile.inputs), ...Object.keys(command.metafile.inputs)])}\n${BUNDLED_ASSET_NOTICES}`,
  );
  writeFileSync(join(out, BUILT_SETTINGS), `${JSON.stringify(workerSettings(given.version), null, 2)}\n`);

  const manifest: Manifest = {
    name: field(source, "name"),
    version: given.version,
    description: field(source, "description"),
    license: field(source, "license"),
    type: "module",
    bin: { [COMMAND_NAME]: BUILT_COMMAND },
    files: ["dist"],
    engines: field(root, "engines"),
    repository: field(source, "repository"),
    dependencies: { wrangler },
  };
  writeFileSync(join(out, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  copyFileSync(join(ROOT, "LICENSE"), join(out, "LICENSE"));
  // The package's own readme, for someone deploying from the registry; the source's is for a checkout.
  copyFileSync(join(import.meta.dirname, "package-readme.md"), join(out, "README.md"));
  return manifest;
}

/** The file npm reads as a package's own lockfile, which it publishes when `files` names it. */
const SHRINKWRAP = "npm-shrinkwrap.json";

/**
 * What keeps the package built in `out` from being published, each said as
 * the end of a sentence about the package. It must have a command that names
 * a file the package holds, which a deployment runs (`deploy --dry-run` from
 * the registry first). It must hold no shrinkwrap, and its manifest must not
 * name one: npm installs a registry package's shrinkwrap whole, fetching
 * every platform's esbuild, sharp and workerd before it leaves out the ones
 * for other platforms, which a package from a file never shows (#442). The
 * script the publish workflow runs refuses a package with any of them. The
 * refusal sits in this build, beside the workflow, since a tag builds the
 * commit it names (#393, second review), and it reads what was built rather
 * than trusting the build to have written it, so a manifest whose command
 * names nothing is refused as a missing one is (#375, step 4).
 */
export function unpublishable(out: string): readonly string[] {
  const folder = resolve(out);
  const manifest = readManifest(join(folder, "package.json"));
  const files = manifest.files;
  const commands = commandsOf(manifest);
  return [
    ...(commands.length === 0 || commands.some((path) => !isFile(join(folder, path)))
      ? ["it lacks a command that names a file the package holds"]
      : []),
    ...(existsSync(join(folder, SHRINKWRAP)) ? ["it holds a shrinkwrap"] : []),
    ...(Array.isArray(files) && files.includes(SHRINKWRAP) ? ["its manifest names a shrinkwrap"] : []),
  ];
}

/** The paths a manifest's `bin` names, a string being one command named for the package; none for anything else. */
function commandsOf(manifest: Manifest): readonly string[] {
  const bin = manifest.bin;
  if (typeof bin === "string") return bin === "" ? [] : [bin];
  if (!isRecord(bin)) return [];
  const paths = Object.values(bin);
  return paths.every((path) => typeof path === "string" && path !== "") ? paths.map(String) : [""];
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch (error) {
    if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") return false;
    throw error;
  }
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
    const problems = unpublishable(values.out);
    if (problems.length > 0) {
      process.stderr.write(
        `Built @politburo/host-cloudflare ${values.version} in ${values.out}, but not to publish: ${problems.join(", and ")}.\n`,
      );
      process.exitCode = 1;
    } else {
      process.stdout.write(`Built @politburo/host-cloudflare ${values.version} in ${values.out}.\n`);
    }
  }
}
