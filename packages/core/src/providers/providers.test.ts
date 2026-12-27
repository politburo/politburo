import { describe, expect, it } from "vitest";
import { CONTRACT_TARGET, describeProvidersContract } from "../../test-support/providers-contract.ts";
import { noProviders, WAKE_ANSWER_WAIT, wakeMethod, wakeRequestId } from "./providers.ts";

describeProvidersContract("the plain default, noProviders", () => noProviders);

describe("noProviders", () => {
  it("offers no method, so no wake is asked for", async () => {
    expect(await noProviders.offers(CONTRACT_TARGET)).toEqual([]);
  });

  it("throws where a request is made all the same, as a bug", async () => {
    const method = wakeMethod("routine-builders");
    const request = wakeRequestId("request-1");
    if (!method.ok || !request.ok) throw new Error("test values did not parse");

    await expect(
      noProviders.request({ ...CONTRACT_TARGET, request: request.value, method: method.value }),
    ).rejects.toThrow("No method is offered, and routine-builders was asked for");
  });

  it("gives a signal that never needs to abort, since its calls settle at once", () => {
    expect(noProviders.within(WAKE_ANSWER_WAIT).aborted).toBe(false);
  });
});
