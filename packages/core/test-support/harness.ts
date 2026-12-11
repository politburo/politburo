import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { FakeHostStorage } from "./fake-host.ts";

/**
 * A fake host over one SQLite file that outlives every call. Each call gets
 * freshly loaded modules and a fresh connection to that file, so the only thing
 * that carries from one call to the next is what was committed to storage.
 * Anything the core keeps in memory between calls is lost, and a test that
 * relied on it fails.
 */
export interface Harness {
  call<M, T>(load: () => Promise<M>, run: (module: M, storage: FakeHostStorage) => Promise<T>): Promise<T>;
  dispose(): void;
}

export function createHarness(): Harness {
  const directory = mkdtempSync(join(tmpdir(), "politburo-core-"));
  const file = join(directory, "workspace.sqlite");
  return {
    async call(load, run) {
      vi.resetModules();
      const module = await load();
      const storage = new FakeHostStorage(file);
      try {
        return await run(module, storage);
      } finally {
        storage.close();
      }
    },
    dispose() {
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
