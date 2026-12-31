import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { BUILT_SETTINGS, BUILT_WORKER } from "../build/build.ts";
import { freePort, type LocalServer, portTaken, startLocal } from "./local-server.ts";

const held: Server[] = [];
let server: LocalServer | undefined;
let folder: string;

function fixture(inspectorPort = 0) {
  folder = mkdtempSync(join(tmpdir(), "local-server-"));
  mkdirSync(join(folder, "dist"));
  mkdirSync(join(folder, "node_modules"));
  symlinkSync(join(import.meta.dirname, "../../node_modules/wrangler"), join(folder, "node_modules/wrangler"), "dir");
  writeFileSync(
    join(folder, BUILT_SETTINGS),
    JSON.stringify({ compatibility_date: "2025-01-01", dev: { inspector_port: inspectorPort } }),
  );
  writeFileSync(join(folder, BUILT_WORKER), 'export default { fetch() { return new Response("started"); } };');
  return {
    installed: folder,
    folder,
    name: "local-test",
    state: join(folder, "state"),
    environment: { HOME: folder, PATH: process.env.PATH ?? "", CI: "true", WRANGLER_SEND_METRICS: "false" },
    ownerToken: "local-test-token",
    ownerPersonId: "local-test-owner",
    deploymentSecret: "local-test-secret",
  };
}

afterEach(async () => {
  await server?.end();
  server = undefined;
  for (const listener of held.splice(0)) await listener[Symbol.asyncDispose]();
  rmSync(folder, { recursive: true, force: true });
});

async function take(port: number) {
  const listener = createServer();
  held.push(listener);
  listener.listen(port, "127.0.0.1");
  await once(listener, "listening");
}

function track(current: LocalServer | undefined): void {
  server = current;
}

test("starts on a new port when the chosen one was taken before Wrangler could bind", async () => {
  const ports: number[] = [];
  const started = await startLocal(fixture(), track, async () => {
    const port = await freePort();
    ports.push(port);
    if (ports.length === 1) await take(port);
    return port;
  });
  expect(started.ready, started.printed()).toBe(true);
  expect(ports).toHaveLength(2);
  expect(started.port).toBe(ports[1]);
  expect(started.port).not.toBe(ports[0]);
  expect(await (await fetch(`http://127.0.0.1:${started.port}/`)).text()).toBe("started");
}, 270_000);

test("stops after three collisions and keeps Wrangler's last diagnostic", async () => {
  const started = await startLocal(fixture(), track, async () => {
    const port = await freePort();
    await take(port);
    return port;
  });
  expect(started.ready).toBe(false);
  expect(held).toHaveLength(3);
  expect(started.printed()).toContain(`Address already in use (127.0.0.1:${started.port}).`);
  expect(portTaken(started.printed(), started.port)).toBe(true);
  expect(
    portTaken(
      `✘ [ERROR] service core:user:local-test: Uncaught Error: startup exception quoting\n${started.printed()}`,
      started.port,
    ),
  ).toBe(false);
  expect(portTaken(started.printed(), started.port === 65535 ? 65534 : started.port + 1)).toBe(false);
}, 400_000);

test("reports an unrelated startup failure on the first attempt", async () => {
  const settings = fixture();
  rmSync(join(folder, BUILT_WORKER));
  let attempts = 0;
  const started = await startLocal(settings, track, () => {
    attempts++;
    return freePort();
  });
  expect(started.ready).toBe(false);
  expect(attempts).toBe(1);
  expect(started.printed()).toContain(BUILT_WORKER);
}, 150_000);

test("a Worker quoting the bind error fails immediately even if a second start would succeed", async () => {
  const settings = fixture();
  const worker = join(folder, BUILT_WORKER);
  const good = readFileSync(worker, "utf8");
  let attempts = 0;
  const started = await startLocal(settings, track, async () => {
    const port = await freePort();
    attempts++;
    const message = `startup exception quoting ✘ [ERROR] Address already in use (127.0.0.1:${port}). Please check that you are not already running a server on this address or specify a different port with --port.`;
    writeFileSync(worker, attempts === 1 ? `throw new Error(${JSON.stringify(message)});\n${good}` : good);
    return port;
  });
  expect(started.ready).toBe(false);
  expect(attempts).toBe(1);
  expect(started.printed()).toContain("startup exception quoting");
}, 150_000);

test("an occupied inspector port is not a collision on the chosen server port", async () => {
  const inspector = await freePort();
  await take(inspector);
  const settings = fixture(inspector);
  let attempts = 0;
  const started = await startLocal(settings, track, () => {
    attempts++;
    return freePort();
  });
  expect(started.ready, started.printed()).toBe(false);
  expect(attempts).toBe(1);
  // The pinned runtime names the inspector by socket, not by its port.
  expect(started.printed()).toContain('Address already in use (socket "direct:1:default")');
}, 150_000);
