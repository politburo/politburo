import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { BUILT_SETTINGS, BUILT_WORKER } from "../build/build.ts";
import { END_MS, READY_MS } from "./restart.ts";

// An installed package's Worker, served on the local runtime by the Wrangler
// it installed, as its own dependency, with the settings its command uploads:
// what the packed run (#500) and the update run (#501) serve.

/** A port on the loopback that was free a moment ago, for the local server to listen on. */
export async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  server.close();
  await once(server, "close");
  if (address === null || typeof address === "string") throw new Error("The loopback gave no port");
  return address.port;
}

export type ServeSettings = {
  /** The installed package's folder, under `node_modules`. */
  readonly installed: string;
  /** A folder of the run's own, where the server's configuration is written and Wrangler runs. */
  readonly folder: string;
  /** The Worker's name in its configuration, and the file's. */
  readonly name: string;
  readonly port: number;
  /** Where the runtime keeps the Worker's storage, which a later server given the same folder serves again. */
  readonly state: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly ownerToken: string;
  readonly ownerPersonId: string;
  readonly deploymentSecret: string;
};

export type LocalServer = {
  /**
   * Whether the server said it was ready within the time it is given. The server is handed back before this
   * settles, so an interrupt during a start of the runtime, which can take a minute, can still end it.
   */
  readonly ready: Promise<boolean>;
  /** What Wrangler and the runtime printed, with the run's two secrets taken out. */
  readonly printed: () => string;
  /** Ends the server and every process it started, by its own process group, and waits for it. */
  readonly end: () => Promise<void>;
  /** Ends them at once, for an interrupt, which waits for nothing. */
  readonly kill: () => void;
};

/** Sends the signal to the child's own process group, every process it started with it; a group gone already is no fault. */
export function signalGroup(child: ChildProcess, name: NodeJS.Signals): void {
  const group = child.pid;
  if (group === undefined) return;
  // The group may be gone already, Wrangler and the runtime with it.
  try {
    process.kill(-group, name);
  } catch (error) {
    if (Reflect.get(Object(error), "code") !== "ESRCH") throw error;
  }
}

async function end(child: ChildProcess): Promise<void> {
  // A spawn that failed made no process, and may never say it exited.
  if (child.pid === undefined) return;
  const exited = child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : once(child, "exit");
  signalGroup(child, "SIGTERM");
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([exited, new Promise((resolve) => (timer = setTimeout(resolve, END_MS)))]);
  // Cleared, or the run would wait out the ten seconds after it has finished.
  clearTimeout(timer);
  // Wrangler's exit does not end the runtime it started, which may hold the pipes open, so the group is ended whole.
  signalGroup(child, "SIGKILL");
  child.stdout?.destroy();
  child.stderr?.destroy();
}

/** Starts serving the installed package's Worker and settings at the port, on the storage in `state`. */
export function serveInstalled(settings: ServeSettings): LocalServer {
  const { installed, folder, port, ownerToken, deploymentSecret } = settings;
  const settingsFile: unknown = JSON.parse(readFileSync(join(installed, BUILT_SETTINGS), "utf8"));
  const config = join(folder, `${settings.name}.json`);
  writeFileSync(
    config,
    JSON.stringify({
      ...Object(settingsFile),
      name: settings.name,
      main: join(installed, BUILT_WORKER),
      no_bundle: true,
      vars: { ...Object(Reflect.get(Object(settingsFile), "vars")), OWNER_PERSON_ID: settings.ownerPersonId },
    }),
  );
  const wrangler = join(
    dirname(createRequire(join(installed, "package.json")).resolve("wrangler/package.json")),
    "bin",
    "wrangler.js",
  );
  // A process group of its own, so the run ends the runtime Wrangler starts with it, and nothing else.
  const child = spawn(
    process.execPath,
    [
      wrangler,
      "dev",
      "--config",
      config,
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--persist-to",
      settings.state,
      "--show-interactive-dev-session=false",
      "--var",
      `OWNER_TOKEN:${ownerToken}`,
      "--var",
      `DEPLOYMENT_SECRET:${deploymentSecret}`,
    ],
    { cwd: folder, env: settings.environment, detached: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  let printed = "";
  const ready = new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), READY_MS);
    for (const stream of [child.stdout, child.stderr]) {
      stream?.setEncoding("utf8").on("data", (text: string) => {
        printed += text;
        if (printed.includes(`Ready on http://127.0.0.1:${port}`)) {
          clearTimeout(timer);
          resolve(true);
        }
      });
    }
    child.on("close", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
  return {
    ready,
    // What Wrangler printed may name the bindings' values, the two the run made among them.
    printed: () =>
      printed.split(ownerToken).join("<owner token>").split(deploymentSecret).join("<deployment secret>").trim(),
    end: () => end(child),
    kill: () => signalGroup(child, "SIGKILL"),
  };
}

/**
 * Start before any client has the address. A port can be taken after freePort
 * closes its socket (#673). Only Wrangler's bind error for this exact address
 * permits another try. The caller owns the last process even on failure, and
 * tracks each from spawn so an interrupt can kill it while awaiting readiness.
 */
export async function startLocal(
  settings: Omit<ServeSettings, "port">,
  track: (current: LocalServer | undefined) => void,
  choosePort: () => Promise<number> = freePort,
): Promise<{ readonly port: number; readonly ready: boolean; readonly printed: () => string }> {
  for (let attempt = 1; ; attempt++) {
    const port = await choosePort();
    const current = serveInstalled({ ...settings, port });
    track(current);
    const ready = await current.ready;
    if (ready || attempt >= 3 || !portTaken(current.printed(), port)) return { port, ready, printed: current.printed };
    await current.end();
    track(undefined);
  }
}

/** Only the pinned Wrangler's own error line for the chosen socket counts.
 * A Worker can quote the same words in an unrelated startup exception. */
export function portTaken(printed: string, port: number): boolean {
  const collision = `✘ [ERROR] Address already in use (127.0.0.1:${port}). Please check that you are not already running a server on this address or specify a different port with --port.`;
  const firstError = stripVTControlCharacters(printed)
    .split("\n")
    .find((line) => line.trimStart().startsWith("✘ [ERROR]"));
  return firstError?.trim() === collision;
}
