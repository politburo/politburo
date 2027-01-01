import { expect, it } from "vitest";
import { fakeHostParts } from "./fake-host.ts";
import { describePageHintsContract } from "./page-hints-contract.ts";

describePageHintsContract("fake page hints", () => fakeHostParts().pageHints);
it("records only the intended reader and change, independently of position notices", async () => {
  const { notify, pageHints } = fakeHostParts();
  const input = { person: "one", kind: "mail" as const, body: "extra", delivery: "copy" };
  await pageHints.changed(input);
  input.person = "two";
  await notify.mailWaiting("position");
  await pageHints.changed({ person: "two", kind: "access" });
  await pageHints.changed({ person: "one", kind: "return" });
  await pageHints.changed({ person: "two", kind: "read" });
  await pageHints.changed(input);
  expect(pageHints.sent).toStrictEqual([
    { person: "one", kind: "mail" },
    { person: "two", kind: "access" },
    { person: "one", kind: "return" },
    { person: "two", kind: "read" },
    { person: "two", kind: "mail" },
  ]);
  expect(notify.sent).toEqual(["position"]);
});
