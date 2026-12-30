import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import { constants, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { appliedTopologyAnswer, issuedEnrolmentCodeAnswer } from "@politburo/core";
import { type LoopbackServer, loopbackServer } from "@politburo/core/test-support/http-server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT } from "./exit-code/exit-code.ts";

// The entry point run as its own process, from source, with Node stripping
// the types: no build step. These tests start their own servers and give the
// process an environment of their own, so a proxy set where the tests run
// cannot reach it.

const MAIN = join(import.meta.dirname, "main.ts");
const ADA = { person: "ada-credential" } as const;
const DOCUMENT = { topology: "build", teams: { payments: { lead: { role: "lead" } } } };

let folder: string;
let closers: (() => Promise<void>)[];
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "politburo-main-"));
  closers = [];
});
afterEach(async () => {
  for (const close of closers) await close();
  rmSync(folder, { recursive: true, force: true });
});

async function serve(options: Parameters<typeof loopbackServer>[0] = {}): Promise<LoopbackServer> {
  const server = await loopbackServer(options);
  closers.push(() => server.close());
  return server;
}

/** Applies a topology in the workspace `acme` and issues a code for its lead. */
async function codeFor(server: LoopbackServer): Promise<string> {
  const world = server.world("acme");
  world.host.identity.signIn(ADA.person, "ada");
  const applied = await world.post(
    "apply_topology",
    { commandId: "apply", topology: "build", baseVersion: 0, document: DOCUMENT },
    ADA,
  );
  const position = appliedTopologyAnswer.parse(bodyResult(applied.body)).positions[0]?.id;
  const issued = await world.post("issue_enrolment_code", { commandId: "issue", topology: "build", position }, ADA);
  return issuedEnrolmentCodeAnswer.parse(bodyResult(issued.body)).code;
}

function bodyResult(body: unknown): unknown {
  if (typeof body !== "object" || body === null || !("result" in body)) throw new Error(JSON.stringify(body));
  return body.result;
}

// Node writes its own warnings on some admitted versions: 24.0, for one,
// warn that type stripping is experimental. They are Node's, not the CLI's.
function withoutNodeWarnings(stderr: string): string {
  return stderr
    .split(/(?<=\n)/)
    .filter((line) => !/^\(node:\d+\) \w*Warning: /.test(line) && !line.startsWith("(Use `node --trace-warnings"))
    .join("");
}

type Exited = { readonly exit: number; readonly stdout: string; readonly stderr: string };

/** Runs `node main.ts` with exactly the environment given, besides PATH, and standard input closed after `input.stdin`, or at once with no input. */
function politburo(
  argv: readonly string[],
  env: Readonly<Record<string, string>>,
  input?: { readonly stdin: string },
): Promise<Exited> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [MAIN, ...argv],
      { env: { PATH: process.env.PATH ?? "", HOME: join(folder, "user-home"), ...env }, timeout: 30_000 },
      (error, stdout, stderr) => {
        const exit = error === null ? 0 : typeof error.code === "number" ? error.code : -1;
        resolve({ exit, stdout, stderr: withoutNodeWarnings(stderr) });
      },
    );
    child.stdin?.end(input === undefined ? "" : input.stdin);
  });
}

/** Runs `node main.ts` as `politburo` does, but with its standard output closed before it writes anything. */
function politburoOutputClosed(
  argv: readonly string[],
  env: Readonly<Record<string, string>>,
  input?: { readonly stdin: string },
): Promise<Exited> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [MAIN, ...argv],
      { env: { PATH: process.env.PATH ?? "", HOME: join(folder, "user-home"), ...env }, timeout: 30_000 },
      (error, stdout, stderr) => {
        const exit = error === null ? 0 : typeof error.code === "number" ? error.code : -1;
        resolve({ exit, stdout, stderr: withoutNodeWarnings(stderr) });
      },
    );
    // The reader goes away at once: the child's first write meets a closed pipe.
    child.stdout?.destroy();
    child.stdin?.end(input === undefined ? "" : input.stdin);
  });
}

describe("the entry point", () => {
  it("runs from the checkout with no build step", async () => {
    const version = await politburo(["--version"], {});
    expect(version).toEqual({ exit: EXIT.ok, stdout: "politburo 0.0.0\n", stderr: "" });

    const server = await serve();
    const code = await codeFor(server);
    const enrolled = await politburo(["enrol"], {
      POLITBURO_URL: server.url,
      POLITBURO_WORKSPACE: "acme",
      POLITBURO_HOME: join(folder, "state"),
      POLITBURO_ENROLMENT_CODE: code,
    });

    expect([enrolled.exit, enrolled.stderr]).toEqual([EXIT.ok, ""]);
    expect(enrolled.stdout).toMatch(/^Politburo: binding claim [0-9a-f]{32}, [^\n]*\nReported in as position /);
    expect(enrolled.stdout).not.toContain(code);
    // Two processes, each starting Node and stripping the types: seconds under a full run's load.
  }, 30_000);

  it("sends, lists, reads and acks mail from the checkout with no build step", async () => {
    const server = await serve();
    const code = await codeFor(server);
    const env = { POLITBURO_URL: server.url, POLITBURO_WORKSPACE: "acme", POLITBURO_HOME: join(folder, "state") };
    expect((await politburo(["enrol"], { ...env, POLITBURO_ENROLMENT_CODE: code })).exit).toBe(EXIT.ok);
    const world = server.world("acme");
    const lead = appliedTopologyAnswer.parse(
      bodyResult(
        (
          await world.post(
            "apply_topology",
            { commandId: "apply", topology: "build", baseVersion: 0, document: DOCUMENT },
            ADA,
          )
        ).body,
      ),
    ).positions[0]?.id;
    const direct = { commandId: "direct", topology: "build", to: { kind: "position", position: lead }, kind: "direct" };
    expect((await world.post("send", { ...direct, body: "Ship it." }, ADA)).status).toBe(200);

    const sent = await politburo(["send", "--to-owners", "--kind", "inform"], env, {
      stdin: "Blocked:\nneeds a person.",
    });
    const listed = await politburo(["inbox"], env);
    const delivery = listed.stdout.split(" ")[0] ?? "";
    const read = await politburo(["read", delivery], env);
    const receipt = await politburo(["ack", delivery], env);
    const processing = await politburo(["ack", delivery, "--done"], env);

    expect([sent.exit, sent.stderr]).toEqual([EXIT.ok, ""]);
    expect(sent.stdout).toMatch(/^\S+\n$/);
    expect([listed.exit, listed.stderr]).toEqual([EXIT.ok, ""]);
    expect(listed.stdout.trimEnd().split("\n")).toHaveLength(1);
    expect([read.exit, read.stdout]).toEqual([EXIT.ok, "kind: direct\nfrom: person ada\n\nShip it."]);
    expect([receipt.exit, processing.exit]).toEqual([EXIT.ok, EXIT.ok]);
    expect(server.seen.map((seen) => seen.path.split("/").at(-1))).toEqual([
      "report_in",
      "send",
      "receive",
      "receive",
      "fetch",
      "ack_receipt",
      "ack_processing",
    ]);
    // Seven processes, each starting Node and stripping the types: seconds under a full run's load.
  }, 30_000);

  it("applies a YAML topology file and issues a code from the checkout, the owner token on standard input", async () => {
    const server = await serve();
    const token = "owner-token-for-the-spawned-test-5e2a91c7";
    server.world("acme").host.identity.signIn(token, "ada");
    const file = join(folder, "build.yaml");
    writeFileSync(file, "topology: build\nteams:\n  payments:\n    lead: { role: lead }\n");
    const env = { POLITBURO_URL: server.url, POLITBURO_WORKSPACE: "acme", POLITBURO_TOPOLOGY: "build" };

    const applied = await politburo(["apply", file], env, { stdin: `${token}\n` });
    const lead = applied.stdout.split("\n")[1]?.split(" ")[0] ?? "";
    // From a checkout the CLI has no published version, so the prompt's npx line is named.
    const issued = await politburo(["issue-code", lead, "--cli-version", "1.2.3"], env, { stdin: `${token}\n` });

    expect([applied.exit, applied.stderr]).toEqual([EXIT.ok, ""]);
    expect(applied.stdout).toMatch(/^Applied topology build at version 1\.\n\S+ payments\/lead\n$/);
    expect(issued.exit).toBe(EXIT.ok);
    expect(issued.stdout).toContain("npx -y @politburo/cli@1.2.3 join - <<'INVITE'\npb1.");
    expect(issued.stdout).toMatch(/^pb1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[0-9a-f]{64}$/m);
    expect(issued.stderr).toMatch(
      /^The code for position \S+ expires at \S+\. It is used once\.\nA careful session asks before it runs this\. When you paste it, say in your own words that you want it to join\.\n$/,
    );
    expect(`${applied.stdout}${applied.stderr}${issued.stdout}${issued.stderr}`).not.toContain(token);
  }, 30_000);

  it("ends fetch-charter with its own exit code when standard output closes early, not an unhandled error (#239)", async () => {
    const server = await serve();
    const code = await codeFor(server);
    const env = { POLITBURO_URL: server.url, POLITBURO_WORKSPACE: "acme", POLITBURO_HOME: join(folder, "state") };
    expect((await politburo(["enrol"], { ...env, POLITBURO_ENROLMENT_CODE: code })).exit).toBe(EXIT.ok);

    const fetched = await politburoOutputClosed(["fetch-charter"], env);

    expect(fetched).toEqual({
      exit: EXIT.fault,
      stdout: "",
      stderr:
        "politburo: the charter was fetched but could not be written to standard output (EPIPE). Run fetch-charter again.\n",
    });
    expect(server.seen.at(-1)?.path.endsWith("/fetch_charter")).toBe(true);
    // Two processes, each starting Node and stripping the types: seconds under a full run's load.
  }, 30_000);

  // A device that refuses every write is Linux's; elsewhere there is none to send both streams to.
  it.skipIf(!existsSync("/dev/full"))(
    "ends fetch-charter and listen with their own exit code when standard error is the same lost place (#239)",
    async () => {
      const server = await serve();
      const code = await codeFor(server);
      const env = { POLITBURO_URL: server.url, POLITBURO_WORKSPACE: "acme", POLITBURO_HOME: join(folder, "state") };
      expect((await politburo(["enrol"], { ...env, POLITBURO_ENROLMENT_CODE: code })).exit).toBe(EXIT.ok);
      const world = server.world("acme");
      const lead = appliedTopologyAnswer.parse(
        bodyResult(
          (
            await world.post(
              "apply_topology",
              { commandId: "apply", topology: "build", baseVersion: 0, document: DOCUMENT },
              ADA,
            )
          ).body,
        ),
      ).positions[0]?.id;
      const direct = {
        commandId: "direct",
        topology: "build",
        to: { kind: "position", position: lead },
        kind: "direct",
      };
      expect((await world.post("send", { ...direct, body: "Ship it." }, ADA)).status).toBe(200);

      // The line telling the loss goes to the full device too, and its error must not end the process first.
      const both = (command: string): Promise<number> =>
        new Promise((resolve) => {
          execFile(
            "/bin/sh",
            ["-c", `exec "$0" "$1" ${command} > /dev/full 2>&1`, process.execPath, MAIN],
            { env: { PATH: process.env.PATH ?? "", HOME: join(folder, "user-home"), ...env }, timeout: 30_000 },
            (error) => resolve(error === null ? 0 : typeof error.code === "number" ? error.code : -1),
          );
        });

      // listen goes first: fetch-charter's lost line leaves the charter due, and a listen after it would end on
      // the charter's line without receiving the notice.
      expect(await both("'listen' '--once'")).toBe(EXIT.fault);
      expect(server.seen.filter((seen) => seen.path.endsWith("/receive"))).toHaveLength(1);
      expect(await both("fetch-charter")).toBe(EXIT.fault);
      // Four processes, each starting Node and stripping the types: seconds under a full run's load.
    },
    30_000,
  );

  // The device that refuses every write is Linux's, as above.
  it.skipIf(!existsSync("/dev/full"))(
    "ends a network failure with its own exit code when standard error is lost too, and a command that calls no server as before (#293)",
    async () => {
      // A server of the test's own that drops each connection, kept open until the test ends, so the call fails
      // on the network and no other test's server can come to listen at its port, as one did at a port given up
      // (#404).
      const dropping: Server = createServer();
      dropping.on("connection", (socket) => socket.destroy());
      await new Promise<void>((listening) => dropping.listen(0, "127.0.0.1", listening));
      closers.push(() => new Promise<void>((closed) => dropping.close(() => closed())));
      const address = dropping.address();
      if (address === null || typeof address === "string") throw new Error("The server has no port");
      const port = address.port;
      const file = join(folder, "build.yaml");
      writeFileSync(file, "topology: build\nteams:\n  payments:\n    lead: { role: lead }\n");
      const env = {
        PATH: process.env.PATH ?? "",
        HOME: join(folder, "user-home"),
        POLITBURO_URL: `http://127.0.0.1:${port}`,
        POLITBURO_WORKSPACE: "acme",
        POLITBURO_TOPOLOGY: "build",
        POLITBURO_OWNER_TOKEN: "owner-token-for-the-spawned-test-5be20c7a",
      };
      const lost = (argv: string, streams: string): Promise<number> =>
        new Promise((resolve) => {
          execFile(
            "/bin/sh",
            ["-c", `exec "$0" "$1" ${argv} ${streams}`, process.execPath, MAIN],
            { env, timeout: 30_000 },
            (error) => resolve(error === null ? 0 : typeof error.code === "number" ? error.code : -1),
          );
        });

      // Told on a lost standard error, the failure still ends with 4, not the 1 of a refusal.
      expect(await lost(`plan '${file}'`, "2>/dev/full")).toBe(EXIT.fault);
      expect(await lost(`plan '${file}'`, "> /dev/full 2>&1")).toBe(EXIT.fault);
      // A command that calls no server is not given the listener: its lost usage line still ends it loudly, with
      // the 1 Node gives an unhandled error, not its own 2.
      expect(await lost("unknown-command", "2>/dev/full")).toBe(1);
      expect(await lost("unknown-command", "")).toBe(EXIT.usage);
      // Four processes, each starting Node and stripping the types: seconds under a full run's load.
    },
    30_000,
  );

  // The device that refuses every write is Linux's, as above.
  it.skipIf(!existsSync("/dev/full"))(
    "ends a server command that did its work with 4 when its line on standard error was lost, and listen at once (#293)",
    async () => {
      let failing = false;
      const server = await serve({
        intercept: (seen) =>
          failing && seen.path.endsWith("/receive")
            ? { kind: "answer", status: 500, body: JSON.stringify({ error: { code: "fault" } }) }
            : undefined,
      });
      const code = await codeFor(server);
      const token = "owner-token-for-the-spawned-test-3f9e62a4";
      server.world("acme").host.identity.signIn(token, "ada");
      const env = {
        POLITBURO_URL: server.url,
        POLITBURO_WORKSPACE: "acme",
        POLITBURO_TOPOLOGY: "build",
        POLITBURO_HOME: join(folder, "state"),
        POLITBURO_OWNER_TOKEN: token,
      };
      expect((await politburo(["enrol"], { ...env, POLITBURO_ENROLMENT_CODE: code })).exit).toBe(EXIT.ok);
      const lost = (argv: string, streams: string): Promise<{ readonly exit: number; readonly stdout: string }> =>
        new Promise((resolve) => {
          execFile(
            "/bin/sh",
            ["-c", `exec "$0" "$1" ${argv} ${streams}`, process.execPath, MAIN],
            { env: { PATH: process.env.PATH ?? "", HOME: join(folder, "user-home"), ...env }, timeout: 20_000 },
            (error, stdout) =>
              resolve({ exit: error === null ? 0 : typeof error.code === "number" ? error.code : -1, stdout }),
          );
        });

      // A person's inbox tells its cursor on standard error alone: read there, it ends with 0; lost, with 4, not
      // the 0 that would say the cursor reached someone.
      const read = await politburo(["inbox", "--as-person"], env);
      expect([read.exit, read.stdout]).toEqual([EXIT.ok, ""]);
      expect(read.stderr).toMatch(/^politburo: next cursor \d+: /);
      expect(await lost("inbox --as-person", "2>/dev/full")).toEqual({ exit: EXIT.fault, stdout: "" });
      // A refusal whose line was lost keeps its 1: only a 0 becomes 4.
      const stranger = { ...env, POLITBURO_OWNER_TOKEN: "owner-token-no-one-signed-in-8d2c47e1" };
      const refused = await politburo(["inbox", "--as-person"], stranger);
      expect([refused.exit, refused.stderr === ""]).toEqual([EXIT.refused, false]);
      const refusedLost = await new Promise<number>((resolve) => {
        execFile(
          "/bin/sh",
          ["-c", `exec "$0" "$1" inbox --as-person 2>/dev/full`, process.execPath, MAIN],
          { env: { PATH: process.env.PATH ?? "", HOME: join(folder, "user-home"), ...stranger }, timeout: 20_000 },
          (error) => resolve(error === null ? 0 : typeof error.code === "number" ? error.code : -1),
        );
      });
      expect(refusedLost).toBe(EXIT.refused);
      // listen waits out a fault with a line on standard error; with it lost, it ends with 4 at once rather than
      // listen on for no one, which would end only at the timeout, with -1.
      failing = true;
      // Ended for a lost line on standard error, nobody asked it to end, so it keeps the promise that it is
      // listening, as when its starter has gone, not the ten minutes of an end it was asked for.
      const promised = (): unknown => {
        const sessions = join(folder, "state", "sessions", "acme");
        const file = readdirSync(sessions).find((name) => name.endsWith(".listener.json"));
        return file === undefined ? undefined : JSON.parse(readFileSync(join(sessions, file), "utf8")).state;
      };
      expect(await lost("listen", "2>/dev/full")).toEqual({ exit: EXIT.fault, stdout: "" });
      expect(promised()).toBe("listening");
      expect(await lost("listen", "> /dev/full 2>&1")).toEqual({ exit: EXIT.fault, stdout: "" });
      expect(promised()).toBe("listening");
      // Several processes, each starting Node and stripping the types: seconds under a full run's load.
    },
    30_000,
  );

  it("ends issue-code with its own exit code when standard output closes early, not an unhandled error (#239)", async () => {
    const server = await serve();
    const token = "owner-token-for-the-spawned-test-7c41d0b9";
    server.world("acme").host.identity.signIn(token, "ada");
    const file = join(folder, "build.yaml");
    writeFileSync(file, "topology: build\nteams:\n  payments:\n    lead: { role: lead }\n");
    const env = { POLITBURO_URL: server.url, POLITBURO_WORKSPACE: "acme", POLITBURO_TOPOLOGY: "build" };
    const applied = await politburo(["apply", file], env, { stdin: `${token}\n` });
    const lead = applied.stdout.split("\n")[1]?.split(" ")[0] ?? "";

    const issued = await politburoOutputClosed(["issue-code", lead, "--cli-version", "1.2.3"], env, {
      stdin: `${token}\n`,
    });

    expect(issued).toEqual({
      exit: EXIT.fault,
      stdout: "",
      stderr:
        "politburo: the code was issued but could not be written to standard output (EPIPE). Run issue-code again for a new code.\n",
    });
    expect(server.seen.at(-1)?.path.endsWith("/issue_enrolment_code")).toBe(true);
  }, 30_000);

  it("still ends with its exit code when a command that prints through plain standard output meets a closed one (#239)", async () => {
    // The entry point listens for standard output's errors only from a
    // command's first print through Io.print: listening from the start would
    // swallow this write's error, and the version would end with 0 though
    // nothing was written.
    const version = await politburoOutputClosed(["--version"], {});

    expect(version.exit).not.toBe(EXIT.ok);
    expect(version.stdout).toBe("");
  }, 30_000);

  it("adds one listener for standard output's errors, not one for each line listen prints (#239)", async () => {
    const server = await serve();
    const code = await codeFor(server);
    const env = { POLITBURO_URL: server.url, POLITBURO_WORKSPACE: "acme", POLITBURO_HOME: join(folder, "state") };
    expect((await politburo(["enrol"], { ...env, POLITBURO_ENROLMENT_CODE: code })).exit).toBe(EXIT.ok);
    const world = server.world("acme");
    const lead = appliedTopologyAnswer.parse(
      bodyResult(
        (
          await world.post(
            "apply_topology",
            { commandId: "apply", topology: "build", baseVersion: 0, document: DOCUMENT },
            ADA,
          )
        ).body,
      ),
    ).positions[0]?.id;
    // Node warns of a leak at an eleventh listener for one event, so twelve
    // lines would warn if each print added one.
    for (const n of Array.from({ length: 12 }, (_, i) => i)) {
      const direct = {
        commandId: `direct-${n}`,
        topology: "build",
        to: { kind: "position", position: lead },
        kind: "direct",
      };
      expect((await world.post("send", { ...direct, body: `Mail ${n}.` }, ADA)).status).toBe(200);
    }

    // Standard error read whole: the warning is Node's own, which `politburo` leaves out.
    const heard = await new Promise<Exited>((resolve) => {
      execFile(
        process.execPath,
        [MAIN, "listen", "--once"],
        { env: { PATH: process.env.PATH ?? "", HOME: join(folder, "user-home"), ...env }, timeout: 30_000 },
        (error, stdout, stderr) => {
          const exit = error === null ? 0 : typeof error.code === "number" ? error.code : -1;
          resolve({ exit, stdout, stderr });
        },
      );
    });

    expect(heard.exit).toBe(EXIT.ok);
    expect(heard.stdout.trimEnd().split("\n")).toHaveLength(12);
    expect(heard.stderr).not.toContain("MaxListenersExceededWarning");
    // Two processes, each starting Node and stripping the types: seconds under a full run's load.
  }, 30_000);

  it("ends listen cleanly, with exit 0, on an interrupt during a held receive", async () => {
    let receiving: () => void = () => {};
    const received = new Promise<void>((resolve) => {
      receiving = resolve;
    });
    const server = await serve({
      hold: { limit: () => new Promise((resolve) => setTimeout(resolve, 20_000)), held: () => receiving() },
    });
    const code = await codeFor(server);
    const home = join(folder, "state");
    const env = { POLITBURO_URL: server.url, POLITBURO_WORKSPACE: "acme", POLITBURO_HOME: home };
    expect((await politburo(["enrol"], { ...env, POLITBURO_ENROLMENT_CODE: code })).exit).toBe(EXIT.ok);

    const started = Date.now();
    const listening = new Promise<Exited>((resolve) => {
      const child = execFile(
        process.execPath,
        [MAIN, "listen"],
        { env: { PATH: process.env.PATH ?? "", HOME: join(folder, "user-home"), ...env }, timeout: 30_000 },
        (error, stdout, stderr) => {
          const exit = error === null ? 0 : typeof error.code === "number" ? error.code : -1;
          resolve({ exit, stdout, stderr: withoutNodeWarnings(stderr) });
        },
      );
      // Interrupted once its receive is held.
      void received.then(() => child.kill("SIGINT"));
    });
    const listened = await listening;

    expect(listened).toEqual({ exit: EXIT.ok, stdout: "", stderr: "" });
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(server.seen.filter((seen) => seen.path.endsWith("/receive"))).toHaveLength(1);
  }, 30_000);

  it("tells the bound session at its very next prompt that a listen killed without a word is gone, before its promise lapses (#255)", async () => {
    let receiving: () => void = () => {};
    const received = new Promise<void>((resolve) => {
      receiving = resolve;
    });
    const server = await serve({
      hold: { limit: () => new Promise((resolve) => setTimeout(resolve, 20_000)), held: () => receiving() },
    });
    const code = await codeFor(server);
    const home = join(folder, "state");
    const env = { POLITBURO_URL: server.url, POLITBURO_WORKSPACE: "acme", POLITBURO_HOME: home };
    const enrolled = await politburo(["enrol"], { ...env, POLITBURO_ENROLMENT_CODE: code });
    expect(enrolled.exit).toBe(EXIT.ok);
    // The session's own call of enrol, followed by its tool-use hook, binds the position to it.
    const call = (stdout: string): string =>
      JSON.stringify({ session_id: "session-a", hook_event_name: "PostToolUse", tool_response: { stdout } });
    expect((await politburo(["hook", "tool-use", "--hook-input"], env, { stdin: call(enrolled.stdout) })).exit).toBe(
      EXIT.ok,
    );

    const before = Date.now();
    const killed = new Promise<NodeJS.Signals | null>((resolve) => {
      const child = execFile(process.execPath, [MAIN, "listen"], {
        env: { PATH: process.env.PATH ?? "", HOME: join(folder, "user-home"), ...env },
        timeout: 30_000,
      });
      child.on("exit", (_code, signal) => resolve(signal));
      // Killed once its receive is held, as a harness that restarts kills what it started, with no handler run.
      void received.then(() => child.kill("SIGKILL"));
    });
    expect(await killed).toBe("SIGKILL");

    const [file = ""] = readdirSync(join(home, "sessions", "acme")).filter((name) => name.endsWith(".listener.json"));
    const kept: unknown = JSON.parse(readFileSync(join(home, "sessions", "acme", file), "utf8"));
    if (typeof kept !== "object" || kept === null || !("until" in kept) || typeof kept.until !== "number") {
      throw new Error("The listener kept no promise");
    }
    // It promised a receive's wait, a call's timeout and the grace, which its end does not wait out.
    expect(kept.until).toBeGreaterThan(before + 45_000 + 30_000 + 120_000);

    // The operating system says its process is gone, so the very next prompt tells the session, with no second look.
    const prompt = JSON.stringify({ session_id: "session-a", hook_event_name: "UserPromptSubmit", prompt: "carry on" });
    const next = await politburo(["hook", "prompt-submit", "--hook-input"], env, { stdin: prompt });
    expect([next.exit, next.stderr]).toEqual([EXIT.ok, ""]);
    expect(next.stdout).toMatch(
      /^politburo: your listener stopped\. Run `.+ listen --position \S+` under Monitor\.\n$/,
    );
  }, 30_000);

  it("ends with the usage code for a usage error", async () => {
    expect((await politburo(["enrol"], {})).exit).toBe(EXIT.usage);
  });
});

/** A forward proxy on the loopback that tunnels CONNECT and records each target. */
async function proxy(): Promise<{ readonly url: string; readonly tunnels: readonly string[] }> {
  const tunnels: string[] = [];
  const server: Server = createServer((_request, response) => {
    response.writeHead(405).end();
  });
  server.on("connect", (request, socket, head) => {
    const target = request.url ?? "";
    tunnels.push(target);
    const [host = "", port = ""] = target.split(":");
    const upstream = connect(Number(port), host, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The proxy has no port");
  return { url: `http://127.0.0.1:${address.port}`, tunnels };
}

/** A key and a certificate for 127.0.0.1, made for this test run by openssl. */
function certificate(): { readonly key: string; readonly cert: string; readonly file: string } {
  const key = join(folder, "key.pem");
  const file = join(folder, "cert.pem");
  execFileSync(
    "openssl",
    [
      ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1"],
      ...["-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", file],
    ],
    { stdio: "ignore" },
  );
  return { key: readFileSync(key, "utf8"), cert: readFileSync(file, "utf8"), file };
}

// A body an agent reads through `read` or `fetch-return` goes to a pipe, since
// an agent's output is one, and #425 found the body given there as it was
// sent, hidden characters and all, while a test whose stream was said to be a
// terminal passed. So these run the CLI as its own process, with its output a
// pipe, and answer its call with the body: the server's own fetch is tested
// elsewhere, and what is under test here is what reaches the pipe.
describe("a body printed to a pipe (#425)", () => {
  // One of each kind #130's rule escapes: C0 controls, DEL, C1 controls (U+009B
  // begins a terminal sequence), the line and paragraph separators, a bidi
  // override, embedding and isolate, a tag character, the zero-width space, a
  // variation selector, the soft hyphen and the BOM.
  const HIDDEN = [
    "\u0000",
    "\u0007",
    "\u001b",
    "\r",
    "\u007f",
    "\u0085",
    "\u009b",
    "\u2028",
    "\u2029",
    "\u202a",
    "\u202e",
    "\u2066",
    "\u2069",
    "\u{e0041}",
    "\u{e007f}",
    "\u200b",
    "\ufe00",
    "\u{e0100}",
    "\u00ad",
    "\ufeff",
  ] as const;
  // Tabs, newlines, joined emoji, an emoji's presentation selector, the
  // direction marks and right-to-left script: none of it is escaped.
  const ORDINARY =
    "Plain\ttext,\nthen a family 👩\u200d👩\u200d👧, a heart ❤\ufe0f, \u200fשלום עולם\u200e and مرحبا بالعالم.\n";

  async function enrolled(answers: (operation: string) => unknown): Promise<Readonly<Record<string, string>>> {
    let answering = false;
    const server = await serve({
      intercept: (seen) => {
        const operation = seen.path.split("/").at(-1) ?? "";
        const answer = answering ? answers(operation) : undefined;
        return answer === undefined
          ? undefined
          : { kind: "answer", status: 200, body: JSON.stringify({ result: answer }) };
      },
    });
    const code = await codeFor(server);
    const env = {
      POLITBURO_URL: server.url,
      POLITBURO_WORKSPACE: "acme",
      POLITBURO_HOME: join(folder, "state"),
      POLITBURO_SESSION_LINK: "none",
    };
    const enrol = await politburo(["enrol"], { ...env, POLITBURO_ENROLMENT_CODE: code });
    expect(enrol.exit).toBe(EXIT.ok);
    answering = true;
    return env;
  }

  const fetched = (body: string): object => ({
    kind: "inform",
    sender: { kind: "person", person: "ada" },
    stamp: {
      actedAs: "person",
      topology: "build",
      topologyVersion: 1,
      person: "ada",
      role: "owner",
      grantKind: "message",
    },
    body,
  });
  const returned = (body: string): object => ({
    delivery: "d-1",
    message: "m-1",
    recipient: "p-1",
    kind: "direct",
    sentAt: 0,
    returnedAt: 0,
    reason: "hand_over",
    body,
  });
  const COMMANDS = [
    { argv: ["read", "d-1"], operation: "fetch", answer: fetched },
    { argv: ["fetch-return", "d-1"], operation: "fetch_return", answer: returned },
  ] as const;

  it.each(COMMANDS)(
    "prints no hidden character raw from $argv.0, and says on standard error how many it escaped",
    async (command) => {
      const body = `Look${HIDDEN.join("|")} here.`;
      const env = await enrolled((operation) => (operation === command.operation ? command.answer(body) : undefined));

      const ran = await politburo(command.argv, env);

      expect(ran.exit).toBe(EXIT.ok);
      for (const character of HIDDEN) expect(ran.stdout).not.toContain(character);
      expect(ran.stdout).toContain("Look\\x00|\\x07|\\x1b|\\x0d|\\x7f|\\u0085|\\u009b|\\u2028");
      expect(ran.stderr).toBe(
        `\npolitburo: the body holds ${HIDDEN.length} characters that do not show as sent, printed as escapes; ${command.argv[0]} --json gives the text exactly.\n`,
      );
    },
    30_000,
  );

  it.each(COMMANDS)(
    "gives an ordinary body to a pipe byte for byte from $argv.0, with nothing on standard error",
    async (command) => {
      const env = await enrolled((operation) =>
        operation === command.operation ? command.answer(ORDINARY) : undefined,
      );

      const ran = await politburo(command.argv, env);

      expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
      expect(ran.stdout.endsWith(`\n\n${ORDINARY}`)).toBe(true);
    },
    30_000,
  );

  it.each(COMMANDS)(
    "gives the body exactly with $argv.0 --json, saying nothing of escapes",
    async (command) => {
      const body = `Look${HIDDEN.join("|")} here.`;
      const env = await enrolled((operation) => (operation === command.operation ? command.answer(body) : undefined));

      const ran = await politburo([...command.argv, "--json"], env);

      expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
      for (const character of HIDDEN) expect(ran.stdout).not.toContain(character);
      expect(JSON.parse(ran.stdout).body).toBe(body);
    },
    30_000,
  );
});

describe("a proxy named in the environment", () => {
  // Its own timeout: it makes a key with openssl and spawns the CLI, which starts itself again for the proxy, two
  // Node starts and a key, about a second on a fast machine and past Vitest's five seconds on a loaded one (#268).
  it("carries the call to an HTTPS server, as a cloud session's proxy must", async () => {
    const tls = certificate();
    const server = await serve({ tls: { key: tls.key, cert: tls.cert } });
    const code = await codeFor(server);
    const through = await proxy();

    const enrolled = await politburo(["enrol"], {
      POLITBURO_URL: server.url,
      POLITBURO_WORKSPACE: "acme",
      POLITBURO_HOME: join(folder, "state"),
      POLITBURO_ENROLMENT_CODE: code,
      HTTPS_PROXY: through.url,
      NODE_EXTRA_CA_CERTS: tls.file,
    });

    expect([enrolled.exit, enrolled.stderr]).toEqual([EXIT.ok, ""]);
    expect(through.tunnels).toEqual([new URL(server.url).host]);
    expect(server.seen.map((seen) => seen.path)).toEqual(["/w/acme/v1/report_in"]);
  }, 30_000);

  it("is the only way out: with the proxy gone, the call fails rather than going around it", async () => {
    const tls = certificate();
    const server = await serve({ tls: { key: tls.key, cert: tls.cert } });
    const through = await proxy();
    const gone = through.url;
    await closers.pop()?.();

    const enrolled = await politburo(["enrol", "--json"], {
      POLITBURO_URL: server.url,
      POLITBURO_WORKSPACE: "acme",
      POLITBURO_HOME: join(folder, "state"),
      POLITBURO_ENROLMENT_CODE: "nobody.0000",
      HTTPS_PROXY: gone,
      NODE_EXTRA_CA_CERTS: tls.file,
    });

    expect(enrolled.exit).toBe(EXIT.fault);
    expect(JSON.parse(enrolled.stderr)).toEqual({ error: { code: "network", reason: expect.any(String) } });
    expect(server.seen).toEqual([]);
  }, 30_000);
});

// A proxy named but never used: the CLI starts itself again for it, and its calls still go straight to the loopback.
const RESTART = { HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1" } as const;

type Started = {
  readonly child: ChildProcess;
  /** Settles once every process holding its streams has closed them: the CLI it started again, too. */
  readonly closed: Promise<Exited>;
  /** How the process itself ended. */
  readonly ended: Promise<NodeJS.Signals | number | null>;
};

/**
 * Starts `node` with these arguments, as `politburo` does, without waiting for it; with `feed`, its standard input is
 * one that `feedForWriting` made, which a test writes to whenever it likes.
 */
function start(given: {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly feed?: Feed;
  readonly stdin?: string;
}): Started {
  const { args, env, feed, stdin } = given;
  let ended: (how: NodeJS.Signals | number | null) => void = () => {};
  const endedPromise = new Promise<NodeJS.Signals | number | null>((resolve) => {
    ended = resolve;
  });
  let child: ChildProcess | undefined;
  const environment = { PATH: process.env.PATH ?? "", HOME: join(folder, "user-home"), ...env };
  const closed = new Promise<Exited>((resolve) => {
    if (feed?.kind === "pipe") {
      // `execFile` gives every child a pipe of its own for standard input, so this one is started with `spawn`, its
      // output gathered as `execFile` would. Past the timeout the first process is signalled, and while it lives it
      // passes the signal on to the CLI it started again; unlike `execFile`, this does not close its own ends of the
      // output, so where the first process is gone already, a CLI started again that hangs holds `closed` open until
      // the test's own limit.
      const started = spawn(process.execPath, args, { env: environment, stdio: [feed.from, "pipe", "pipe"] });
      // The child holds the pipe now; this process lets its own end go, so it cannot read what is meant for the child.
      feed.from.destroy();
      let stdout = "";
      let stderr = "";
      started.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
      });
      started.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      const timer = setTimeout(() => started.kill("SIGTERM"), 30_000);
      started.on("close", (code) => {
        clearTimeout(timer);
        resolve({ exit: code ?? -1, stdout, stderr: withoutNodeWarnings(stderr) });
      });
      child = started;
      return;
    }
    const [file, argv] =
      feed === undefined
        ? [process.execPath, args]
        : ["/bin/sh", ["-c", 'input=$1; shift; exec "$@" < "$input"', "sh", feed.path, process.execPath, ...args]];
    child = execFile(file, argv, { env: environment, timeout: 30_000 }, (error, stdout, stderr) => {
      const exit = error === null ? 0 : typeof error.code === "number" ? error.code : -1;
      resolve({ exit, stdout, stderr: withoutNodeWarnings(stderr) });
    });
  });
  if (child === undefined) throw new Error("execFile started nothing");
  const started = child;
  // A test that fails before it ends the process leaves it to teardown; its own pid is safe, since it is not reaped
  // until Node sees it end.
  closers.push(async () => {
    if (started.exitCode === null && started.signalCode === null) started.kill("SIGKILL");
  });
  if (stdin !== undefined) child.stdin?.end(stdin);
  child.on("exit", (code, signal) => ended(signal ?? code));
  return { child, closed, ended: endedPromise };
}

/** The process `parent` started, once it has, which the test ends at the latest when it is over. */
async function startedBy(parent: ChildProcess): Promise<number> {
  const until = Date.now() + 10_000;
  while (Date.now() < until) {
    let listed = "";
    try {
      listed = execFileSync("pgrep", ["-P", String(parent.pid)], { encoding: "utf8" });
    } catch (error) {
      // pgrep ends with 1 when it finds none yet; any other failure, a missing pgrep among them, is the test's to report.
      if (!(typeof error === "object" && error !== null && "status" in error && error.status === 1)) throw error;
    }
    const [pid] = listed.split("\n").filter((line) => line !== "");
    if (pid !== undefined) {
      const began = startTime(pid);
      closers.push(async () => {
        // Once the process is gone another can take its pid: kill only the process that began when this one did.
        if (began === "" || startTime(pid) !== began) return;
        try {
          process.kill(Number(pid), "SIGKILL");
        } catch {
          // Gone between the look and the kill.
        }
      });
      return Number(pid);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("The process started nothing");
}

/**
 * When the process of this pid began, or "" when no process holds the pid: in clock ticks since boot from
 * `/proc/<pid>/stat` where Linux gives one, and to the second from `ps` elsewhere, as on macOS. `read` reads
 * `/proc/<pid>/stat`, and is not asked where there is no `/proc`.
 */
function startTime(pid: string, read: (path: string) => string = (path) => readFileSync(path, "latin1")): string {
  if (existsSync("/proc/self/stat")) {
    try {
      // The fields after the name, which ends at the last closing bracket, start at the third; the start is the 22nd.
      const stat = read(`/proc/${pid}/stat`);
      return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? "";
    } catch (error) {
      // ENOENT when the process was gone before the open, ESRCH when it ended between the open and the read (#341).
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error.code === "ENOENT" || error.code === "ESRCH")
      )
        return "";
      throw error;
    }
  }
  try {
    return execFileSync("ps", ["-o", "lstart=", "-p", pid], { encoding: "utf8" }).trim();
  } catch (error) {
    // ps ends with 1 when no process holds the pid; any other failure is the test's to report.
    if (typeof error === "object" && error !== null && "status" in error && error.status === 1) return "";
    throw error;
  }
}

/** Standard input for `start`, that `feedForWriting` made. */
type Feed = { readonly kind: "fifo"; readonly path: string } | { readonly kind: "pipe"; readonly from: Readable };

/**
 * Standard input that the test writes to whenever it likes, and that does not end when the process `start` started
 * ends: Node ends the pipe it gives a child when the child ends, which would end the input of the CLI started again
 * with it. `write` writes the text and ends the input. On every platform but macOS it is a FIFO made at `path`, which
 * the shell opens. On macOS, Node 26.15.0's `process.stdin` never ends on a FIFO opened so, while a blocking read of it
 * and the pipe Node gives a child work (#622), so there it is the pipe Node gave a `cat` this test starts, open until
 * `cat` ends. Every Node on macOS gets the pipe, though only 26.15.0 was tried there.
 */
function feedForWriting(path: string): { readonly feed: Feed; readonly write: (text: string) => Promise<void> } {
  if (process.platform === "darwin") {
    const cat = spawn("cat", [], { stdio: ["pipe", "pipe", "ignore"] });
    closers.push(async () => {
      if (cat.exitCode === null && cat.signalCode === null) cat.kill("SIGKILL");
    });
    return {
      feed: { kind: "pipe", from: cat.stdout },
      write: (text) =>
        new Promise((resolve, reject) =>
          cat.stdin.end(text, (error?: Error | null) => (error ? reject(error) : resolve())),
        ),
    };
  }
  return { feed: { kind: "fifo", path }, write: fifoForWriting(path) };
}

/**
 * A FIFO made at `path`, its end opened for writing, which teardown closes however the test ended, and a function that
 * writes the text and closes it. An open for writing waits for a reader, so teardown opens the reading end without
 * waiting, which lets an open no reader met end.
 */
function fifoForWriting(path: string): (text: string) => Promise<void> {
  execFileSync("mkfifo", [path]);
  const writing = open(path, "w");
  closers.push(async () => {
    const reading = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      await (await writing).close();
    } finally {
      await reading.close();
    }
  });
  return async (text) => {
    const writer = await writing;
    await writer.writeFile(text);
    await writer.close();
  };
}

/** A server that holds a receive for 20 seconds, and a promise of the first hold, with a session enrolled at it. */
async function heldSession(): Promise<{
  readonly server: LoopbackServer;
  readonly env: Readonly<Record<string, string>>;
  readonly held: Promise<void>;
  readonly enrolled: string;
}> {
  let receiving: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    receiving = resolve;
  });
  const server = await serve({
    hold: { limit: () => new Promise((resolve) => setTimeout(resolve, 20_000)), held: () => receiving() },
  });
  const code = await codeFor(server);
  const env = { POLITBURO_URL: server.url, POLITBURO_WORKSPACE: "acme", POLITBURO_HOME: join(folder, "state") };
  const enrolled = await politburo(["enrol"], { ...env, POLITBURO_ENROLMENT_CODE: code });
  expect(enrolled.exit).toBe(EXIT.ok);
  return { server, env, held, enrolled: enrolled.stdout };
}

const receives = (server: LoopbackServer): number =>
  server.seen.filter((seen) => seen.path.endsWith("/receive")).length;

// Each test starts Node two or three times, and some wait out a hold: their own timeouts.
describe("the CLI started again for a proxy", () => {
  it("ends listen when the process that started it again is killed with no handler run (#264)", async () => {
    const { server, env, held } = await heldSession();

    const began = Date.now();
    const outer = start({ args: [MAIN, "listen"], env: { ...env, ...RESTART } });
    await held;
    await startedBy(outer.child);
    outer.child.kill("SIGKILL");

    // The streams close only once the listen started again has ended too.
    expect(await outer.closed).toEqual({ exit: -1, stdout: "", stderr: "" });
    expect(await outer.ended).toBe("SIGKILL");
    expect(Date.now() - began).toBeLessThan(20_000);
    expect(receives(server)).toBe(1);
  }, 30_000);

  it("leaves the hooks to tell the session at its next prompt that a listen its starter's end ended is gone (#264)", async () => {
    const { env, held, enrolled } = await heldSession();
    // The session's own call of enrol, followed by its tool-use hook, binds the position to it.
    const call = JSON.stringify({
      session_id: "session-a",
      hook_event_name: "PostToolUse",
      tool_response: { stdout: enrolled },
    });
    expect((await politburo(["hook", "tool-use", "--hook-input"], env, { stdin: call })).exit).toBe(EXIT.ok);

    // The test starts it as the CLI starts itself again, with the mark and a channel, so it is the test's own child
    // and the test reaps it: an orphan of a killed starter is left to PID 1, which may reap it late or never, and until
    // it does the operating system still lists it, as a zombie. The test before kills a real starter.
    const listen = spawn(process.execPath, [MAIN, "listen"], {
      env: { PATH: process.env.PATH ?? "", HOME: join(folder, "user-home"), ...env, POLITBURO_RESTARTED: "1" },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    closers.push(async () => {
      listen.kill("SIGKILL");
    });
    const exited = new Promise<NodeJS.Signals | number | null>((resolve) => {
      listen.on("exit", (code, signal) => resolve(signal ?? code));
    });
    await held;
    listen.disconnect();
    expect(await exited).toBe(EXIT.ok);

    // Nobody asked it to end, so it promised no time to be armed again, which an interrupt's end does and the hook would wait out.
    const prompt = JSON.stringify({ session_id: "session-a", hook_event_name: "UserPromptSubmit", prompt: "carry on" });
    const next = await politburo(["hook", "prompt-submit", "--hook-input"], env, { stdin: prompt });
    expect([next.exit, next.stderr]).toEqual([EXIT.ok, ""]);
    expect(next.stdout).toMatch(
      /^politburo: your listener stopped\. Run `.+ listen --position \S+` under Monitor\.\n$/,
    );
  }, 30_000);

  it("ends listen at once when the process that started it again went before it could listen, and the next prompt tells the session (#264)", async () => {
    const { server, env, enrolled } = await heldSession();
    const call = JSON.stringify({
      session_id: "session-a",
      hook_event_name: "PostToolUse",
      tool_response: { stdout: enrolled },
    });
    expect((await politburo(["hook", "tool-use", "--hook-input"], env, { stdin: call })).exit).toBe(EXIT.ok);

    // Told it was started again, with no channel: the process that started it is already gone.
    const began = Date.now();
    const listened = await politburo(["listen"], { ...env, POLITBURO_RESTARTED: "1" });

    expect(listened).toEqual({ exit: EXIT.ok, stdout: "", stderr: "" });
    expect(Date.now() - began).toBeLessThan(20_000);
    expect(receives(server)).toBe(0);
    // It had kept no promise yet, so it keeps one as it ends: with none, the hooks would never tell.
    const prompt = JSON.stringify({ session_id: "session-a", hook_event_name: "UserPromptSubmit", prompt: "carry on" });
    const next = await politburo(["hook", "prompt-submit", "--hook-input"], env, { stdin: prompt });
    expect([next.exit, next.stderr]).toEqual([EXIT.ok, ""]);
    expect(next.stdout).toMatch(
      /^politburo: your listener stopped\. Run `.+ listen --position \S+` under Monitor\.\n$/,
    );
  }, 30_000);

  it("leaves a listen whose channel another program opened running when that program is killed", async () => {
    const { server, env, held } = await heldSession();
    const program =
      'import { spawn } from "node:child_process";' +
      'spawn(process.execPath, [process.argv[1], "listen"], { stdio: ["inherit", "inherit", "inherit", "ipc"] });';

    const outer = start({ args: ["--input-type=module", "-e", program, MAIN], env: env });
    await held;
    const listen = await startedBy(outer.child);
    outer.child.kill("SIGKILL");
    let closed = false;
    void outer.closed.then(() => {
      closed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 3_000));

    expect(closed).toBe(false);
    process.kill(listen, "SIGINT");
    expect(await outer.closed).toEqual({ exit: -1, stdout: "", stderr: "" });
    expect(receives(server)).toBe(1);
  }, 30_000);

  it("passes on no mark that it was started again to a process it starts", async () => {
    const server = await serve();
    const code = await codeFor(server);
    const env = { POLITBURO_URL: server.url, POLITBURO_WORKSPACE: "acme", POLITBURO_HOME: join(folder, "state") };
    const enrolled = await politburo(["enrol"], { ...env, POLITBURO_ENROLMENT_CODE: code });
    expect(enrolled.exit).toBe(EXIT.ok);
    // Run before the CLI in every process the hook's own `execArgv` reaches, the heartbeat it starts among them.
    const probe = join(folder, "probe.mjs");
    const seen = join(folder, "seen");
    writeFileSync(
      probe,
      'import { appendFileSync } from "node:fs";\n' +
        'if (process.argv.includes("heartbeat")) appendFileSync(process.env.PROBE_SEEN, (process.env.POLITBURO_RESTARTED ?? "none") + "\\n");\n',
    );
    const input = JSON.stringify({
      session_id: "session-a",
      hook_event_name: "PostToolUse",
      tool_response: { stdout: enrolled.stdout },
    });

    // As a process started again would be, with the mark and no channel; a hook is never started so, but what it starts shows.
    const hooked = await start({
      args: ["--import", probe, MAIN, "hook", "tool-use", "--hook-input"],
      env: { ...env, POLITBURO_RESTARTED: "1", PROBE_SEEN: seen },
      stdin: input,
    }).closed;
    expect(hooked.exit).toBe(EXIT.ok);
    // The file is made before its line is written: wait for the line, by the clock.
    const until = Date.now() + 10_000;
    const line = (): string => (existsSync(seen) ? readFileSync(seen, "utf8") : "");
    while (!line().endsWith("\n") && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));

    expect(line()).toBe("none\n");
  }, 30_000);

  // Every other command does as it did, the channel open or its other end gone: one that prints, one that sends.
  for (const parent of ["open", "gone"] as const) {
    it(`sends and prints as before, with the process that started it again ${parent === "open" ? "there" : "killed"}`, async () => {
      const server = await serve();
      const code = await codeFor(server);
      const env = { POLITBURO_URL: server.url, POLITBURO_WORKSPACE: "acme", POLITBURO_HOME: join(folder, "state") };
      expect((await politburo(["enrol"], { ...env, POLITBURO_ENROLMENT_CODE: code })).exit).toBe(EXIT.ok);

      // It waits for its body on standard input, so the process that started it can go first.
      // Made before the CLI starts: on Linux the shell opens the FIFO only once this has opened its end for writing.
      const input = feedForWriting(join(folder, "input"));
      const outer = start({
        args: [MAIN, "send", "--to-owners", "--kind", "inform"],
        env: { ...env, ...RESTART },
        feed: input.feed,
      });
      await startedBy(outer.child);
      if (parent === "gone") {
        outer.child.kill("SIGKILL");
        expect(await outer.ended).toBe("SIGKILL");
      }
      await input.write("Blocked: needs a person.");
      const sent = await outer.closed;

      expect([sent.exit, sent.stderr]).toEqual([parent === "open" ? EXIT.ok : -1, ""]);
      expect(sent.stdout).toMatch(/^\S+\n$/);
      expect(server.seen.map((seen) => seen.path.split("/").at(-1))).toEqual(["report_in", "send"]);
    }, 30_000);

    it(`applies and prints as before, with the process that started it again ${parent === "open" ? "there" : "killed"}`, async () => {
      const server = await serve();
      const token = "owner-token-for-the-spawned-test-5e2a91c7";
      server.world("acme").host.identity.signIn(token, "ada");
      const file = join(folder, "build.yaml");
      writeFileSync(file, "topology: build\nteams:\n  payments:\n    lead: { role: lead }\n");
      const env = { POLITBURO_URL: server.url, POLITBURO_WORKSPACE: "acme", POLITBURO_TOPOLOGY: "build" };

      // It waits for the owner token on standard input, so the process that started it can go first.
      // Made before the CLI starts: on Linux the shell opens the FIFO only once this has opened its end for writing.
      const input = feedForWriting(join(folder, "input"));
      const outer = start({ args: [MAIN, "apply", file], env: { ...env, ...RESTART }, feed: input.feed });
      await startedBy(outer.child);
      if (parent === "gone") {
        outer.child.kill("SIGKILL");
        expect(await outer.ended).toBe("SIGKILL");
      }
      await input.write(`${token}\n`);
      const applied = await outer.closed;

      expect([applied.exit, applied.stderr]).toEqual([parent === "open" ? EXIT.ok : -1, ""]);
      expect(applied.stdout).toMatch(/^Applied topology build at version 1\.\n\S+ payments\/lead\n$/);
    }, 30_000);
  }

  it("ends as listen does, with no line of its own, when listen ends first", async () => {
    const server = await serve();
    const code = await codeFor(server);
    const env = { POLITBURO_URL: server.url, POLITBURO_WORKSPACE: "acme", POLITBURO_HOME: join(folder, "state") };
    expect((await politburo(["enrol"], { ...env, POLITBURO_ENROLMENT_CODE: code })).exit).toBe(EXIT.ok);
    const world = server.world("acme");
    const lead = appliedTopologyAnswer.parse(
      bodyResult(
        (
          await world.post(
            "apply_topology",
            { commandId: "apply", topology: "build", baseVersion: 0, document: DOCUMENT },
            ADA,
          )
        ).body,
      ),
    ).positions[0]?.id;
    const direct = { commandId: "direct", topology: "build", to: { kind: "position", position: lead }, kind: "direct" };
    expect((await world.post("send", { ...direct, body: "Ship it." }, ADA)).status).toBe(200);

    // It ends by itself after the receive that brings the notice, the channel's other end still there.
    const listened = await start({ args: [MAIN, "listen", "--once"], env: { ...env, ...RESTART } }).closed;

    expect([listened.exit, listened.stderr]).toEqual([EXIT.ok, ""]);
    expect(listened.stdout).toMatch(/^\S+ \S+ \S+\n$/);
  }, 30_000);

  it("ends with the code listen ends with, and says only what listen says", async () => {
    const env = {
      POLITBURO_URL: "http://127.0.0.1:9",
      POLITBURO_WORKSPACE: "acme",
      POLITBURO_HOME: join(folder, "state"),
    };

    const direct = await politburo(["listen", "--no-such-option"], env);
    const restarted = await politburo(["listen", "--no-such-option"], { ...env, ...RESTART });

    expect(direct.exit).toBe(EXIT.usage);
    expect(restarted).toEqual(direct);
  }, 30_000);
});

// The test's own helper, since a test that meets a process ending during its read fails in its clean-up (#341).
describe("startTime", () => {
  // Each code with the words and the call a real one comes from: an ENOENT or EACCES from the open, an ESRCH from the read (#347).
  const raised = {
    ESRCH: { words: "no such process", syscall: "read" },
    ENOENT: { words: "no such file or directory", syscall: "open" },
    EACCES: { words: "permission denied", syscall: "open" },
  } as const;
  const failing = (code: keyof typeof raised) => (): string => {
    const { words, syscall } = raised[code];
    throw Object.assign(new Error(`${code}: ${words}, ${syscall}`), { code, syscall });
  };

  it.skipIf(!existsSync("/proc/self/stat"))(
    "reads a process that ended between the open and the read, or before the open, as gone, and passes on any other failure (skipped where there is no /proc, which this branch reads)",
    () => {
      expect(startTime("1", failing("ESRCH"))).toBe("");
      expect(startTime("1", failing("ENOENT"))).toBe("");
      expect(() => startTime("1", failing("EACCES"))).toThrow("EACCES");
    },
  );
});
