import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness.ts";

describe("the harness", () => {
  let harness: Harness;
  afterEach(() => harness.dispose());

  it("gives every call a fresh core, so memory does not carry between calls", async () => {
    harness = createHarness();
    const load = () => import("./fixtures/counter.ts");

    const first = await harness.call(load, async (counter) => counter.countInMemory());
    const second = await harness.call(load, async (counter) => counter.countInMemory());

    expect([first, second]).toEqual([1, 1]);
  });

  it("carries only what was committed to storage from one call to the next", async () => {
    harness = createHarness();
    const load = () => import("./fixtures/counter.ts");

    const first = await harness.call(load, (counter, storage) => counter.countInStorage(storage));
    const second = await harness.call(load, (counter, storage) => counter.countInStorage(storage));

    expect([first, second]).toEqual([1, 2]);
  });
});
