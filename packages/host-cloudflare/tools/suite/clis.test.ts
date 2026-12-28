import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { npmClis, runProgram } from "./clis.ts";
import type { Clis } from "./suite-run.ts";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** A stand-in for npm that answers as the real one does on a machine where it has a notice to give. */
function npmThatPrints({
  stdout,
  stderr,
  exit = 0,
}: {
  readonly stdout: string;
  readonly stderr: string;
  readonly exit?: number;
}): string {
  const folder = mkdtempSync(path.join(tmpdir(), "politburo-suite-npm-"));
  folders.push(folder);
  const program = path.join(folder, "npm");
  writeFileSync(
    program,
    `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(stdout)});\nprocess.stderr.write(${JSON.stringify(stderr)});\nprocess.exitCode = ${exit};\n`,
  );
  chmodSync(program, 0o755);
  return program;
}

describe("npmClis", () => {
  it("names the newest CLI from npm's standard output alone, whatever npm prints to its standard error", async () => {
    const clis = npmClis(
      npmThatPrints({ stdout: "0.23.0\n", stderr: "npm notice New major version of npm available!\n" }),
    );
    try {
      expect(await clis.newest()).toBe("0.23.0");
    } finally {
      clis.dispose();
    }
  });

  // What npm 10 prints for a version that is not there, its log's path last.
  const E404 = [
    "npm error code E404",
    "npm error 404 Not Found - GET https://registry.npmjs.org/@politburo%2fcli - Not found",
    "npm error 404",
    "npm error 404  '@politburo/cli@0.0.999' is not in this registry.",
    "npm error A complete log of this run can be found in: /home/someone/.npm/_logs/2026-12-28T00_00_00_000Z-debug-0.log",
    "",
  ].join("\n");

  it("keeps npm's code and first word of a failed install, and never the line naming its log", async () => {
    const clis = npmClis(npmThatPrints({ stdout: "", stderr: E404, exit: 1 }));
    try {
      const failed = clis.install("0.0.999");
      await expect(failed).rejects.toThrow(
        "npm could not install CLI 0.0.999, exit 1: code E404; 404 Not Found - GET https://registry.npmjs.org/@politburo%2fcli - Not found",
      );
      await expect(failed).rejects.not.toThrow(/_logs|someone/);
    } finally {
      clis.dispose();
    }
  });

  it("keeps the cause when npm cannot name the newest CLI either", async () => {
    const clis = npmClis(npmThatPrints({ stdout: "", stderr: E404, exit: 1 }));
    try {
      await expect(clis.newest()).rejects.toThrow(
        "npm could not name the newest CLI, exit 1: code E404; 404 Not Found",
      );
    } finally {
      clis.dispose();
    }
  });

  it("keeps the line naming the address when npm cannot reach the registry", async () => {
    // What npm 10 prints when the registry refuses the connection.
    const refused = [
      "npm error code ECONNREFUSED",
      "npm error syscall connect",
      "npm error errno ECONNREFUSED",
      "npm error FetchError: request to https://registry.npmjs.org/@politburo%2fcli failed, reason: connect ECONNREFUSED 127.0.0.1:443",
      "npm error A complete log of this run can be found in: /home/someone/.npm/_logs/2026-12-28T00_00_00_000Z-debug-0.log",
      "",
    ].join("\n");
    const clis = npmClis(npmThatPrints({ stdout: "", stderr: refused, exit: 1 }));
    try {
      await expect(clis.newest()).rejects.toThrow(
        "npm could not name the newest CLI, exit 1: code ECONNREFUSED; FetchError: request to https://registry.npmjs.org/@politburo%2fcli failed",
      );
    } finally {
      clis.dispose();
    }
  });

  it("names no file of the operator's machine when npm fails on one", async () => {
    // What npm 11 prints when its cache folder is not a folder.
    const notFolder = [
      "npm error code ENOTDIR",
      "npm error syscall mkdir",
      "npm error path /home/someone/.npm/_cacache/tmp",
      "npm error errno -20",
      "npm error Invalid response body while trying to fetch https://registry.npmjs.org/@politburo%2fcli: ENOTDIR: not a directory, mkdir '/home/someone/.npm/_cacache/tmp'",
      "npm error A complete log of this run can be found in: /home/someone/.npm/_logs/2026-12-28T00_00_00_000Z-debug-0.log",
      "",
    ].join("\n");
    const clis = npmClis(npmThatPrints({ stdout: "", stderr: notFolder, exit: 1 }));
    try {
      const failed = await clis.newest().then(
        () => "",
        (error: unknown) => String(error),
      );
      expect(failed).toContain(
        "code ENOTDIR; Invalid response body while trying to fetch https://registry.npmjs.org/@politburo%2fcli: ENOTDIR: not a directory, mkdir '<path>'",
      );
      expect(failed).not.toContain("someone");
    } finally {
      clis.dispose();
    }
  });

  it("tells npm never to use the global prefix, whatever the environment says", async () => {
    const folder = mkdtempSync(path.join(tmpdir(), "politburo-suite-npm-"));
    folders.push(folder);
    const program = path.join(folder, "npm");
    writeFileSync(
      program,
      `#!${process.execPath}\nprocess.stdout.write(process.argv.includes("--global=false") ? "1.0.0\\n" : "0.0.0\\n");\n`,
    );
    chmodSync(program, 0o755);
    const clis = npmClis(program);
    try {
      expect(await clis.newest()).toBe("1.0.0");
    } finally {
      clis.dispose();
    }
  });

  it("runs npm on a configuration of its own, whatever the machine's environment and folder say (#514)", async () => {
    const saved = {
      registry: process.env.npm_config_registry,
      cache: process.env.NPM_CONFIG_CACHE,
      proxy: process.env.HTTP_PROXY,
    };
    const folder = mkdtempSync(path.join(tmpdir(), "politburo-suite-npm-"));
    folders.push(folder);
    const program = path.join(folder, "npm");
    let clis: (Clis & { readonly dispose: () => void }) | undefined;
    try {
      process.env.npm_config_registry = "https://registry.elsewhere.example/";
      process.env.NPM_CONFIG_CACHE = "/somewhere/else";
      process.env.HTTP_PROXY = "http://proxy.example:3128";
      // It answers with what it was given, as a JSON text on one line.
      writeFileSync(
        program,
        `#!${process.execPath}
const { existsSync, readFileSync } = require("node:fs");
const env = process.env;
process.stdout.write(JSON.stringify({
  settings: Object.keys(env).filter((name) => name.toLowerCase().startsWith("npm_config_")).sort(),
  user: readFileSync(env.npm_config_userconfig, "utf8"),
  global: readFileSync(env.npm_config_globalconfig, "utf8"),
  cache: env.npm_config_cache.startsWith(process.cwd()),
  project: existsSync("package.json") && !existsSync(".npmrc"),
  proxy: env.HTTP_PROXY,
  cwd: process.cwd(),
}) + "\\n");
`,
      );
      chmodSync(program, 0o755);
      clis = npmClis(program);
      const { cwd, ...given } = JSON.parse(await clis.newest());
      expect(given).toEqual({
        settings: [
          "npm_config_cache",
          "npm_config_globalconfig",
          "npm_config_update_notifier",
          "npm_config_userconfig",
        ],
        user: "",
        global: "",
        cache: true,
        project: true,
        // A machine whose only proxy is an HTTP one still reaches the registry through it.
        proxy: "http://proxy.example:3128",
      });
      expect(cwd).not.toBe(process.cwd());
    } finally {
      clis?.dispose();
      for (const [name, value] of [
        ["npm_config_registry", saved.registry],
        ["NPM_CONFIG_CACHE", saved.cache],
        ["HTTP_PROXY", saved.proxy],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("gives npm neither the owner token nor the deployment's address", async () => {
    const saved = { url: process.env.POLITBURO_BASE_URL, token: process.env.POLITBURO_OWNER_TOKEN };
    process.env.POLITBURO_BASE_URL = "https://deployment.example";
    process.env.POLITBURO_OWNER_TOKEN = "owner-token";
    const folder = mkdtempSync(path.join(tmpdir(), "politburo-suite-npm-"));
    folders.push(folder);
    const program = path.join(folder, "npm");
    writeFileSync(
      program,
      `#!${process.execPath}\nprocess.stdout.write(String(["POLITBURO_BASE_URL", "POLITBURO_OWNER_TOKEN"].filter((k) => k in process.env).length) + ".0.0\\n");\n`,
    );
    chmodSync(program, 0o755);
    const clis = npmClis(program);
    try {
      expect(await clis.newest()).toBe("0.0.0");
    } finally {
      clis.dispose();
      for (const [name, value] of [
        ["POLITBURO_BASE_URL", saved.url],
        ["POLITBURO_OWNER_TOKEN", saved.token],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

describe("runProgram", () => {
  it("answers with the exit of a program that ends before reading its input, and does not end the suite", async () => {
    // Node, not `/bin/true`, which macOS keeps at `/usr/bin/true`.
    const ran = await runProgram({
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
      env: {},
      input: "x".repeat(200_000),
    });

    expect(ran.code).toBe(0);
  });

  it("keeps what a program printed before an abort ended it", async () => {
    const controller = new AbortController();
    const running = runProgram({
      command: process.execPath,
      args: ["-e", 'process.stdout.write("refused: something useful\\n"); setInterval(() => {}, 1000);'],
      env: {},
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    controller.abort();

    const ran = await running;

    expect(ran.out).toContain("refused: something useful");
    expect(ran.code).not.toBe(0);
  });
});
