import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { experimental_readRawConfig } from "wrangler";

// A deployment's Wrangler configuration lives outside the repository, and the
// example beside wrangler.jsonc shows its shape. The checked-in wrangler.jsonc
// is what the tests run, so the parts of the Worker itself must be the same
// in both: every key but the name and the entry point, now the compatibility
// date, the Durable Object's binding and the migrations. The deploy script is run here in a dry run, which builds the
// Worker and stops before anything needs an account: no credential is given,
// and the home folder is an empty one of the test's own, so no login a
// developer keeps is read.

const PACKAGE = join(import.meta.dirname, "..", "..");
const scratch = mkdtempSync(join(tmpdir(), "politburo-deploy-"));

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type RawConfig = ReturnType<typeof experimental_readRawConfig>["rawConfig"];

function raw(file: string): RawConfig {
  return experimental_readRawConfig({ config: join(PACKAGE, file) }).rawConfig;
}

describe("the deployment's configuration", () => {
  it("keeps the Worker's own parts equal to wrangler.jsonc in the example", () => {
    const tested = raw("wrangler.jsonc");
    const example = raw("wrangler.deploy.example.jsonc");

    // Every key of the tested file but the Worker's name and entry point, so a
    // key added there, such as a compatibility flag, fails here until the
    // example has it too.
    const worker = Object.entries(tested).filter(([key]) => key !== "name" && key !== "main");
    expect(worker.map(([key]) => key).sort()).toEqual(["compatibility_date", "durable_objects", "migrations"]);
    for (const [key, value] of worker) expect([key, Reflect.get(example, key)]).toEqual([key, value]);
    // The deploy script names the entry point, so the file may sit anywhere.
    expect(Object.hasOwn(example, "main")).toBe(false);
  });

  it("keeps each released migration as it was, and the directory's as the next tag (#420)", () => {
    // Wrangler sends only the migrations after the tag a Worker already has and never compares those before it,
    // so an edit to a released tag is passed over without a word: a new class is a new tag after the last.
    expect(raw("wrangler.jsonc").migrations).toEqual([
      { tag: "v1", new_sqlite_classes: ["WorkspaceObject"] },
      { tag: "v2", new_sqlite_classes: ["DirectoryObject"] },
    ]);
  });

  it("names only example.org, and holds no account and no secret", () => {
    const example = raw("wrangler.deploy.example.jsonc");

    expect(example.routes).toEqual([{ pattern: "politburo.example.org", custom_domain: true }]);
    expect(Object.hasOwn(example, "account_id")).toBe(false);
    expect(Object.keys(example.vars ?? {}).sort()).toEqual(["OWNER_PERSON_ID", "RECEIVE_HOLD_LIMIT_MS"]);
  });

  it("turns Workers Logs on and invocation logs off", () => {
    const example = raw("wrangler.deploy.example.jsonc");

    // Invocation logs would keep each call's URL and headers, which the host's
    // own lines leave out on purpose.
    expect(example.observability).toEqual({
      enabled: true,
      redact_query_string: true,
      logs: { enabled: true, invocation_logs: false },
    });
  });

  it("deploys from a file outside the checkout, in a dry run that needs no account", async () => {
    const config = join(scratch, "politburo.jsonc");
    copyFileSync(join(PACKAGE, "wrangler.deploy.example.jsonc"), config);
    const home = join(scratch, "home");
    const out = join(scratch, "out");

    const child = spawn("pnpm", ["run", "deploy-worker", config, "--dry-run", "--outdir", out], {
      cwd: PACKAGE,
      env: { PATH: process.env.PATH ?? "", HOME: home, WRANGLER_SEND_METRICS: "false", CI: "true" },
    });
    let printed = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      printed += text;
    });
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      printed += text;
    });
    const [code] = await once(child, "close");

    expect(printed).toContain("--dry-run: exiting now.");
    expect(code).toBe(0);
    expect(printed).toMatch(/env\.WORKSPACE \(WorkspaceObject\)\s+Durable Object/);
    expect(printed).toMatch(/env\.DIRECTORY \(DirectoryObject\)\s+Durable Object/);
    expect(printed).toMatch(/env\.OWNER_PERSON_ID \("owner"\)\s+Environment Variable/);
    expect(existsSync(join(out, "index.js"))).toBe(true);
  }, 60_000);
});
