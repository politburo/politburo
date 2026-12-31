// The older-sessions check's CLIs as the release suite's script gets them:
// npm names the newest, and each version is installed from the public
// registry into a folder of its own, with its own home, so no CLI reads
// another's state or the machine's own configuration, and npm reads none of
// it either (#514).
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NPM_BIN, npmEnvironment } from "../npm-install/npm-install.ts";
import type { CliRun, Clis } from "./suite-run.ts";

const REGISTRY = "https://registry.npmjs.org/";

/**
 * npm's own settings for each call, beside the configuration of its own that
 * {@link npmEnvironment} gives it: the public registry, and never the global
 * prefix, which a configuration could otherwise install into, over an
 * operator's own CLI.
 */
const NPM = [`--registry=${REGISTRY}`, "--global=false", "--no-audit", "--no-fund"] as const;

/** Runs a program, ended by the signal if one is given: `out` holds its standard output and error together, `stdout` the output alone. */
export async function runProgram({
  command,
  args,
  env,
  input,
  observe,
  graceMs,
  signal,
  cwd,
}: {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly input?: string;
  /** Give an aborted CLI this long to save its cursor before forcing it down. */
  readonly graceMs?: number;
  readonly observe?: (text: string) => void;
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
    observe?.(chunk.toString());
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    out += chunk.toString();
    observe?.(chunk.toString());
  });
  const code = await new Promise<number>((resolve, reject) => {
    // Waiting for `close`, never `error` alone, keeps what a child printed before an abort ended it, which
    // says why it hung, and sees it gone before its folder is removed. An abort's error is followed by
    // `close`; any other, such as a program that is not there, may not be.
    child.on("error", (error) => {
      if (error.name !== "AbortError") reject(error);
    });
    let timer: NodeJS.Timeout | undefined;
    const stopping = (): void => {
      if (graceMs === undefined) return;
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        // A pipe inherited by another process can outlive the CLI.
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        reject(new Error("CLI shutdown exceeded its grace period"));
      }, graceMs);
    };
    if (signal?.aborted) stopping();
    else signal?.addEventListener("abort", stopping, { once: true });
    child.on("close", (exit: number | null) => {
      signal?.removeEventListener("abort", stopping);
      clearTimeout(timer);
      resolve(exit ?? -1);
    });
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

/**
 * The CLIs from npm, and a way to take away the folders their installs made.
 * npm is the one the host pins, as the packed run's, so every machine runs the
 * same npm and none a version manager's, which an empty home could leave
 * without its settings; `npm` names another program, for a test.
 */
export function npmClis(npm?: string): Clis & { readonly dispose: () => void } {
  const [command, ...before] = npm === undefined ? [process.execPath, path.join(NPM_BIN, "npm-cli.js")] : [npm];
  if (command === undefined) throw new Error("npm is a program to run");
  const folders: string[] = [];
  /** A folder of the run's own with a `package.json`, so npm takes it as the project and reads no other's `.npmrc`. */
  const own = (): string => {
    const folder = mkdtempSync(path.join(tmpdir(), "politburo-suite-cli-"));
    folders.push(folder);
    writeFileSync(path.join(folder, "package.json"), '{"private":true}\n');
    return folder;
  };
  return {
    newest: async () => {
      const folder = own();
      const { code, out, stdout } = await runProgram({
        command,
        args: [...before, "view", "@politburo/cli", "version", ...NPM],
        env: npmEnvironment(folder),
        cwd: folder,
      });
      if (code !== 0) throw new Error(`npm could not name the newest CLI, exit ${code}: ${npmCause(out)}`);
      // From standard output alone, as npm prints its notices and warnings to standard error.
      return stdout.trim();
    },
    install: async (version) => {
      const folder = own();
      const { code, out } = await runProgram({
        command,
        args: [...before, "install", "--ignore-scripts", ...NPM, `@politburo/cli@${version}`],
        env: npmEnvironment(folder),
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
