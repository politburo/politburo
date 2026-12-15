import { afterEach, describe, expect, it } from "vitest";
import { instant } from "../src/time/time.ts";
import { requestWith } from "./fake-identity.ts";
import { FakeSecrets } from "./fake-secrets.ts";
import { createHarness, type Harness } from "./harness.ts";

const ASKED = instant(5_000);
const LATE = instant(65_000);
const LATER = instant(66_000);
if (!ASKED.ok || !LATE.ok || !LATER.ok) throw new Error("test values did not parse");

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

    const first = await harness.call(load, (counter, host) => counter.countInStorage(host.storage));
    const second = await harness.call(load, (counter, host) => counter.countInStorage(host.storage));

    expect([first, second]).toEqual([1, 2]);
  });

  it("gives every call a fresh storage connection and the same other host parts", async () => {
    harness = createHarness();
    const load = () => import("./fixtures/counter.ts");

    const first = await harness.call(load, async (_, host) => host);
    const second = await harness.call(load, async (_, host) => host);

    expect(second.storage).not.toBe(first.storage);
    expect([second.wake, second.notify, second.identity, second.secrets, second.runner]).toEqual([
      first.wake,
      first.notify,
      first.identity,
      first.secrets,
      first.runner,
    ]);
    expect(second.wake).toBe(harness.host.wake);
  });

  it("keeps the time a call asked to be called at, and lets the test fire it late and twice", async () => {
    harness = createHarness();
    const load = () => import("../src/index.ts");

    await harness.call(load, (_, host) => host.wake.callAt(ASKED.value));
    const waiting = harness.host.wake.waiting;
    harness.host.wake.fire(LATE.value);
    harness.host.wake.fireAgain(LATER.value);
    const calledAt = await harness.call(load, async (_, host) => host.wake.fired);

    expect([waiting, calledAt, harness.host.wake.waiting]).toEqual([ASKED.value, [LATE.value, LATER.value], undefined]);
  });

  it("gives every call the secrets and sign-ins the test set up", async () => {
    harness = createHarness({ secrets: new FakeSecrets(new Map([["credential_key", "k-91b2"]])) });
    harness.host.identity.signIn("owner-token", "owner");
    const load = () => import("../src/index.ts");

    const [key, caller] = await harness.call(load, async (_, host) =>
      Promise.all([host.secrets.get("credential_key"), host.identity.identify(requestWith("owner-token"))]),
    );

    expect([key.ok && key.value.reveal(), caller]).toEqual(["k-91b2", { kind: "person", id: "owner" }]);
  });

  it("refuses every run by default, as a host with no runner does", async () => {
    harness = createHarness();
    const load = () => import("../src/index.ts");

    const result = await harness.call(load, async (core, host) => {
      const limit = core.duration(1_000);
      if (!limit.ok) throw new Error("test values did not parse");
      return host.runner.run({ argv: ["true"], env: { TOKEN: new core.Secret("t") }, timeout: limit.value });
    });

    expect(result).toEqual({ ok: false, error: { code: "runner_not_available" } });
  });
});
