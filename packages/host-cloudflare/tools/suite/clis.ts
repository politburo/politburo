// The older-sessions check's CLIs as the release suite's script gets them:
// npm names the newest, and each version is installed from the public
// registry into a folder of its own, with its own home, so no CLI reads
// another's state or the machine's own configuration.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CliRun, Clis } from "./suite-run.ts";

const REGISTRY = "https://registry.npmjs.org/";

/** npm's own settings for each call: the public registry, no user configuration, no install scripts. */
const NPM = [`--registry=${REGISTRY}`, "--userconfig=/dev/null", "--no-audit", "--no-fund"] as const;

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
  // An abort ends the child with an AbortError on its error event, which `close` follows.
  child.on("error", () => {});
  child.stdin.end(input);
  const [code] = await once(child, "close");
  return { code: typeof code === "number" ? code : -1, out, stdout };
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
  const env = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  return {
    newest: async () => {
      const { code, out, stdout } = await runProgram({
        command: npm,
        args: ["view", "@politburo/cli", "version", ...NPM],
        env,
      });
      if (code !== 0) throw new Error(`npm could not name the newest CLI, exit ${code}: ${lastLine(out)}`);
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
      if (code !== 0) throw new Error(`npm could not install CLI ${version}, exit ${code}: ${lastLine(out)}`);
      const home = path.join(folder, "home");
      return cliAt(path.join(folder, "node_modules/@politburo/cli/dist/main.js"), home);
    },
    dispose: () => {
      for (const folder of folders) rmSync(folder, { recursive: true, force: true });
    },
  };
}

function lastLine(out: string): string {
  return out.trim().split("\n").at(-1) ?? "";
}
