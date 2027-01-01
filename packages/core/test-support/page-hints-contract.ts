import { describe, expect, it } from "vitest";
import type { PageHints } from "../src/page-hints/page-hints.ts";

export function describePageHintsContract(name: string, open: () => PageHints): void {
  describe(name, () => {
    it("accepts repeated changes without a connected page or an answer", async () => {
      const hints = open();
      const change = { person: "reader", kind: "mail" } as const;
      expect(await hints.changed(change)).toBeUndefined();
      expect(await hints.changed(change)).toBeUndefined();
    });
    it("accepts concurrent changes for different readers", async () => {
      const hints = open();
      expect(
        await Promise.all([
          hints.changed({ person: "a", kind: "return" }),
          hints.changed({ person: "b", kind: "read" }),
          hints.changed({ person: "a", kind: "access" }),
        ]),
      ).toEqual([undefined, undefined, undefined]);
    });
  });
}
