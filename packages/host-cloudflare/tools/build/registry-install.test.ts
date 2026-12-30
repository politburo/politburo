import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { buildHostPackage } from "./build.ts";

// An install of the built package as from the npm registry (#442). npm treats
// a package from the registry otherwise than one from a file: it reads the
// registry's record of the package, and when that says the package has a
// shrinkwrap, npm installs the shrinkwrap's whole tree, every platform's
// esbuild, sharp and workerd among it, where a tarball from a file shows
// none of this. So the test serves the package's own record and tarball from
// a registry on the loopback, saying of it what npm's registry says,
// `_hasShrinkwrap` included, and answers for every other package from what
// pnpm's lockfile records of it, with a small tarball of its own making in
// place of the real one, so nothing large is downloaded and nothing reaches
// the public registry. It counts the tarballs npm asks for, and fails on one
// for another platform than the one it runs on.
//
// It runs the npm this package pins, the one the publish workflow packs with:
// npm 10, which Node 22 ships, leaves the other platforms' entries of a
// shrinkwrap alone, and npm 11, which Node 24 ships, fetches every one of them.

const run = promisify(execFile);
const NPM_BIN = join(import.meta.dirname, "..", "..", "node_modules", "npm", "bin");
const ROOT = join(import.meta.dirname, "..", "..", "..", "..");
const NAME = "@politburo/host-cloudflare";
const VERSION = "0.1.0-registry.1";
const scratch = mkdtempSync(join(tmpdir(), "politburo-host-registry-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type Platform = {
  readonly os?: readonly string[];
  readonly cpu?: readonly string[];
  readonly libc?: readonly string[];
};

/** A package as the lockfile records it, at one version. */
type Locked = Platform & {
  readonly name: string;
  readonly version: string;
  readonly dependencies: Readonly<Record<string, string>>;
  readonly optionalDependencies: Readonly<Record<string, string>>;
  readonly peerDependencies: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta: Readonly<Record<string, unknown>>;
  readonly hasBin: boolean;
};

type Asked = { readonly kind: "record" | "tarball" | "other"; readonly name: string; readonly version?: string };

function record(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};
}

function strings(value: unknown): Readonly<Record<string, string>> {
  return Object.fromEntries(Object.entries(record(value)).map(([key, each]) => [key, String(each)]));
}

function list(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) ? value.map(String) : undefined;
}

/** Every package of pnpm's lockfile, by name and then version, with its dependencies as its first snapshot resolves them. */
function lockedPackages(): ReadonlyMap<string, ReadonlyMap<string, Locked>> {
  const lock = record(parse(readFileSync(join(ROOT, "pnpm-lock.yaml"), "utf8")));
  const snapshots = record(lock.snapshots);
  const byName = new Map<string, Map<string, Locked>>();
  for (const [key, value] of Object.entries(record(lock.packages))) {
    const at = key.indexOf("@", 1);
    const name = key.slice(0, at);
    const version = key.slice(at + 1);
    const own = record(value);
    const snapshot = record(
      snapshots[key] ?? Object.entries(snapshots).find(([each]) => each.startsWith(`${key}(`))?.[1],
    );
    const peers = strings(own.peerDependencies);
    // A snapshot names the version it resolved, a peer's resolution after it in brackets, or an alias as
    // `name@version`, which a manifest writes `npm:name@version`; a peer it satisfied stays a peer.
    const specs = (field: unknown) =>
      Object.fromEntries(
        Object.entries(strings(field))
          .filter(([dependency]) => !Object.hasOwn(peers, dependency))
          .map(([dependency, resolved]) => {
            const plain = resolved.split("(")[0] ?? "";
            return [dependency, /^@?[^@]+@/.test(plain) ? `npm:${plain}` : plain];
          }),
      );
    const [os, cpu, libc] = [list(own.os), list(own.cpu), list(own.libc)];
    const platform: Platform = {
      ...(os === undefined ? {} : { os }),
      ...(cpu === undefined ? {} : { cpu }),
      ...(libc === undefined ? {} : { libc }),
    };
    const versions = byName.get(name) ?? new Map<string, Locked>();
    versions.set(version, {
      name,
      version,
      ...platform,
      dependencies: specs(snapshot.dependencies),
      optionalDependencies: specs(snapshot.optionalDependencies),
      peerDependencies: peers,
      peerDependenciesMeta: record(own.peerDependenciesMeta),
      hasBin: own.hasBin === true,
    });
    byName.set(name, versions);
  }
  return byName;
}

/** The C library npm takes this machine to have, as npm-install-checks reads it: glibc when Node reports one. */
function runningLibc(): string | undefined {
  if (process.platform !== "linux") return undefined;
  const report = process.report.getReport();
  const header = typeof report === "object" ? Reflect.get(report, "header") : undefined;
  return typeof header === "object" && header !== null && Reflect.get(header, "glibcVersionRuntime") !== undefined
    ? "glibc"
    : "musl";
}

/** Whether a list such as a package's `os` admits `value`, as npm reads one: `!name` refuses a name, and no list admits all. */
function admits(listed: readonly string[] | undefined, value: string | undefined): boolean {
  if (listed === undefined) return true;
  if (value === undefined) return false;
  if (listed.includes(`!${value}`)) return false;
  const named = listed.filter((each) => !each.startsWith("!"));
  return named.length === 0 || named.includes(value);
}

/** Whether a package is for this machine, or for none in particular. */
function forHere(locked: Platform): boolean {
  return (
    admits(locked.os, process.platform) &&
    admits(locked.cpu, process.arch) &&
    (locked.libc === undefined || admits(locked.libc, runningLibc()))
  );
}

/** A ustar archive of `files` under `package/`, gzipped, as a registry's tarball is. */
function tarball(files: Readonly<Record<string, string>>): Buffer {
  const blocks: Buffer[] = [];
  for (const [path, text] of Object.entries(files)) {
    const data = Buffer.from(text, "utf8");
    const header = Buffer.alloc(512);
    header.write(`package/${path}`, 0, 100, "utf8");
    header.write("0000755\0", 100, "ascii");
    header.write("0000000\0", 108, "ascii");
    header.write("0000000\0", 116, "ascii");
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, "ascii");
    header.write("00000000000\0", 136, "ascii");
    header.write("        ", 148, "ascii");
    header.write("0", 156, "ascii");
    header.write("ustar\0", 257, "ascii");
    header.write("00", 263, "ascii");
    const sum = header.reduce((total, byte) => total + byte, 0);
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

function integrity(bytes: Buffer): string {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

/** The commands of a package installed in pnpm's store, read from its manifest there; none for one not installed. */
function binOf(name: string, version: string): Readonly<Record<string, string>> {
  const store = join(ROOT, "node_modules", ".pnpm");
  const prefix = `${name.replace("/", "+")}@${version}`;
  const folder = readdirSync(store).find((entry) => entry === prefix || entry.startsWith(`${prefix}_`));
  if (folder === undefined) return {};
  const bin = record(JSON.parse(readFileSync(join(store, folder, "node_modules", name, "package.json"), "utf8"))).bin;
  if (typeof bin === "string") return { [name.split("/").at(-1) ?? name]: bin };
  return strings(bin);
}

/** A package that stands in for the one the lockfile records: its manifest, and a command for each it has that only says so. */
function standIn(locked: Locked): Buffer {
  const bin = locked.hasBin ? binOf(locked.name, locked.version) : {};
  const manifest = {
    name: locked.name,
    version: locked.version,
    dependencies: locked.dependencies,
    optionalDependencies: locked.optionalDependencies,
    peerDependencies: locked.peerDependencies,
    peerDependenciesMeta: locked.peerDependenciesMeta,
    ...(locked.os === undefined ? {} : { os: locked.os }),
    ...(locked.cpu === undefined ? {} : { cpu: locked.cpu }),
    ...(locked.libc === undefined ? {} : { libc: locked.libc }),
    bin,
  };
  return tarball({
    "package.json": JSON.stringify(manifest),
    ...Object.fromEntries(
      Object.values(bin).map((path) => [
        path.replace(/^\.\//, ""),
        `#!/usr/bin/env node\nprocess.stdout.write("${locked.name} ${locked.version} stands in here\\n");\n`,
      ]),
    ),
  });
}

/** A registry on the loopback: the package's own record and tarball, and every other package from the lockfile. */
async function registry(given: {
  readonly locked: ReadonlyMap<string, ReadonlyMap<string, Locked>>;
  readonly packed: Buffer;
  readonly manifest: Readonly<Record<string, unknown>>;
  readonly hasShrinkwrap: boolean;
}): Promise<{ readonly url: string; readonly asked: readonly Asked[]; readonly server: Server }> {
  const { locked } = given;
  const asked: Asked[] = [];
  const made = new Map<string, Buffer>();
  const standInFor = (each: Locked): Buffer => {
    const key = `${each.name}@${each.version}`;
    const kept = made.get(key);
    if (kept !== undefined) return kept;
    const bytes = standIn(each);
    made.set(key, bytes);
    return bytes;
  };
  const tarballPath = (name: string, version: string) => `/${name}/-/${name.split("/").at(-1)}-${version}.tgz`;
  let origin = "";
  const server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url ?? "/", "http://registry").pathname);
    const send = (status: number, body: Buffer | string, type = "application/json") => {
      response.writeHead(status, { "content-type": type, "content-length": Buffer.byteLength(body) });
      response.end(body);
    };
    const tarballAt = path.indexOf("/-/");
    if (request.method === "GET" && tarballAt > 0) {
      const name = path.slice(1, tarballAt);
      const file = path.slice(tarballAt + 3);
      const version = file.slice(`${name.split("/").at(-1)}-`.length, -".tgz".length);
      asked.push({ kind: "tarball", name, version });
      if (name === NAME && version === VERSION) return send(200, given.packed, "application/octet-stream");
      const each = locked.get(name)?.get(version);
      return each === undefined
        ? send(404, '{"error":"not found"}')
        : send(200, standInFor(each), "application/octet-stream");
    }
    const name = path.slice(1);
    if (request.method !== "GET") {
      asked.push({ kind: "other", name: `${request.method ?? ""} ${path}` });
      return send(404, '{"error":"not found"}');
    }
    asked.push({ kind: "record", name });
    if (name === NAME) {
      // What npm's registry keeps of a version: its manifest as published, whether its tarball holds a
      // shrinkwrap, and where to fetch the tarball, with its integrity.
      const version = {
        ...given.manifest,
        _hasShrinkwrap: given.hasShrinkwrap,
        dist: { tarball: `${origin}${tarballPath(NAME, VERSION)}`, integrity: integrity(given.packed) },
      };
      return send(200, JSON.stringify({ name, "dist-tags": { latest: VERSION }, versions: { [VERSION]: version } }));
    }
    const versions = locked.get(name);
    if (versions === undefined) return send(404, '{"error":"not found"}');
    const entries = [...versions.values()].map((each) => {
      const bin = each.hasBin ? binOf(each.name, each.version) : {};
      return [
        each.version,
        {
          name,
          version: each.version,
          dependencies: each.dependencies,
          optionalDependencies: each.optionalDependencies,
          peerDependencies: each.peerDependencies,
          peerDependenciesMeta: each.peerDependenciesMeta,
          ...(each.os === undefined ? {} : { os: each.os }),
          ...(each.cpu === undefined ? {} : { cpu: each.cpu }),
          ...(each.libc === undefined ? {} : { libc: each.libc }),
          bin,
          _hasShrinkwrap: false,
          dist: {
            tarball: `${origin}${tarballPath(name, each.version)}`,
            integrity: integrity(standInFor(each)),
          },
        },
      ] as const;
    });
    const latest = entries.at(-1)?.[0] ?? "";
    return send(200, JSON.stringify({ name, "dist-tags": { latest }, versions: Object.fromEntries(entries) }));
  });
  server.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const address = server.address();
  origin = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
  return { url: `${origin}/`, asked, server };
}

/** An environment of the test's own for npm: a home, a cache and empty config files, and no way to the public registry. */
function npmEnvironment(name: string): Readonly<Record<string, string>> {
  const at = join(scratch, name);
  mkdirSync(join(at, "home"), { recursive: true });
  writeFileSync(join(at, "npmrc"), "");
  writeFileSync(join(at, "global-npmrc"), "");
  return {
    PATH: process.env.PATH ?? "",
    HOME: join(at, "home"),
    npm_config_cache: join(at, "cache"),
    // No credential reaches npm: its config files are the test's own, and empty.
    npm_config_userconfig: join(at, "npmrc"),
    npm_config_globalconfig: join(at, "global-npmrc"),
    npm_config_update_notifier: "false",
    npm_config_fund: "false",
    npm_config_audit: "false",
    npm_config_fetch_retries: "0",
    // Every request but one to the registry on the loopback goes to a proxy that refuses each connection, so a
    // request that escaped the test, as one to the public registry would, fails at once.
    npm_config_https_proxy: "http://127.0.0.1:9",
    npm_config_proxy: "http://127.0.0.1:9",
    npm_config_noproxy: "127.0.0.1",
  };
}

/** A child's exit code and everything it printed, whether it ended with 0 or not. */
function outcome(
  running: Promise<{ readonly stdout: string; readonly stderr: string }>,
): Promise<{ readonly code: number; readonly output: string }> {
  return running.then(
    ({ stdout, stderr }) => ({ code: 0, output: `${stdout}${stderr}` }),
    (error: unknown) => ({
      code: Number(Reflect.get(Object(error), "code") ?? 1),
      output: `${String(Reflect.get(Object(error), "stdout") ?? "")}${String(Reflect.get(Object(error), "stderr") ?? "")}`,
    }),
  );
}

let lockfile: ReadonlyMap<string, ReadonlyMap<string, Locked>> = new Map();
let asked: readonly Asked[] = [];
let installed: { readonly code: number; readonly output: string } = { code: -1, output: "" };
let npmCache = "";
let server: Server | undefined;
let registryUrl = "";

beforeAll(async () => {
  const out = join(scratch, "package");
  await buildHostPackage({ version: VERSION, out });
  const packing = npmEnvironment("pack");
  const destination = join(scratch, "packed");
  mkdirSync(destination);
  const { stdout } = await run(
    process.execPath,
    [join(NPM_BIN, "npm-cli.js"), "pack", "--json", "--pack-destination", destination],
    {
      cwd: out,
      env: packing,
    },
  );
  const [result]: unknown[] = JSON.parse(stdout);
  const files = Reflect.get(Object(result), "files");
  const filename = String(Reflect.get(Object(result), "filename"));
  const paths = Array.isArray(files) ? files.map((file: unknown) => String(Reflect.get(Object(file), "path"))) : [];
  const manifest = record(JSON.parse(readFileSync(join(out, "package.json"), "utf8")));
  // The lockfile is parsed once, here, for the registry and every test: parsing it again for each request
  // a test counts took long enough, once the lockfile grew, to pass the test's time limit.
  lockfile = lockedPackages();
  const served = await registry({
    locked: lockfile,
    packed: readFileSync(join(destination, filename)),
    manifest,
    hasShrinkwrap: paths.includes("npm-shrinkwrap.json"),
  });
  server = served.server;
  asked = served.asked;
  registryUrl = served.url;

  // What a person runs, as the readme says: npx fetches the package and its tree, then runs its command.
  const env = npmEnvironment("npx");
  npmCache = env.npm_config_cache ?? "";
  const folder = join(scratch, "run");
  mkdirSync(folder);
  installed = await outcome(
    run(
      process.execPath,
      [
        join(NPM_BIN, "npx-cli.js"),
        "--yes",
        "--registry",
        registryUrl,
        "--prefer-online",
        `${NAME}@${VERSION}`,
        "deploy",
        "--name",
        "registry-check",
        "--dry-run",
      ],
      { cwd: folder, env, timeout: 120_000 },
    ),
  );
}, 180_000);
afterAll(() => server?.close());

describe("an install of the host's package from a registry", () => {
  it("runs the npm the publish workflow packs with", () => {
    const pinned = strings(
      record(JSON.parse(readFileSync(join(ROOT, "packages", "host-cloudflare", "package.json"), "utf8")))
        .devDependencies,
    ).npm;
    const workflow = readFileSync(join(ROOT, ".github", "workflows", "publish-host.yml"), "utf8");
    expect(workflow).toContain(`npm install --global --ignore-scripts npm@${pinned ?? "unpinned"}\n`);
  });

  it("fetches no package for another platform, and the ones for this platform it needs", () => {
    const tarballs = asked.filter((each) => each.kind === "tarball");
    const platformOf = (each: Asked) => lockfile.get(each.name)?.get(each.version ?? "");
    const foreign = tarballs.filter((each) => {
      const found = platformOf(each);
      return found !== undefined && !forHere(found);
    });
    const own = tarballs.filter((each) => {
      const found = platformOf(each);
      return found !== undefined && (found.os !== undefined || found.cpu !== undefined) && forHere(found);
    });

    expect(
      foreign.map((each) => `${each.name}@${each.version ?? ""}`),
      installed.output,
    ).toEqual([]);
    // The count sees the packages that are for one platform: this one's workerd is among those fetched.
    expect(
      own.some((each) => each.name.startsWith("@cloudflare/workerd-")),
      installed.output,
    ).toBe(true);
    expect(tarballs.some((each) => each.name === NAME)).toBe(true);
    expect(tarballs.some((each) => each.name === "wrangler")).toBe(true);
  });

  // Under a shrinkwrap this test fails for a reason of its own: the shrinkwrap carries each package's real
  // integrity, which the stand-in tarballs do not match, so npm ends with 1. Only the test above shows the bug.
  it("asks for nothing the registry does not hold, and runs the package's command with the package's Wrangler", () => {
    expect(asked.filter((each) => each.kind === "other" || !(each.name === NAME || lockfile.has(each.name)))).toEqual(
      [],
    );
    expect(installed.code, installed.output).toBe(0);
    // The command finds the package's own Wrangler from its folder: here, the stand-in, which builds nothing and ends with 0.
    expect(installed.output).toContain(`Built ${NAME} ${VERSION} as registry-check, without deploying it.`);
  });

  // Under a shrinkwrap this fails too, since that install ends before it puts anything in npx's folder.
  it("puts Wrangler where npx looks for a command, beside the package", async () => {
    const installs = join(npmCache, "_npx");
    const tops = readdirSync(installs).map((each) => join(installs, each, "node_modules"));
    expect(tops.filter((top) => existsSync(join(top, NAME, "package.json")))).toHaveLength(1);
    expect(tops.filter((top) => existsSync(join(top, ".bin", "wrangler")))).toHaveLength(1);
    // npx, given the package, runs its Wrangler, which a shrinkwrap kept beneath the package, where npx did not look.
    const npx = await outcome(
      run(
        process.execPath,
        [
          join(NPM_BIN, "npx-cli.js"),
          "--yes",
          "--registry",
          registryUrl,
          "--package",
          `${NAME}@${VERSION}`,
          "wrangler",
        ],
        {
          cwd: join(scratch, "run"),
          env: npmEnvironment("npx"),
          timeout: 120_000,
        },
      ),
    );
    expect(npx.output).toMatch(/^wrangler \d+\.\d+\.\d+ stands in here$/m);
  }, 150_000);
});
