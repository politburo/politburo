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

describe("the fake notify's waiting", () => {
  it("settles at the next notice for the position, and not for another's", async () => {
    const notify = new FakeNotify();
    const settled: string[] = [];
    const lead = notify.nextNotice("alpha").then(() => settled.push("alpha"));
    const worker = notify.nextNotice("beta").then(() => settled.push("beta"));

    await notify.mailWaiting("beta");
    await worker;
    expect(settled).toEqual(["beta"]);

    await notify.mailWaiting("alpha");
    await lead;
    expect(settled).toEqual(["beta", "alpha"]);
  });

  it("does not settle on a notice sent before it was asked for", async () => {
    const notify = new FakeNotify();
    await notify.mailWaiting("alpha");
    let settled = false;
    const waiting = notify.nextNotice("alpha").then(() => {
      settled = true;
    });

    await Promise.resolve();
    expect(settled).toBe(false);

    await notify.mailWaiting("alpha");
    await waiting;
    expect(settled).toBe(true);
  });
});
