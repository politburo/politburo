import { describe, expect, it } from "vitest";
import { HOLD_LIMIT_DEFAULT, HOLD_LIMIT_MAX, HOLD_LIMIT_MIN, holdLimit } from "./hold-limit.ts";

describe("the host's limit on a hold", () => {
  it("is 50 seconds when the setting is absent", () => {
    expect(holdLimit(undefined)).toBe(HOLD_LIMIT_DEFAULT);
    expect(HOLD_LIMIT_DEFAULT).toBe(50_000);
  });

  it("takes a whole number of milliseconds from 1000 to 300000", () => {
    expect([HOLD_LIMIT_MIN, HOLD_LIMIT_MAX]).toEqual([1_000, 300_000]);
    expect(["1000", "1001", "50000", "299999", "300000", "0001000"].map(holdLimit)).toEqual([
      1_000, 1_001, 50_000, 299_999, 300_000, 1_000,
    ]);
  });

  it("is a fault one past either bound, or written as anything but digits", () => {
    for (const setting of ["999", "300001", "0", "", "abc", "1e4", " 5000", "5000 ", "5000.0", "-5000", "+5000"]) {
      expect(() => holdLimit(setting), setting).toThrow("RECEIVE_HOLD_LIMIT_MS");
    }
  });
});
