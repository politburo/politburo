import http from "node:http";
import { afterEach, describe, expect, test } from "vitest";
import { probePath, told } from "./settle-probe.ts";

// The ask the platform run makes of a server, against one on this machine
// that answers as the host does, as the platform did in run 52597464079
// (#545), or not at all.

const TOKEN = "owner-token-for-the-probe";
const ROUTE_UNKNOWN = JSON.stringify({ error: { code: "route_unknown" } });
const JSON_TYPE = { "content-type": "application/json" };
const isProbe = (path: string): boolean => /^\/w\/settle-probe-[^/]+\/v1\/settle_probe$/.test(path);

type Answering = (
  path: string,
  authorization: string | undefined,
) =>
  | {
      readonly status: number;
      readonly headers?: Readonly<Record<string, string>>;
      readonly body: string;
    }
  | "hang";

/** The host's own answers: the root tells the owner its version, and an unopened workspace's object is unknown to a stranger. */
const host: Answering = (path, authorization) => ({
  status: 404,
  headers:
    path === "/" && authorization === `Owner ${TOKEN}`
      ? { ...JSON_TYPE, "politburo-host-version": "9.9.1" }
      : JSON_TYPE,
  body: ROUTE_UNKNOWN,
});

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((closed) => server.close(closed))));
});

async function serving(answering: Answering): Promise<{
  readonly baseUrl: string;
  readonly connections: () => number;
  readonly asked: readonly string[];
}> {
  let connections = 0;
  const asked: string[] = [];
  const server = http.createServer((request, response) => {
    const path = request.url ?? "";
    asked.push(`${request.method} ${path} ${request.headers.authorization ?? "with no credential"}`);
    const answer = answering(path, request.headers.authorization);
    if (answer === "hang") return;
    response.writeHead(answer.status, answer.headers ?? {});
    response.end(answer.body);
  });
  server.on("connection", () => {
    connections += 1;
  });
  servers.push(server);
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}`, connections: () => connections, asked };
}

describe("the platform run's ask of a server", () => {
  test("tells the root's version once the root and a workspace's object both answer as the host, each on a new connection", async () => {
    const server = await serving(host);
    for (let ask = 0; ask < 3; ask += 1)
      expect(await told({ baseUrl: server.baseUrl, ownerToken: TOKEN, limitMs: 2_000 })).toBe("9.9.1");
    expect(server.connections()).toBe(6);
    expect(server.asked.filter((asked) => asked === `GET / Owner ${TOKEN}`)).toHaveLength(3);
    const probes = server.asked.filter((asked) => asked.startsWith("GET /w/"));
    // Each ask a workspace of its own, which no object before it started.
    expect(new Set(probes).size).toBe(3);
    for (const probe of probes)
      expect(probe).toMatch(/^GET \/w\/settle-probe-[0-9a-f-]{36}\/v1\/settle_probe with no credential$/);
    // A workspace's id is 64 characters at the most.
    expect(probePath().split("/")[2]?.length).toBeLessThanOrEqual(64);
  });

  test.each([
    ["the platform's own 404 at the object", { status: 404, body: "Not Found" }],
    ["the platform's own 404 at the object, as JSON of another shape", { status: 404, headers: JSON_TYPE, body: "{}" }],
    ["an object not yet able to start", { status: 500, headers: JSON_TYPE, body: '{"error":{"code":"fault"}}' }],
    [
      "another answer of the host",
      { status: 401, headers: JSON_TYPE, body: '{"error":{"code":"caller_unidentified"}}' },
    ],
  ] as const)("tells nothing where the root tells its version and the object answers %s", async (_, answer) => {
    const server = await serving((path, authorization) => (isProbe(path) ? answer : host(path, authorization)));
    expect(await told({ baseUrl: server.baseUrl, ownerToken: TOKEN, limitMs: 2_000 })).toBeUndefined();
  });

  test("tells nothing where the root answers the platform's own 404, or with no version", async () => {
    const platform = await serving((path, authorization) =>
      path === "/" ? { status: 404, body: "Not Found" } : host(path, authorization),
    );
    expect(await told({ baseUrl: platform.baseUrl, ownerToken: TOKEN, limitMs: 2_000 })).toBeUndefined();
    const versionless = await serving(host);
    expect(await told({ baseUrl: versionless.baseUrl, ownerToken: "another-token", limitMs: 2_000 })).toBeUndefined();
  });

  test("tells nothing at its limit where the object takes the call and does not answer", async () => {
    const server = await serving((path, authorization) => (isProbe(path) ? "hang" : host(path, authorization)));
    const started = Date.now();
    expect(await told({ baseUrl: server.baseUrl, ownerToken: TOKEN, limitMs: 500 })).toBeUndefined();
    expect(Date.now() - started).toBeGreaterThanOrEqual(450);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test("tells nothing where nothing answers at the address", async () => {
    const server = await serving(host);
    const { baseUrl } = server;
    await new Promise((closed) => servers.splice(0)[0]?.close(closed));
    expect(await told({ baseUrl, ownerToken: TOKEN, limitMs: 2_000 })).toBeUndefined();
  });
});
