import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { type FakeHost, type FakeHostParts, FakeHostStorage, fakeHost, fakeHostParts } from "./fake-host.ts";

/**
 * A fake host over one SQLite file that outlives every call. Each call gets
 * freshly loaded modules and a fresh connection to that file, so the only thing
 * of its own the core finds again in a later call is what it committed to
 * storage. Anything it keeps in memory between calls is lost, and a test that
 * relied on it fails.
 *
 * The host's other parts outlive the calls too, as a real host's do, and are
 * given to every call: the time wake is waiting for (a Durable Object's alarm
 * survives hibernation), the secrets and who is signed in (the deployment's
 * set-up, which the test makes), and the notices sent and processes asked
 * for (a record for the test). None of them carries the core's own state
 * between calls: wake and notify return nothing to the core, and identity,
 * secrets and the runner return only what the test gave them.
 */
export interface Harness {
  /** The host's parts other than storage, the same in every call, for the test to set up and read. */
  readonly host: FakeHostParts;
  call<M, T>(load: () => Promise<M>, run: (module: M, host: FakeHost) => Promise<T>): Promise<T>;
  dispose(): void;
}

/** A harness over a new SQLite file. Parts not given are fresh fakes, as {@link fakeHost} makes them. */
export function createHarness(parts: Partial<FakeHostParts> = {}): Harness {
  const directory = mkdtempSync(join(tmpdir(), "politburo-core-"));
  const file = join(directory, "workspace.sqlite");
  const host: FakeHostParts = { ...fakeHostParts(), ...parts };
  return {
    host,
    async call(load, run) {
      vi.resetModules();
      const module = await load();
      const storage = new FakeHostStorage(file);
      try {
        return await run(module, fakeHost(storage, host));
      } finally {
        storage.close();
      }
    },
    dispose() {
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
