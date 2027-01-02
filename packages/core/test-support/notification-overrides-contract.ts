import { describe, expect, it } from "vitest";
import type { NotificationOverrides } from "../src/notification-overrides/notification-overrides.ts";
import type { StorageTransaction } from "../src/storage/storage.ts";

export function describeUnavailableOverrides(name: string, open: () => NotificationOverrides): void {
  describe(name, () => {
    it("offers no settings, refuses either change or reset and never touches storage", async () => {
      const unused = () => {
        throw new Error("Unexpected storage access");
      };
      const tx: StorageTransaction = { exec: unused, query: unused };
      const settings = open();
      const scope = { kind: "workspace", id: "site" } as const;
      for (const field of ["notifications", "push"] as const) {
        for (const choice of ["off", null] as const) {
          expect(await settings.change(tx, "reader", scope, { field, choice })).toEqual({
            ok: false,
            error: { code: "notification_overrides_unavailable" },
          });
          expect(await settings.read(tx, "reader", scope)).toEqual({});
        }
      }
    });
  });
}
