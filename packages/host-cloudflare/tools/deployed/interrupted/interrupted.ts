// A separate Node process, so Vitest cannot keep a pending cleanup alive.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runChecks } from "../run.ts";

const signal = process.argv[2] === "SIGINT" ? "SIGINT" : "SIGTERM";
const interrupt = () => process.kill(process.pid, signal);
await runChecks({
  run: "1-1",
  root: import.meta.dirname,
  from: "fresh",
  print: () => {},
  platform: {
    workers: async () => [],
    accountName: async () => undefined,
    remove: async () => {
      // A second interrupt must not cut deletion short.
      interrupt();
      await new Promise((done) => setTimeout(done, 50));
      console.log("removed");
    },
  },
  pause: async () => {},
  deploy: async ({ name, config, signal }) => {
    console.log(dirname(config));
    if (process.argv[3] === "upload") {
      await new Promise<void>((done) => {
        signal.addEventListener("abort", () => setTimeout(done, 50));
        interrupt();
        setTimeout(done, 10000);
      });
      console.log("stopped");
      return { code: 1, out: "" };
    }
    const folder = join(config, "politburo", name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "deployment.json"), JSON.stringify({ address: "unused" }));
    writeFileSync(join(folder, "owner-token"), "unused");
    return { code: 0, out: "" };
  },
  told: async () => "0.0.2",
  acrossUpdate: async () => false,
  checks: async () => {
    interrupt();
    return new Promise<boolean>((done) => setTimeout(() => done(true), 10000));
  },
});
