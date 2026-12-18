import { describe, expect, it } from "vitest";
import { WAIT_SPENT_HEADER, waitSpent } from "./wait-spent.ts";

function headers(value?: string): Headers {
  return new Headers(value === undefined ? {} : { [WAIT_SPENT_HEADER]: value });
}

describe("the time spent, as the object reads it", () => {
  it("is nothing when the Worker did not say, as on a first try", () => {
    expect(waitSpent(headers())).toBe(0);
  });

  it("is the whole milliseconds the Worker wrote", () => {
    expect(waitSpent(headers("0"))).toBe(0);
    expect(waitSpent(headers("41000"))).toBe(41_000);
    expect(waitSpent(headers("999999999999999"))).toBe(999_999_999_999_999);
  });

  it("is a fault for anything else, since only the Worker sets it", () => {
    for (const value of ["", "-1", "1.5", "1e3", "0x10", "abc", "1000000000000000"]) {
      expect(() => waitSpent(headers(value)), JSON.stringify(value)).toThrow(WAIT_SPENT_HEADER);
    }
  });
});
