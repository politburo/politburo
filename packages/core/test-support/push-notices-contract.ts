import { describe, expect, it } from "vitest";
import type { PushNotices } from "../src/push-notices/push-notices.ts";

export function describePushNoticesContract(name: string, open: () => PushNotices): void {
  describe(name, () => {
    it("accepts repeated requests for a reader without a device", async () => {
      const notices = open();
      const notice = { person: "reader", workspace: "shop" };
      expect(await notices.send(notice)).toBeUndefined();
      expect(await notices.send(notice)).toBeUndefined();
    });
  });
}
