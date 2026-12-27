import { spawn } from "node:child_process";
import type { WranglerRun } from "./deploy.ts";

/**
 * Runs the Wrangler at `bin` with Node in `cwd`, giving it `input` on standard input. Its output is kept for the
 * command to read, and also written through `write` as it comes only when `show` is true: a run that works
 * otherwise says only the command's own few lines. It runs in the process's environment unless `env` is given,
 * as a test gives one of its own that points Wrangler at a local server, without the variables that would send
 * one step to another Worker than the rest.
 */
export function runWrangler({
  bin,
  args,
  cwd,
  input,
  show,
  write,
  env = process.env,
}: {
  readonly bin: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly input?: string;
  readonly show: boolean;
  readonly write: (chunk: Buffer) => void;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): Promise<WranglerRun> {
  return new Promise((resolve, reject) => {
    // Without its banner: in a coding agent's shell Wrangler gives with it a warning that advertises another
    // command, which a step that worked would pass on as though the step had warned. And with its debug log
    // sanitised whatever the person's shell says, since a secret is set through it, and a shell that asked for
    // `WRANGLER_LOG=debug` with sanitising off would otherwise print what goes to the platform.
    // Without the two variables that change which Worker a step reaches, `CLOUDFLARE_ENV` and
    // `WRANGLER_CI_OVERRIDE_NAME`: Wrangler reads them for the deploy, which then goes to another Worker than the
    // list of secrets and each secret set, which name the Worker with `--name`, so a run that ended with 0 would
    // leave the code in one Worker and the secrets in another. The account and the API's address are read alike
    // by every step, so they are left as given.
    const { CLOUDFLARE_ENV: _environment, WRANGLER_CI_OVERRIDE_NAME: _name, ...kept } = env;
    const child = spawn(process.execPath, [bin, ...args], {
      cwd,
      env: { ...kept, WRANGLER_HIDE_BANNER: "true", WRANGLER_LOG_SANITIZE: "true" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    // Kept as bytes and decoded once at the end, since a character of several bytes can fall across two chunks.
    const out: Buffer[] = [];
    const stdout: Buffer[] = [];
    const take = (chunk: Buffer): void => {
      out.push(chunk);
      if (show) write(chunk);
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
