import { spawn } from "node:child_process";
import { signalGroup } from "../local-server/local-server.ts";

// A deploy command run as a process group of its own (#502, the second
// review of PR #524): its Wrangler runs as a child of the command, so ending
// the command alone left Wrangler uploading after the run had deleted the
// server. The whole group ends at the limit, and once the command has exited,
// so nothing it started outlives it.

/** How long the pipes may stay open after the group has ended, held by a process that left it. */
export const PIPES_GRACE_MS = 1_000;

export type Ran = { readonly code: number; readonly out: string; readonly stopped: boolean };

/** Runs the command, keeping what it printed, and ends its whole process group at `limitMs` or at its exit. */
export function runGroup({
  command,
  args,
  cwd,
  env,
  limitMs,
  signal,
}: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly limitMs: number;
  /** Ends the group at once when it aborts, as for an interrupt of the run. */
  readonly signal: AbortSignal;
}): Promise<Ran> {
  return new Promise((done) => {
    const child = spawn(command, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    for (const stream of [child.stdout, child.stderr])
      stream.setEncoding("utf8").on("data", (text: string) => (out += text));
    let stopped = false;
    const timer = setTimeout(() => {
      stopped = true;
      signalGroup(child, "SIGKILL");
    }, limitMs);
    const closePipes = (): void => {
      child.stdout.destroy();
      child.stderr.destroy();
    };
    let exited = false;
    // After the command's exit only its pipes are left, which an interrupt closes at once.
    const abort = (): void => (exited ? closePipes() : signalGroup(child, "SIGKILL"));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    let settled = false;
    const settle = (code: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      done({ code, out, stopped });
    };
    child.once("error", (error) => {
      out += `${error.message}\n`;
      settle(1);
    });
    child.once("exit", (code) => {
      exited = true;
      // The command ended on its own, so the limit can no longer stop it.
      clearTimeout(timer);
      // What the command started may still run, and hold its pipes open, so the group is ended whole. Node may
      // not have read all the command printed when it exits, so the run settles on `close`, once both pipes are
      // read to their end (issue #535); one a process outside the group holds open is closed after a second.
      signalGroup(child, "SIGKILL");
      const held = setTimeout(closePipes, PIPES_GRACE_MS);
      child.once("close", () => {
        clearTimeout(held);
        settle(code ?? 1);
      });
    });
  });
}
