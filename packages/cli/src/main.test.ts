import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    expect(enrolled.stdout).toMatch(/^Politburo: binding claim [0-9a-f]{32}, [^\n]*\nEnrolled as position /);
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
    const processing = await politburo(["ack", delivery, "--finished"], env);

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
    expect(issued.stdout).toContain("npx -y @politburo/cli@1.2.3 join pb1.");
    expect(issued.stdout).toMatch(/ pb1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[0-9a-f]{64}\b/);
    expect(issued.stderr).toMatch(/^The code for position \S+ expires at \S+\. It is used once\.\n$/);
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
      /^politburo: your listener stopped\. Run `.+ listen --once --position \S+` under Monitor\.\n$/,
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
