import { describe, expect, it } from "vitest";
import type { BindOutcome } from "./kept-binding.ts";

describe("a bind's outcome", () => {
  it("carries an earlier binding's clean-up only when it bound", () => {
    const bound: BindOutcome = { kind: "bound", untidyClaim: "EISDIR", untidyBindings: "EISDIR" };
    const untidy: BindOutcome = { kind: "not_claimed", untidyClaim: "EISDIR" };
    const notClaimed: BindOutcome = {
      kind: "not_claimed",
      untidyClaim: "EISDIR",
      // @ts-expect-error only a bind takes earlier bindings away, so an outcome that did not bind has none to tell
      untidyBindings: "EISDIR",
    };
    expect([bound.kind, untidy.kind, notClaimed.kind]).toEqual(["bound", "not_claimed", "not_claimed"]);
  });
});
