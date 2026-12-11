#!/usr/bin/env node
import { readFile } from "node:fs/promises";

// Runs from source: Node strips the types itself, so there is no build step.
const manifest: unknown = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const version =
  typeof manifest === "object" && manifest !== null && "version" in manifest ? String(manifest.version) : "unknown";

const [command] = process.argv.slice(2);
switch (command) {
  case "--version":
  case "version":
    process.stdout.write(`politburo ${version}\n`);
    break;
  default:
    process.stderr.write("Usage: politburo --version\n");
    process.exitCode = 2;
}
