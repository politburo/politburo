// The older-sessions check's CLIs as the release suite's script gets them:
// npm names the newest, and each version is installed from the public
// registry into a folder of its own, with its own home, so no CLI reads
// another's state or the machine's own configuration.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CliRun, Clis } from "./suite-run.ts";

const REGISTRY = "https://registry.npmjs.org/";

const SUITE_SETTINGS: ReadonlySet<string> = new Set(["POLITBURO_BASE_URL", "POLITBURO_OWNER_TOKEN"]);

/**
 * npm's own settings for each call: the public registry, no user
 * configuration and never the global prefix, which an inherited
 * `npm_config_global` would otherwise install into, over an operator's own CLI.
 */
const NPM = [`--registry=${REGISTRY}`, "--userconfig=/dev/null", "--global=false", "--no-audit", "--no-fund"] as const;

/** Runs a program, ended by the signal if one is given: `out` holds its standard output and error together, `stdout` the output alone. */
export async function runProgram({
  command,
  args,
  env,
  input,
  signal,
  cwd,
}: {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly input?: string;
  readonly signal?: AbortSignal;
  readonly cwd?: string;
}): Promise<{ readonly code: number; readonly out: string; readonly stdout: string }> {
  const child = spawn(command, args, {
    env,
    ...(signal === undefined ? {} : { signal }),
    ...(cwd === undefined ? {} : { cwd }),
  });
  let out = "";
  let stdout = "";
  child.stdout.on("data", (chunk: Buffer) => {
    out += chunk.toString();
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    out += chunk.toString();
  });
  const code = await new Promise<number>((resolve, reject) => {
    // Waiting for `close`, never `error` alone, keeps what a child printed before an abort ended it, which
    // says why it hung, and sees it gone before its folder is removed. An abort's error is followed by
    // `close`; any other, such as a program that is not there, may not be.
    child.on("error", (error) => {
      if (error.name !== "AbortError") reject(error);
    });
    child.on("close", (exit: number | null) => resolve(exit ?? -1));
    // A CLI that ends before reading its input, as a version failing at start does, closes the pipe under
    // the write: its exit and output say what happened, and the write's EPIPE is no news. Without a
    // listener the stream's error would end the suite, and every other check's record with it.
    child.stdin.on("error", (error) => {
      if (Reflect.get(error, "code") !== "EPIPE") reject(error);
    });
    child.stdin.end(input);
  });
  return { code, out, stdout };
}

/** A run of the CLI at `main` with its own home, so it reads no state but its own. */
export function cliAt(main: string, home: string): CliRun {
  const env = { PATH: process.env.PATH ?? "", POLITBURO_HOME: home, HOME: home };
  return (args, options) => runProgram({ command: process.execPath, args: [main, ...args], env, ...options });
}

/** The CLIs from npm, and a way to take away the folders their installs made; `npm` names the program, for a test. */
export function npmClis(npm = "npm"): Clis & { readonly dispose: () => void } {
  const folders: string[] = [];
  // npm takes this machine's environment, its proxy and certificates included; only the CLI under test is kept apart.
  // The suite's own settings are left out: npm has no use for the owner token or the deployment's address.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && !SUITE_SETTINGS.has(entry[0]),
    ),
  );
  return {
    newest: async () => {
      const { code, out, stdout } = await runProgram({
        command: npm,
        args: ["view", "@politburo/cli", "version", ...NPM],
        env,
      });
      if (code !== 0) throw new Error(`npm could not name the newest CLI, exit ${code}: ${npmCause(out)}`);
      // From standard output alone, as npm prints its notices and warnings to standard error.
      return stdout.trim();
    },
    install: async (version) => {
      const folder = mkdtempSync(path.join(tmpdir(), "politburo-suite-cli-"));
      folders.push(folder);
      writeFileSync(path.join(folder, "package.json"), '{"private":true}\n');
      const { code, out } = await runProgram({
        command: npm,
        args: ["install", "--ignore-scripts", ...NPM, `@politburo/cli@${version}`],
        env: { ...env, npm_config_cache: path.join(folder, ".npm") },
        // In its own folder, or npm installs into whatever project the suite was run from.
        cwd: folder,
      });
      if (code !== 0) throw new Error(`npm could not install CLI ${version}, exit ${code}: ${npmCause(out)}`);
      const home = path.join(folder, "home");
      return cliAt(path.join(folder, "node_modules/@politburo/cli/dist/main.js"), home);
    },
    dispose: () => {
      for (const folder of folders) rmSync(folder, { recursive: true, force: true });
    },
  };
}

/**
 * Why npm failed, from its `npm error` lines: its code first, then what it
 * said, and never the line naming its log, whose path may hold the home of
 * whoever ran the suite, in a record made to be pasted. Its `syscall`,
 * `errno` and `path` lines repeat the code or name a file, so the line after
 * them, which says which address failed, is the one kept.
 */
export function npmCause(out: string): string {
  const said = out
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^npm (error|ERR!) /.test(line) && !/complete log|_logs|debug-\d+\.log/.test(line))
    // A quoted path, as a file error gives one, may hold the home of whoever ran the suite too.
    .map((line) => line.replace(/^npm (error|ERR!) /, "").replace(/'\/[^']*'/g, "'<path>'"));
  const code = said.filter((line) => line.startsWith("code "));
  const rest = said.filter((line) => !/^(code|syscall|errno|path) /.test(line) && line !== "");
  const cause = [...code, ...rest.slice(0, 1)].join("; ");
  return cause === "" ? "npm gave no cause" : cause;
}
