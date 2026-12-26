import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { deploy } from "./deploy.ts";
import { runWrangler } from "./run-wrangler.ts";

// The deploy command running the pinned Wrangler itself, pointed at a local server that answers its calls as the
// platform's API does, so the words the command reads are Wrangler's own and not a test's guess at them (#436).
// Every run names a proxy that refuses and records whatever reaches it, with only the local server exempt, and a
// test fails if anything reached it: nothing here may reach the platform. The account and token are made up.

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const require = createRequire(import.meta.url);
const BIN = join(dirname(require.resolve("wrangler/package.json")), "bin", "wrangler.js");

/** A run of the real Wrangler takes a second or two at each start, and a first deploy starts it four times. */
const WRANGLER_TIMEOUT_MS = 120_000;

const scratch = mkdtempSync(join(tmpdir(), "politburo-wrangler-answers-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type Reply = { readonly status: number; readonly body: unknown };
const ok = (result: unknown): Reply => ({ status: 200, body: { success: true, errors: [], messages: [], result } });
const refused = (status: number, code: number, message: string): Reply => ({
  status,
  body: { success: false, errors: [{ code, message }], messages: [], result: null },
});

/** The platform's answers to a first deploy of `my-team`, for paths under the account, by method and path. */
function platform({ worker, secrets }: { readonly worker: "none" | "exists"; readonly secrets: readonly string[] }) {
  return (method: string, path: string): Reply | undefined => {
    const at = `${method} ${path}`;
    if (at === "GET /workers/scripts/my-team/secrets")
      return worker === "none"
        ? refused(404, 10007, "This Worker does not exist on your account.")
        : ok(secrets.map((name) => ({ name, type: "secret_text" })));
    if (at === "PUT /workers/scripts/my-team/secrets") return ok({ name: "set", type: "secret_text" });
    if (at === "GET /workers/services/my-team")
      return worker === "none"
        ? refused(404, 10090, "workers.api.error.service_not_found")
        : ok({ default_environment: { environment: "production", script: { tag: "t" } } });
    if (at === "GET /workers/subdomain") return ok({ subdomain: "example-account" });
    if (at === "GET /workers/scripts/my-team/deployments") return ok({ deployments: [] });
    if (at === "GET /workers/scripts/my-team/settings") return ok({});
    if (at === "PUT /workers/scripts/my-team") return ok({ id: "my-team", etag: "e", startup_time_ms: 1 });
    if (at === "GET /workers/workers/my-team") return ok({ subdomain: { enabled: false, previews_enabled: false } });
    if (at === "POST /workers/scripts/my-team/subdomain") return ok({ enabled: true, previews_enabled: true });
    return undefined;
  };
}

async function listening(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("the server has no address");
  return `http://127.0.0.1:${(address satisfies AddressInfo).port}`;
}

let made = 0;

/** The deploy command run with `args`, its Wrangler the pinned one, against a server that answers with `answer`. */
async function deployAgainst(args: readonly string[], answer: (method: string, path: string) => Reply | undefined) {
  made += 1;
  const root = join(scratch, String(made));
  const packageFolder = join(root, "package");
  mkdirSync(join(packageFolder, "dist"), { recursive: true });
  writeFileSync(join(packageFolder, "dist", "worker.js"), "export default {};\n");
  writeFileSync(
    join(packageFolder, "dist", "worker-settings.json"),
    JSON.stringify({ compatibility_date: "2026-12-01", vars: { HOST_VERSION: "1.2.0" }, migrations: [] }),
  );
  const asked: string[] = [];
  const proxied: string[] = [];
  const prefix = `/client/v4/accounts/${ACCOUNT}`;
  const api = http.createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      const path = (request.url ?? "").split("?")[0] ?? "";
      const reply = path.startsWith(prefix) ? answer(request.method ?? "", path.slice(prefix.length)) : undefined;
      asked.push(`${request.method} ${path.startsWith(prefix) ? path.slice(prefix.length) : path}`);
      const given = reply ?? refused(404, 9999, "not answered by the test's server");
      response.writeHead(given.status, { "content-type": "application/json" });
      response.end(JSON.stringify(given.body));
    });
  });
  const proxy = http.createServer((request, response) => {
    proxied.push(`${request.method} ${request.url}`);
    response.writeHead(403);
    response.end();
  });
  proxy.on("connect", (request, socket) => {
    proxied.push(`CONNECT ${request.url}`);
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });
  const apiAt = await listening(api);
  const proxyAt = await listening(proxy);
  const home = join(root, "home");
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    CLOUDFLARE_API_BASE_URL: `${apiAt}/client/v4`,
    CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
    CLOUDFLARE_API_TOKEN: "made-up-token-for-a-local-test",
    HTTPS_PROXY: proxyAt,
    HTTP_PROXY: proxyAt,
    https_proxy: proxyAt,
    http_proxy: proxyAt,
    NO_PROXY: "127.0.0.1",
    no_proxy: "127.0.0.1",
    WRANGLER_SEND_METRICS: "false",
  };
  const out: string[] = [];
  const err: string[] = [];
  const said: string[] = [];
  let byte = 0;
  try {
    const code = await deploy({
      args,
      home: join(root, "config", "politburo"),
      packageFolder,
      version: "1.2.0",
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      wrangler: async (wranglerArgs, { cwd, input, show }) => {
        const run = await runWrangler({
          bin: BIN,
          args: wranglerArgs,
          cwd,
          show,
          write: () => {},
          env,
          ...(input === undefined ? {} : { input }),
        });
        said.push(run.out);
        return run;
      },
      fetch: async () => new Response(null, { status: 404 }),
      randomBytes: (count) => Uint8Array.from({ length: count }, () => (byte++ * 37 + 11) % 256),
    });
    return { code, out, err, asked, proxied, said };
  } finally {
    api.close();
    proxy.close();
  }
}

describe("the pinned Wrangler's own answers, read by the deploy command", () => {
  it(
    "deploys a new name: Wrangler's not-found for this Worker is no Worker, and the workers.dev address is read",
    async () => {
      const result = await deployAgainst(["deploy", "--name", "my-team"], platform({ worker: "none", secrets: [] }));
      expect(result.code, [...result.err, ...result.said].join("\n")).toBe(0);
      expect(result.proxied).toEqual([]);
      expect(result.out.join("\n")).toContain("at https://my-team.example-account.workers.dev.");
      // The list, the deploy's own calls, then each secret set: nothing the server was not written to answer.
      expect(result.asked[0]).toBe("GET /workers/scripts/my-team/secrets");
      expect(result.asked.filter((asked) => asked === "PUT /workers/scripts/my-team/secrets")).toHaveLength(2);
      expect(result.asked.every((asked) => platform({ worker: "none", secrets: [] })(...split(asked)))).toBe(true);
      // What Wrangler said for the list is the line the command reads, coloured as it is into a pipe.
      expect(result.said[0]).toContain('\u001b[1mWorker "my-team" not found.');
    },
    WRANGLER_TIMEOUT_MS,
  );

  it(
    "refuses an account the credential cannot read, deploying nothing",
    async () => {
      const result = await deployAgainst(["deploy", "--name", "my-team"], (method, path) =>
        method === "GET" && path === "/workers/scripts/my-team/secrets"
          ? refused(403, 10000, "Authentication error")
          : undefined,
      );
      expect(result.proxied).toEqual([]);
      expect(result.code).toBe(1);
      expect(result.err.join("\n")).toContain("Authentication error [code: 10000]");
      expect(result.asked.filter((asked) => !asked.startsWith("GET"))).toEqual([]);
    },
    WRANGLER_TIMEOUT_MS,
  );

  it(
    "reads a Worker's list of secrets from Wrangler's standard output, and sets none it lists",
    async () => {
      const answer = platform({ worker: "exists", secrets: ["DEPLOYMENT_SECRET", "OWNER_TOKEN"] });
      const result = await deployAgainst(["deploy", "--name", "my-team", "--take-over"], answer);
      expect(result.proxied).toEqual([]);
      // The list is read, so the deploy began; this server does not answer a deploy over a Worker that exists,
      // so the run stops there, which is enough: it set no secret the list named.
      expect(result.asked.slice(0, 2)).toEqual([
        "GET /workers/scripts/my-team/secrets",
        "GET /workers/services/my-team",
      ]);
      expect(result.asked.filter((asked) => asked === "PUT /workers/scripts/my-team/secrets")).toEqual([]);
      expect(result.err[0]).toBe("Wrangler did not deploy the Worker:");
    },
    WRANGLER_TIMEOUT_MS,
  );

  it(
    "builds without deploying in a dry run, asking the server nothing",
    async () => {
      const result = await deployAgainst(["deploy", "--name", "my-team", "--dry-run"], () => undefined);
      expect(result.code, [...result.err, ...result.said].join("\n")).toBe(0);
      expect(result.proxied).toEqual([]);
      expect(result.asked).toEqual([]);
      expect(result.said[0]).toContain("--dry-run: exiting now.");
    },
    WRANGLER_TIMEOUT_MS,
  );
});

function split(asked: string): [string, string] {
  const [method = "", path = ""] = asked.split(" ");
  return [method, path];
}
