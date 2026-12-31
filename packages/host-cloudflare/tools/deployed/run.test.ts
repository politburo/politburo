import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { CODE_UPDATE_WAIT_MS, SERVER_PREFIX } from "../platform/platform-run.ts";
import { REQUIRED, together } from "./checks.ts";
import { type Run, runChecks } from "./run.ts";

test("all ten checks start together, and any one missing, failed or throwing fails the run", async () => {
  const started: string[] = [];
  const tasks = Object.fromEntries(
    REQUIRED.map((name) => [
      name,
      async () => {
        started.push(name);
        await Promise.resolve();
        return started.length === 10;
      },
    ]),
  );
  const quiet = () => {};
  expect(await together(tasks, quiet)).toBe(true);
  expect(started).toEqual([
    "smoke",
    "drain-limit",
    "stuck",
    "override",
    "limit",
    "session",
    "remove",
    "drain-read",
    "sent",
    "key",
  ]);
  for (const name of REQUIRED) tasks[name] = async () => true;
  for (const missing of REQUIRED) {
    const copy = { ...tasks };
    delete copy[missing];
    expect(await together(copy, quiet)).toBe(false);
  }
  expect(await together({ ...tasks, stuck: async () => false }, quiet)).toBe(false);
  expect(
    await together(
      {
        ...tasks,
        limit: async () => {
          throw new Error("failed");
        },
      },
      quiet,
    ),
  ).toBe(false);
});

const stale = `${SERVER_PREFIX}old`;
const name = `${SERVER_PREFIX}123-1-check`;
function fixture() {
  const events: string[] = [];
  const record: string[] = [];
  const held = new Set([stale, "unrelated"]);
  let version = "";
  const settings: Run = {
    run: "123-1",
    root: import.meta.dirname,
    from: "fresh",
    print: (line) => record.push(line),
    platform: {
      accountName: async () => undefined,
      workers: async () => [...held],
      remove: async (worker) => {
        events.push(`remove ${worker}`);
        held.delete(worker);
      },
    },
    deploy: async ({ installed, config, name: worker }) => {
      held.add(worker);
      const earlier = installed.includes("/earlier/");
      version = earlier ? "0.0.1" : "0.0.2";
      events.push(`deploy ${version} ${worker}`);
      const folder = join(config, "politburo", worker);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "deployment.json"), JSON.stringify({ address: "private-address" }));
      writeFileSync(join(folder, "owner-token"), "private-token");
      // The runner must never read the deploy's words.
      return { code: 0, out: "private-output" };
    },
    told: async () => version,
    pause: async (ms) => {
      if (ms === CODE_UPDATE_WAIT_MS) events.push("wait");
    },
    acrossUpdate: async (_, update) => {
      events.push("write");
      await update();
      events.push("read");
      return true;
    },
    checks: async () => {
      events.push("checks");
      return true;
    },
  };
  return { events, held, settings, record };
}

test("deploys just the target and leaves other Workers alone", async () => {
  const { events, settings, held } = fixture();
  expect(await runChecks(settings)).toBe(true);
  expect(events).toEqual([`remove ${stale}`, `deploy 0.0.2 ${name}`, "checks", `remove ${name}`]);
  expect([...held]).toEqual(["unrelated"]);
});

test("updates the same server between writing and reading, past the deferral", async () => {
  const { events, settings, record } = fixture();
  expect(await runChecks({ ...settings, from: "earlier" })).toBe(true);
  expect(events).toEqual([
    `remove ${stale}`,
    `deploy 0.0.1 ${name}`,
    "write",
    `deploy 0.0.2 ${name}`,
    "wait",
    "read",
    "checks",
    `remove ${name}`,
  ]);
  expect(record.join(" ")).not.toContain("private");
});

test("cleans up on a partial deploy, failed settle, skipped update, lost mail or failed checks without printing exceptions", async () => {
  const failures: readonly Partial<Run>[] = [
    { deploy: async () => ({ code: 1, out: "private-output" }) },
    { told: async () => undefined },
    { from: "earlier", acrossUpdate: async () => true },
    {
      from: "earlier",
      acrossUpdate: async (_, update) => {
        await update();
        return false;
      },
    },
    { checks: async () => false },
    {
      checks: async () => {
        throw new Error("private-address");
      },
    },
  ];
  for (const failure of failures) {
    const { events, settings, record } = fixture();
    expect(await runChecks({ ...settings, ...failure })).toBe(false);
    expect(events.at(-1)).toBe(`remove ${name}`);
    expect(record.join(" ")).not.toContain("private");
  }
});

test("a server still listed after deletion fails the run", async () => {
  const { settings, held } = fixture();
  held.clear();
  expect(await runChecks({ ...settings, platform: { ...settings.platform, remove: async () => {} } })).toBe(false);
  expect(held.has(name)).toBe(true);
});
