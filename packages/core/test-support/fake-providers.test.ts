import { describe, expect, it } from "vitest";
import { providerCode, WAKE_ANSWER_WAIT, wakeMethod, wakeRequestId } from "../src/providers/providers.ts";
import { FakeProviders } from "./fake-providers.ts";
import { CONTRACT_TARGET, describeProvidersContract } from "./providers-contract.ts";

function parsed<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) throw new Error("test values did not parse");
  return result.value;
}

const METHOD = parsed(wakeMethod("routine-builders"));
const OTHER = parsed(wakeMethod("person-builders"));
const CALL = { ...CONTRACT_TARGET, request: parsed(wakeRequestId("request-1")), method: METHOD };

describeProvidersContract("fake providers offering none", () => new FakeProviders());
describeProvidersContract("fake providers that take every request", () => {
  const providers = new FakeProviders();
  providers.offer([METHOD, OTHER]);
  return providers;
});
describeProvidersContract("fake providers that refuse every request", () => {
  const providers = new FakeProviders();
  providers.offer([METHOD]);
  providers.answerWith(() => Promise.resolve({ kind: "rejected", code: parsed(providerCode("quota_reached")) }));
  return providers;
});
describeProvidersContract("fake providers whose method never applies", () => {
  const providers = new FakeProviders();
  providers.offer([METHOD]);
  providers.answerWith(() => Promise.resolve({ kind: "not_applicable", judgedBy: "adapter" }));
  return providers;
});

describe("fake providers", () => {
  it("offers the methods it was given, and records each target asked about", async () => {
    const providers = new FakeProviders();
    providers.offer([METHOD, OTHER]);

    expect(await providers.offers(CONTRACT_TARGET)).toEqual([METHOD, OTHER]);
    expect(providers.offered).toEqual([CONTRACT_TARGET]);
  });

  it("answers each request as the test said, recording it", async () => {
    const providers = new FakeProviders();
    providers.answerWith((call) => Promise.resolve({ kind: "rejected", code: parsed(providerCode(call.method)) }));

    expect(await providers.request(CALL)).toEqual({ kind: "rejected", code: "routine-builders" });
    expect(providers.requested).toEqual([CALL]);
  });

  it("aborts the signals it gave only once the test says their wait has passed", () => {
    const providers = new FakeProviders();
    const signal = providers.within(WAKE_ANSWER_WAIT);

    expect(signal.aborted).toBe(false);
    providers.waitPassed();
    expect(signal.aborted).toBe(true);
    expect(providers.waits).toEqual([WAKE_ANSWER_WAIT]);
  });
});
