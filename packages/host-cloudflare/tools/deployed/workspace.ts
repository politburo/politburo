import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { runProgram } from "../suite/clis.ts";

export type Server = {
  readonly stopping: AbortSignal;
  readonly folder: string;
  readonly baseUrl: string;
  readonly ownerToken: string;
  readonly cli: string;
};
type Answer = Awaited<ReturnType<typeof runProgram>>;
export type Command = (...args: readonly string[]) => Promise<Answer>;
export type Listener = { readonly text: string; readonly code: number | undefined };
export interface Team {
  readonly owner: Command;
  readonly file: (workers: string, extra?: string) => string;
  readonly joinAs: (key: string, generation?: number) => Promise<Command>;
  readonly listen: (who: Command) => Listener;
  readonly pause: (ms: number) => Promise<void>;
}
export type Check = (team: Team) => Promise<void>;

// Only fixed descriptions reach the record. An unexpected error, or a CLI's
// answer (including an invite or an address), never does.
class Failure extends Error {}
export function check(condition: boolean, what: string): void {
  if (!condition) throw new Failure(what);
}
export function match(text: string, pattern: RegExp): string {
  const value = pattern.exec(text)?.[1];
  if (!value) throw new Failure(`missing ${pattern.source}`);
  return value;
}
export async function ok(answer: Promise<Answer>): Promise<string> {
  const { code, out } = await answer;
  check(code === 0, `expected success, got exit ${code}`);
  return out;
}
export async function refused(answer: Promise<Answer>): Promise<string> {
  const { code, out } = await answer;
  check(code > 0, "expected refusal");
  return out;
}
export function rows(text: string): string[] {
  return text.split("\n").filter((line) => /^[0-9a-f-]{36} /.test(line));
}
export function delivery(line: string | undefined): string {
  return match(line ?? "", /^([0-9a-f-]{36}) /m);
}
export function hash(plan: string): string {
  return match(plan, /([a-f0-9]{64})/);
}
export async function apply(
  owner: Command,
  file: string,
  base: number,
  ...options: readonly string[]
): Promise<string> {
  const plan = await ok(owner("plan", file, ...options.filter((value) => value !== "--fresh")));
  const result = await ok(owner("apply", file, "--base-version", String(base), "--plan-hash", hash(plan), ...options));
  check(result.includes(`version ${base + 1}`), "applied version");
  return result;
}
export async function until(
  team: Team,
  limitMs: number,
  condition: () => boolean | Promise<boolean>,
  what: string,
): Promise<void> {
  const end = Date.now() + limitMs;
  while (!(await condition())) {
    if (Date.now() >= end) throw new Failure(what);
    await team.pause(1000);
  }
}

export async function exercise({
  server,
  workspace,
  test,
  signal,
}: {
  readonly server: Server;
  readonly workspace: string;
  readonly test: Check;
  readonly signal: AbortSignal;
}): Promise<string | undefined> {
  const folder = mkdtempSync(join(server.folder, "host-check-"));
  const stop = new AbortController();
  const lifetime = AbortSignal.any([signal, stop.signal]);
  const listeners: Promise<void>[] = [];
  let shutdownFailed = false;
  const homes = new Map<Command, string>();
  let step = "setup";
  const run = (
    home: string,
    args: readonly string[],
    options: { readonly input?: string; readonly observe?: (text: string) => void } = {},
  ) => {
    lifetime.throwIfAborted();
    step = args[0] ?? "command";
    return runProgram({
      command: process.execPath,
      graceMs: 1000,
      args: [server.cli, ...args],
      cwd: home,
      env: {
        HOME: home,
        PATH: process.env.PATH ?? "",
        ...(home === folder
          ? {
              POLITBURO_OWNER_TOKEN: server.ownerToken,
              POLITBURO_URL: server.baseUrl,
              POLITBURO_WORKSPACE: workspace,
              POLITBURO_TOPOLOGY: "rm",
            }
          : {}),
      },
      ...options,
      signal: options.observe ? lifetime : AbortSignal.any([lifetime, AbortSignal.timeout(60_000)]),
    });
  };
  const owner: Command = (...args) => run(folder, args);
  let files = 0;
  const team: Team = {
    owner,
    file: (workers, extra = "") => {
      const path = join(folder, `${++files}.yaml`);
      writeFileSync(
        path,
        `topology: rm
teams:
  t:
    lead: { role: lead }
${Array.from(workers, (key) => `    ${key}: { role: worker }\n`).join("")}${extra}`,
      );
      return path;
    },
    joinAs: async (key, generation) => {
      const issued = await ok(owner("issue-code", key, "--cli-version", "0.26.0"));
      const home = mkdtempSync(join(folder, "holder-"));
      const joined = await ok(run(home, ["join", "-"], { input: `${match(issued, /(pb1\.[\w.-]+)/)}\n` }));
      const position = joined.split("\n").find((line) => line.includes("It is position") && line.includes(key));
      check(position !== undefined, "joined by key");
      if (generation !== undefined)
        check(position?.includes(`generation ${generation}.`) === true, "displayed generation");
      const who: Command = (...args) => run(home, args);
      homes.set(who, home);
      return who;
    },
    listen: (who) => {
      const home = homes.get(who);
      if (!home) throw new Failure("no session");
      const state: { text: string; code: number | undefined } = { text: "", code: undefined };
      listeners.push(
        run(home, ["listen"], {
          observe: (part) => {
            state.text += part;
          },
        }).then(
          ({ code }) => {
            state.code = code;
          },
          () => {
            state.code = -1;
            shutdownFailed = true;
          },
        ),
      );
      return state;
    },
    pause: async (ms) => {
      await setTimeout(ms, undefined, { signal: lifetime });
    },
  };
  let failure: string | undefined;
  try {
    await test(team);
    lifetime.throwIfAborted();
  } catch (error) {
    failure = `${step}: ${error instanceof Failure ? error.message : "could not complete"}`;
  } finally {
    stop.abort();
    await Promise.all(listeners);
    rmSync(folder, { recursive: true, force: true });
  }
  return shutdownFailed ? "listener shutdown failed" : failure;
}
