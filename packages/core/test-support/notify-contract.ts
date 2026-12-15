import { describe, expect, it } from "vitest";
import type { Notify } from "../src/notify/notify.ts";

/**
 * Tests any implementation of `Notify`, the plain default included. A notice
 * is a hint, so all every implementation must do is take one, for any
 * position, as often as it is sent, without failing and without answering.
 */
export function describeNotifyContract(name: string, open: () => Notify): void {
  describe(`${name}: notify contract`, () => {
    it("takes a notice for a position nobody is listening for, and returns nothing", async () => {
      const notify = open();

      expect(await notify.mailWaiting("nobody-listens")).toBeUndefined();
    });

    it("takes the same notice twice", async () => {
      const notify = open();
      await notify.mailWaiting("alpha");

      expect(await notify.mailWaiting("alpha")).toBeUndefined();
    });

    it("takes notices for several positions sent together", async () => {
      const notify = open();

      const sent = await Promise.all(["alpha", "beta", "gamma"].map((position) => notify.mailWaiting(position)));

      expect(sent).toEqual([undefined, undefined, undefined]);
    });
  });
}
