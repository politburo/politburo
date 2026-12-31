#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { buffer } from "node:stream/consumers";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { unreachable } from "@politburo/core";
import { EXIT } from "./exit-code/exit-code.ts";
import { installedHere, onPath, startedBy } from "./hook/installed-cli.ts";
import { cliCommand } from "./hook/shell-word.ts";
import { STARTER_GONE, STDERR_LOST } from "./io/io.ts";
import { thisMachine } from "./machine/machine.ts";
import { openBrowser } from "./person/open-browser.ts";
import { type ProxyLaunch, proxyLaunch, RESTARTED, USE_ENV_PROXY } from "./proxy/proxy.ts";
import { callsServer, endsOnSignal, run } from "./run/run.ts";
import { errorCode } from "./state/state.ts";

// The entry point. Runs from source: Node strips the types itself, so there
// is no build step. It decides how to reach the network, then hands the
// process's arguments, environment and streams to the command.

/** This file's own path, which runs the CLI again from source. */
const MAIN = fileURLToPath(import.meta.url);

// A command that calls no server, such as `version`, runs here whatever the proxy.
const launch: ProxyLaunch = callsServer(process.argv[2])
  ? proxyLaunch({ env: process.env, execArgv: process.execArgv })
  : { kind: "direct" };
switch (launch.kind) {
  case "direct": {
    const manifest: unknown = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    const version =
      typeof manifest === "object" && manifest !== null && "version" in manifest && typeof manifest.version === "string"
        ? manifest.version
        : "unknown";
    // A command that keeps running until stopped, `listen`, ends on an
    // interrupt or a termination by itself, so it can keep its cursor first;
    // every other command is ended by the signal as usual. Only the first is
    // caught, so a second ends it at once if ending cleanly hangs. A hang-up is
    // left alone, so a terminal that closes ends it, `nohup` or not: Node
    // undoes the ignore `nohup` sets, and `setsid` or a service is what keeps
    // one past its terminal. The end of the process that started it again for
    // a proxy counts as the first interrupt: nothing else would end it.
    const interrupt = new AbortController();
    // Read once and taken away, so no process this one starts takes itself for one started again.
    const restarted = process.env[RESTARTED] === "1";
    delete process.env[RESTARTED];
    // What a lost line on standard error does to `listen`: it ends, as below.
    let stderrLostListening = (): void => {};
    if (endsOnSignal(process.argv[2])) {
      const signals = ["SIGINT", "SIGTERM"] as const;
      const first = (reason?: typeof STARTER_GONE | typeof STDERR_LOST): void => {
        for (const signal of signals) process.removeListener(signal, asked);
        process.removeListener("disconnect", starterGone);
        interrupt.abort(reason);
      };
      const asked = (): void => first();
      const starterGone = (): void => first(STARTER_GONE);
      for (const signal of signals) process.on(signal, asked);
      stderrLostListening = () => first(STDERR_LOST);
      // Started again by the branch below to use a proxy, it has a channel to
      // the process that started it, which the operating system closes however
      // that process ends, on a kill no handler sees too. A listener of the
      // channel's would keep this process running; unref'd, it only tells.
      if (restarted) {
        if (process.connected) {
          process.on("disconnect", starterGone);
          process.channel?.unref();
        } else {
          // Gone already, while this process was loading, its channel told no listener.
          starterGone();
        }
      }
    }
    // A reader that went away is told to `print`'s caller, which ends with its
    // own exit code; without a listener the stream's error would end the
    // process first (#239). Only a command that prints this way is given one,
    // so output lost by a command that writes only through a plain `stdout`
    // still ends the process loudly. Once added it stays, so a command that
    // prints this way writes nothing to standard output any other way.
    let printing = false;
    // A command that calls the server tells a failure before any print, a
    // network failure or a fault, on standard error and ends with its own
    // code; when standard error is lost too, its error would end the process
    // with 1 first, which reads as a refusal (#293). The loss of a print is told
    // there too, which may be the same lost place (`2>&1`). One that would end
    // with 0 ends with 4 instead, since what it says only there, such as the
    // cursor `inbox --as-person` gives, went nowhere; `listen` ends at once,
    // as it would at the next notice it could not print, so that the hooks do
    // not take it for a listener someone reads. Every other command still ends
    // loudly when it loses standard error.
    let stderrLost = false;
    let ran = false;
    const faultIfStderrLost = (): void => {
      if (ran && stderrLost && process.exitCode === EXIT.ok) process.exitCode = EXIT.fault;
    };
    if (callsServer(process.argv[2])) {
      process.stderr.on("error", () => {
        stderrLost = true;
        stderrLostListening();
        // The error may come after the command has ended, a pipe's write being asynchronous.
        faultIfStderrLost();
      });
    }
    process.exitCode = await run(
      {
        argv: process.argv.slice(2),
        openBrowser,
        env: process.env,
        stdin: async () => new Uint8Array(await buffer(process.stdin)),
        stdinIsTerminal: process.stdin.isTTY === true,
        // The question goes to standard error, so with that sent elsewhere the person would answer one never shown.
        ...(process.stderr.isTTY === true
          ? {
              ask: (question: string) =>
                new Promise<string | undefined>((resolve) => {
                  const reader = createInterface({ input: process.stdin, output: process.stderr });
                  let answer: string | undefined;
                  reader.once("line", (line) => {
                    answer = line;
                    reader.close();
                  });
                  // An interrupt at the question closes it unanswered, which confirms nothing.
                  reader.once("SIGINT", () => reader.close());
                  reader.once("close", () => resolve(answer));
                  // Through readline, so the question is drawn again when the line is redrawn.
                  reader.setPrompt(question);
                  reader.prompt();
                }),
            }
          : {}),
        stdout: (written) => process.stdout.write(written),
        print: (written) => {
          if (!printing) {
            printing = true;
            process.stdout.on("error", () => {});
          }
          return new Promise((resolve) => {
            process.stdout.write(written, (error) => {
              if (!error) return resolve("written");
              resolve({ unwritten: errorCode(error) });
            });
          });
        },
        stderr: (written) => process.stderr.write(written),
        home: homedir(),
        cwd: process.cwd(),
        // An interrupt ends a wait early, and the command looks at the interrupt next.
        sleep: (milliseconds) =>
          setTimeout(milliseconds, undefined, { signal: interrupt.signal }).catch((error: unknown) => {
            if (!interrupt.signal.aborted) throw error;
          }),
        now: () => Date.now(),
        interrupt: interrupt.signal,
        newCommandId: () => randomUUID(),
        cli: cliCommand({
          main: MAIN,
          version,
          ...(await installedHere(process.cwd())),
          ...(await onPath({ path: process.env.PATH, main: MAIN, version, startedBy: startedBy(process.env) })),
        }),
        startDetached: (argv) => {
          // Its own process group, so it outlives this process and is not
          // ended with it; nothing it writes goes anywhere. The environment is
          // this one's, so it reaches the same server through the same proxy.
          try {
            const child = spawn(process.execPath, [...process.execArgv, MAIN, ...argv], {
              detached: true,
              stdio: "ignore",
              env: process.env,
            });
            // A failure to start after this point is the child's own; this process does not wait to hear of it.
            child.on("error", () => {});
            child.unref();
            return "started";
          } catch {
            return "not_started";
          }
        },
        machine: thisMachine(),
      },
      version,
    );
    ran = true;
    faultIfStderrLost();
    break;
  }
  case "relaunch": {
    // Node honours the proxy only when told at start-up, so the CLI starts once
    // more with the setting, sharing this process's streams, and ends as it does.
    // Node 22 warns that its proxy agent is experimental on every run; the
    // warning would land among what the CLI writes, so it is turned off. The
    // channel tells the second process when this one has gone, killed with no
    // handler run included, so a `listen` does not outlive what started it (#264).
    // Node closes it in any process the second starts, and leaves it out of
    // their environment, as the second does the mark that it was started so.
    const quiet = "--disable-warning=UNDICI-EHPA";
    const child = spawn(process.execPath, [quiet, ...process.execArgv, ...process.argv.slice(1)], {
      stdio: ["inherit", "inherit", "inherit", "ipc"],
      env: { ...process.env, [USE_ENV_PROXY]: "1", [RESTARTED]: "1" },
    });
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
    for (const signal of signals) process.on(signal, () => child.kill(signal));
    child.on("error", (error) => {
      const reason = "code" in error && typeof error.code === "string" ? error.code : error.name;
      process.stderr.write(`politburo: the CLI could not start itself again to use the proxy (${reason}).\n`);
      process.exitCode = EXIT.fault;
    });
    child.on("exit", (code, signal) => {
      if (signal !== null) {
        for (const forwarded of signals) process.removeAllListeners(forwarded);
        process.kill(process.pid, signal);
        return;
      }
      process.exitCode = code ?? EXIT.fault;
    });
    break;
  }
  default:
    unreachable(launch);
}
