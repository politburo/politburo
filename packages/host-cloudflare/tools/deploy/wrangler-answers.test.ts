import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { pageDeploys, pageVersion } from "../your-own-page/your-own-page.ts";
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
    // A deploy over a Worker that exists uploads a version and deploys it, then sets the script's settings.
    if (at === "POST /workers/scripts/my-team/versions" && worker === "exists")
      return ok({ id: "version-1", resources: { script: { etag: "e" } }, startup_time_ms: 1 });
    if (at === "POST /workers/scripts/my-team/deployments" && worker === "exists") return ok({ id: "deployment-1" });
    if (at === "PATCH /workers/scripts/my-team/script-settings" && worker === "exists") return ok({});
    if (at === "GET /workers/workers/my-team") return ok({ subdomain: { enabled: false, previews_enabled: false } });
    if (at === "POST /workers/scripts/my-team/subdomain") return ok({ enabled: true, previews_enabled: true });
    // A custom domain: Wrangler asks what would change, then puts the domain. Its first run adds one domain.
    if (at === "POST /workers/scripts/my-team/domains/changeset")
      return ok({ added: [{ hostname: "politburo.example.com" }], removed: [], updated: [], conflicting: [] });
    if (at === "PUT /workers/scripts/my-team/domains/records") return ok([]);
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
async function deployAgainst(
  args: readonly string[],
  answer: (method: string, path: string) => Reply | undefined,
  shell: Readonly<Record<string, string>> = {},
  /** Files to put in the deployment's own folder before the run, by name. */
  beside: Readonly<Record<string, string>> = {},
) {
  made += 1;
  const root = join(scratch, String(made));
  const deployment = join(root, "config", "politburo", "my-team");
  for (const [name, text] of Object.entries(beside)) {
    mkdirSync(deployment, { recursive: true });
    writeFileSync(join(deployment, name), text);
  }
  const packageFolder = join(root, "package");
  mkdirSync(join(packageFolder, "dist"), { recursive: true });
  writeFileSync(join(packageFolder, "dist", "worker.js"), "export default {};\n");
  writeFileSync(
    join(packageFolder, "dist", "worker-settings.json"),
    JSON.stringify({ compatibility_date: "2026-12-01", vars: { HOST_VERSION: "1.2.0" }, migrations: [] }),
  );
  const asked: string[] = [];
  /** The name of each secret a request put, and never its value. */
  const put: string[] = [];
  const proxied: string[] = [];
  const prefix = `/client/v4/accounts/${ACCOUNT}`;
  const api = http.createServer((request, response) => {
    const body: Buffer[] = [];
    request.on("data", (chunk: Buffer) => body.push(chunk));
    request.on("end", () => {
      const path = (request.url ?? "").split("?")[0] ?? "";
      if (request.method === "PUT" && path.endsWith("/secrets")) {
        const given: unknown = JSON.parse(Buffer.concat(body).toString("utf8"));
        put.push(typeof given === "object" && given !== null && "name" in given ? String(given.name) : "");
      }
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
    ...shell,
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
    return { code, out, err, asked, put, proxied, said, home: join(root, "config", "politburo") };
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

  for (const [variable, value] of [
    ["CLOUDFLARE_ENV", "staging"],
    ["WRANGLER_CI_OVERRIDE_NAME", "other-team"],
  ] as const) {
    it(
      `deploys a new name whole with ${variable} set in the shell, every step to the Worker it names`,
      async () => {
        const answer = platform({ worker: "none", secrets: [] });
        const result = await deployAgainst(["deploy", "--name", "my-team"], answer, { [variable]: value });
        expect(result.code, [...result.err, ...result.said].join("\n")).toBe(0);
        expect(result.proxied).toEqual([]);
        // Wrangler would send the code to another Worker than the list and the secrets went to, which the server
        // does not answer; every path asked names my-team, the upload among them.
        expect(result.asked).toContain("PUT /workers/scripts/my-team");
        expect(result.asked.every((asked) => answer(...split(asked)))).toBe(true);
      },
      WRANGLER_TIMEOUT_MS,
    );
  }

  for (const [variable, value] of [
    ["CLOUDFLARE_ENV", "staging"],
    ["WRANGLER_CI_OVERRIDE_NAME", "other-team"],
  ] as const) {
    it(
      `deploys a new name whole with ${variable} in a .env beside the deployment, every step to the Worker it names`,
      async () => {
        const answer = platform({ worker: "none", secrets: [] });
        const result = await deployAgainst(
          ["deploy", "--name", "my-team"],
          answer,
          {},
          { ".env": `${variable}=${value}\n` },
        );
        expect(result.code, [...result.err, ...result.said].join("\n")).toBe(0);
        expect(result.proxied).toEqual([]);
        expect(result.asked).toContain("PUT /workers/scripts/my-team");
        expect(result.asked.every((asked) => answer(...split(asked)))).toBe(true);
      },
      WRANGLER_TIMEOUT_MS,
    );
  }

  it(
    "registers an account's first workers.dev subdomain under the Worker's name, in a coding agent's shell",
    async () => {
      // Wrangler in an agent's shell registers a subdomain without asking, named after the folder it runs in,
      // and the name is the whole account's.
      const asked: string[] = [];
      const base = platform({ worker: "none", secrets: [] });
      const answer = (method: string, path: string): Reply | undefined => {
        const at = `${method} ${path}`;
        if (at === "GET /workers/subdomain")
          return asked.length === 0 ? refused(404, 10007, "No subdomain.") : ok({ subdomain: asked[0] });
        if (method === "GET" && path.startsWith("/workers/subdomains/")) {
          asked.push(path.slice("/workers/subdomains/".length));
          return refused(404, 10032, "Subdomain is available.");
        }
        if (at === "PUT /workers/subdomain") return ok({ subdomain: asked[0] });
        return base(method, path);
      };
      const result = await deployAgainst(["deploy", "--name", "my-team"], answer, { CLAUDECODE: "1" });
      expect(result.code, [...result.err, ...result.said].join("\n")).toBe(0);
      expect(result.proxied).toEqual([]);
      expect(asked).toEqual(["my-team"]);
      expect(result.asked).toContain("PUT /workers/subdomain");
      expect(result.out.join("\n")).toContain("at https://my-team.my-team.workers.dev.");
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
    "reads a Worker's list of secrets from Wrangler's standard output, and sets only the one it does not list",
    async () => {
      const answer = platform({ worker: "exists", secrets: ["DEPLOYMENT_SECRET"] });
      const result = await deployAgainst(["deploy", "--name", "my-team", "--take-over"], answer);
      expect(result.code, [...result.err, ...result.said].join("\n")).toBe(0);
      expect(result.proxied).toEqual([]);
      expect(result.asked[0]).toBe("GET /workers/scripts/my-team/secrets");
      expect(result.asked.every((asked) => answer(...split(asked)))).toBe(true);
      // A list read as empty would put both; one not read at all would end the run.
      expect(result.put).toEqual(["OWNER_TOKEN"]);
      expect(result.out.join("\n")).toContain("Deployed @politburo/host-cloudflare 1.2.0 as my-team, at https://");
      // The token set now is kept in the deployment's folder, which the line names only once it is there.
      expect(result.out.join("\n")).toMatch(/, and the owner token in .*my-team[/\\]owner-token\./);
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

describe("docs/your-own.md's deploy, run with the pinned Wrangler", () => {
  const deploys = pageDeploys().filter(({ args }) => !args.includes("--dry-run"));

  it("shows a first deploy with a domain and one without, each with what it printed", () => {
    expect(deploys.map(({ args, shown }) => [args.includes("--domain"), shown !== undefined])).toEqual([
      [true, true],
      [false, true],
    ]);
  });

  for (const { args, shown } of deploys) {
    it(
      `prints what the page shows for \`deploy ${args.slice(1).join(" ")}\``,
      async () => {
        const answer = platform({ worker: "none", secrets: [] });
        const result = await deployAgainst(args, answer);
        expect(result.code, [...result.err, ...result.said].join("\n")).toBe(0);
        expect(result.proxied).toEqual([]);
        expect(result.asked.every((asked) => answer(...split(asked)))).toBe(true);
        // The page's reader keeps the deployment under ~/.config, and runs the version the page names.
        const printed = result.out.map((line) =>
          line
            .split(result.home)
            .join("/home/you/.config/politburo")
            .split("@politburo/host-cloudflare 1.2.0")
            .join(`@politburo/host-cloudflare ${pageVersion()}`),
        );
        expect(printed).toEqual(shown);
      },
      WRANGLER_TIMEOUT_MS,
    );
  }
});

function split(asked: string): [string, string] {
  const [method = "", path = ""] = asked.split(" ");
  return [method, path];
}
