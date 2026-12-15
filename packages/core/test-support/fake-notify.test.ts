import { describe, expect, it } from "vitest";
import { FakeNotify } from "./fake-notify.ts";
import { describeNotifyContract } from "./notify-contract.ts";

describeNotifyContract("fake notify", () => new FakeNotify());

describe("fake notify", () => {
  it("records each notice, repeats included, in the order sent", async () => {
    const notify = new FakeNotify();

    await notify.mailWaiting("alpha");
    await notify.mailWaiting("beta");
    await notify.mailWaiting("alpha");

    expect(notify.sent).toEqual(["alpha", "beta", "alpha"]);
  });
});
