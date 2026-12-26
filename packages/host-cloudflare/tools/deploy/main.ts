#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { configHome, deploy, type WranglerRun } from "./deploy.ts";

// The package's bin. Built into dist/deploy.js beside the Worker, so the
// package's folder is the nearest one above it that holds a package.json,
// whose version is the one deployed. Wrangler is the package's one
// dependency, found as Node finds a dependency of the package, from its own
// folder, and never by the PATH: a global install puts no Wrangler of the
// package's on it, and the PATH may hold another, not the one the shrinkwrap
// locks.

function packageFolder(): string {
  let folder = import.meta.dirname;
  while (!existsSync(join(folder, "package.json"))) {
    const parent = dirname(folder);
    if (parent === folder) throw new Error("no package.json above the deploy command");
    folder = parent;
  }
  return folder;
}

/** The Wrangler the package depends on: its own manifest's `wrangler` command, as a file. */
function wranglerBin(folder: string): string {
  const require = createRequire(join(folder, "package.json"));
  const manifestPath = require.resolve("wrangler/package.json");
  const manifest: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
  const bin = typeof manifest === "object" && manifest !== null ? Reflect.get(manifest, "bin") : undefined;
  const command = typeof bin === "object" && bin !== null ? Reflect.get(bin, "wrangler") : undefined;
  if (typeof command !== "string") throw new Error(`${manifestPath} names no wrangler command`);
  return join(dirname(manifestPath), command);
}

/** Runs Wrangler in `cwd`, showing its output on standard error as it comes when `show` is true, and keeps its streams for the command to read. */
function wrangler(
  args: readonly string[],
  { cwd, input, show }: { readonly cwd: string; readonly input?: string; readonly show: boolean },
): Promise<WranglerRun> {
  return new Promise((resolve, reject) => {
    // Found at each call, not when the command starts, so a usage error is told where no Wrangler is installed.
    const bin = wranglerBin(folder);
    const child = spawn(process.execPath, [bin, ...args], { cwd, stdio: ["pipe", "pipe", "pipe"] });
    // Kept as bytes and decoded once at the end, since a character of several bytes can fall across two chunks.
    const out: Buffer[] = [];
    const stdout: Buffer[] = [];
    const take = (chunk: Buffer): void => {
      out.push(chunk);
      if (show) process.stderr.write(chunk);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      stdout.push(chunk);
      take(chunk);
    });
    child.stderr.on("data", take);
    child.on("error", reject);
    child.on("close", (code) =>
      resolve({
        code: code ?? 1,
        out: Buffer.concat(out).toString("utf8"),
        stdout: Buffer.concat(stdout).toString("utf8"),
      }),
    );
    // A Wrangler that ends before reading its input, as one refusing its arguments does, closes the pipe
    // under the write: its exit code and output then tell what happened, and the write's EPIPE is no news.
    // Without a listener the stream's error would end this process before Wrangler's answer was read.
    child.stdin.on("error", (error) => {
      if (Reflect.get(error, "code") !== "EPIPE") reject(error);
    });
    // A secret goes on standard input, which Wrangler reads when it is not a terminal, and never in an argument.
    child.stdin.end(input ?? "");
  });
}

const folder = packageFolder();
const manifest: unknown = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
const version =
  typeof manifest === "object" && manifest !== null && typeof Reflect.get(manifest, "version") === "string"
    ? String(Reflect.get(manifest, "version"))
    : "0.0.0";

process.exitCode = await deploy({
  args: process.argv.slice(2),
  home: configHome(process.env, homedir()),
  packageFolder: folder,
  version,
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
  wrangler,
  fetch: (url, init) => fetch(url, init),
  randomBytes: (count) => randomBytes(count),
});
