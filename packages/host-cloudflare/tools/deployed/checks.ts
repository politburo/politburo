import { PLATFORM_PAUSE_MS } from "../platform/platform-run.ts";
import { runSmoke } from "../smoke/smoke-run.ts";
import { drainLimit, stuck } from "./long.ts";
import { drainRead, key, limit, override, remove, session, status } from "./short.ts";
import { type Check, check, delivery, exercise, ok, rows, type Server } from "./workspace.ts";

export const CHECK_MS: number = 40 * 60_000;
export const UPDATE_MS: number = 30 * 60_000;

export const REQUIRED = [
  "smoke",
  "drain-limit",
  "stuck",
  "override",
  "limit",
  "session",
  "remove",
  "drain-read",
  "sent",
  "key",
] as const;
type Name = (typeof REQUIRED)[number];
type Task = () => Promise<boolean>;

/** A missing check, one that throws, or one without an explicit pass fails the run. */
export async function together(tasks: Partial<Record<Name, Task>>, print: (line: string) => void): Promise<boolean> {
  const outcomes = await Promise.allSettled(
    REQUIRED.map(async (name) => {
      const passed = (await tasks[name]?.()) === true;
      print(`${name} ${passed ? "passed" : "failed"}`);
      return passed;
    }),
  );
  return outcomes.every((result) => result.status === "fulfilled" && result.value);
}

export async function checks(server: Server, print: (line: string) => void): Promise<boolean> {
  const signal = AbortSignal.any([AbortSignal.timeout(CHECK_MS), server.stopping]);
  const task =
    (workspace: Name, test: Check): Task =>
    async () => {
      const failure = await exercise({ server, workspace, test, signal });
      if (failure !== undefined) print(`${workspace} failed at ${failure}`);
      return failure === undefined;
    };
  return together(
    {
      smoke: async () => {
        let warned = false;
        const result = await runSmoke({
          baseUrl: server.baseUrl,
          ownerToken: server.ownerToken,
          workspace: "smoke",
          pauseMs: PLATFORM_PAUSE_MS,
          fetch: (url, init) =>
            fetch(url, { ...init, signal: AbortSignal.any([signal, ...(init.signal ? [init.signal] : [])]) }),
          print: (line) => {
            const failed = /^Failed at step (\d+),/.exec(line);
            if (failed) print(`Smoke failed at step ${failed[1]}.`);
          },
          tellOwner: () => {
            warned = true;
          },
        });
        return result === "passed" && !warned;
      },
      "drain-limit": task("drain-limit", drainLimit),
      stuck: task("stuck", stuck),
      override: task("override", override),
      limit: task("limit", limit),
      session: task("session", session),
      remove: task("remove", remove),
      "drain-read": task("drain-read", drainRead),
      sent: task("sent", status),
      key: task("key", key),
    } satisfies Record<Name, Task>,
    print,
  );
}

/** Old code writes a topology, sessions and unread mail. Read it back on the same session after the update. */
export async function acrossUpdate(server: Server, update: () => Promise<void>): Promise<boolean> {
  const failure = await exercise({
    server,
    workspace: "update",
    signal: AbortSignal.any([AbortSignal.timeout(UPDATE_MS), server.stopping]),
    test: async ({ owner, file, joinAs }) => {
      await ok(owner("apply", file("a")));
      const lead = await joinAs("t/lead");
      const a = await joinAs("t/a");
      const body = "mail before the update";
      await ok(lead("send", "--to", "t/a", "--kind", "direct", "--body", body));
      const id = delivery(await ok(a("inbox", "--all")));
      await update();
      const mail = rows(await ok(a("inbox", "--all")));
      check(mail.length === 1 && delivery(mail[0]) === id, "same delivery");
      check((await ok(a("read", id, "--ack"))).includes(body), "same body");
      await ok(a("send", "--to", "t/lead", "--kind", "inform", "--body", "after the update"));
    },
  });
  return failure === undefined;
}
