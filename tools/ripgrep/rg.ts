#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { rgPath } from "@vscode/ripgrep";

// @vscode/ripgrep carries the binary for each platform but no `rg` command.
const result = spawnSync(rgPath, process.argv.slice(2), { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
