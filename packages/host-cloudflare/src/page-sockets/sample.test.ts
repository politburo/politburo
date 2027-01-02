import { expect, it } from "vitest";
import { instrument } from "./sample.test-support.ts";

it("counts storage operations on each transaction attempt across sample boundaries", async () => {
  const handle = {
    get: async () => undefined,
    put: async () => undefined,
    setAlarm: async () => undefined,
  };
  const storage = {
    sql: { exec: () => undefined },
    ...handle,
    async transaction(work: (tx: typeof handle) => Promise<void>) {
      await work(handle);
      await work(handle);
    },
  };
  class Probe {
    readonly ctx = { storage, id: { name: "sample-1-0" } };
    async fetch() {
      await storage.get();
      await storage.transaction(async (tx) => {
        await tx.get();
        await tx.get();
        await tx.put();
        await tx.setAlarm();
      });
    }
  }
  const metrics = instrument(Probe.prototype, {});
  try {
    const probe = new Probe();
    for (const instances of [1, 0]) {
      await probe.fetch();
      expect(metrics.take()["sample-1-0"]).toMatchObject({ instances, requests: 1, storage: 10, nested: 8 });
    }
  } finally {
    metrics.finish();
  }
});
