import { describe, expect, expectTypeOf, it } from "vitest";
import type { DomainError, Result } from "../result/result.ts";
import { addDuration, type Duration, duration, type Instant, instant, storedDuration, storedInstant } from "./time.ts";

const MAX = Number.MAX_SAFE_INTEGER;
const MIN = Number.MIN_SAFE_INTEGER;

// Throwing here is a test's shortcut to a valid time; domain code checks `ok`.
function made<T>(result: Result<T, DomainError>): T {
  if (!result.ok) throw new Error(`Expected a time, got ${result.error.code}`);
  return result.value;
}

describe("instant", () => {
  it.each([
    ["zero, the epoch", 0],
    ["a time in 2026", 1_797_033_600_000],
    ["a time before 1970", -1],
    ["the largest safe integer", MAX],
    ["the smallest safe integer", MIN],
  ])("accepts %s", (_name, milliseconds) => {
    expect(instant(milliseconds)).toEqual({ ok: true, value: milliseconds });
  });

  it.each([
    ["a fraction", 0.5],
    ["one past the largest safe integer", MAX + 1],
    ["one before the smallest safe integer", MIN - 1],
    ["NaN", Number.NaN],
    ["infinity", Number.POSITIVE_INFINITY],
    ["negative infinity", Number.NEGATIVE_INFINITY],
  ])("refuses %s", (_name, milliseconds) => {
    expect(instant(milliseconds)).toEqual({ ok: false, error: { code: "instant_not_integer" } });
  });

  it("stores negative zero as zero", () => {
    expect(Object.is(made(instant(-0)), 0)).toBe(true);
  });
});

describe("storedInstant", () => {
  it.each([
    ["zero, the epoch", 0],
    ["a time in 2026", 1_797_033_600_000],
    ["a time before 1970", -1],
    ["the largest safe integer", MAX],
    ["the smallest safe integer", MIN],
  ])("reads %s", (_name, milliseconds) => {
    expect(storedInstant.safeParse(milliseconds)).toEqual({ success: true, data: milliseconds });
  });

  it.each([
    ["a fraction", 0.5],
    ["one past the largest safe integer", MAX + 1],
    ["one before the smallest safe integer", MIN - 1],
    ["NaN", Number.NaN],
    ["infinity", Number.POSITIVE_INFINITY],
    ["a number as text", "1"],
    ["nothing", null],
  ])("refuses %s", (_name, stored) => {
    expect(storedInstant.safeParse(stored).success).toBe(false);
  });

  // `instant` is the reader's one check of a finite number (Zod's `z.number()` refuses NaN and an infinity), so a
  // number it refuses is refused with its code.
  it.each([
    ["a fraction", 0.5],
    ["one past the largest safe integer", MAX + 1],
    ["one before the smallest safe integer", MIN - 1],
  ])("refuses %s as instant_not_integer", (_name, stored) => {
    const read = storedInstant.safeParse(stored);
    expect(read.success).toBe(false);
    expect(read.error?.issues.map((issue) => issue.message)).toEqual(["instant_not_integer"]);
  });

  it("reads negative zero as zero", () => {
    expect(Object.is(storedInstant.parse(-0), 0)).toBe(true);
  });
});

describe("storedDuration", () => {
  it.each([
    ["zero", 0],
    ["fifteen minutes", 900_000],
    ["the largest safe integer", MAX],
  ])("reads %s", (_name, milliseconds) => {
    expect(storedDuration.safeParse(milliseconds)).toEqual({ success: true, data: milliseconds });
  });

  it.each([
    ["NaN", Number.NaN],
    ["infinity", Number.POSITIVE_INFINITY],
    ["a number as text", "1"],
    ["nothing", null],
  ])("refuses %s", (_name, stored) => {
    expect(storedDuration.safeParse(stored).success).toBe(false);
  });

  // `duration` is the reader's one check, so a number it refuses is refused with its code.
  it.each([
    ["a fraction", 0.5, "duration_not_integer"],
    ["one past the largest safe integer", MAX + 1, "duration_not_integer"],
    ["minus one", -1, "duration_negative"],
  ])("refuses %s as %s", (_name, stored, code) => {
    const read = storedDuration.safeParse(stored);
    expect(read.success).toBe(false);
    expect(read.error?.issues.map((issue) => issue.message)).toEqual([code]);
  });

  it("reads negative zero as zero", () => {
    expect(Object.is(storedDuration.parse(-0), 0)).toBe(true);
  });
});

describe("duration", () => {
  it.each([
    ["zero", 0],
    ["one millisecond", 1],
    ["the largest safe integer", MAX],
  ])("accepts %s", (_name, milliseconds) => {
    expect(duration(milliseconds)).toEqual({ ok: true, value: milliseconds });
  });

  it.each([
    ["a fraction", 0.5],
    ["a negative fraction", -0.5],
    ["one past the largest safe integer", MAX + 1],
    ["NaN", Number.NaN],
    ["infinity", Number.POSITIVE_INFINITY],
    ["negative infinity", Number.NEGATIVE_INFINITY],
  ])("refuses %s as not an integer", (_name, milliseconds) => {
    expect(duration(milliseconds)).toEqual({ ok: false, error: { code: "duration_not_integer" } });
  });

  it.each([
    ["one millisecond below zero", -1],
    ["the smallest safe integer", MIN],
  ])("refuses %s as negative", (_name, milliseconds) => {
    expect(duration(milliseconds)).toEqual({ ok: false, error: { code: "duration_negative" } });
  });

  it("stores negative zero as zero", () => {
    expect(Object.is(made(duration(-0)), 0)).toBe(true);
  });
});

describe("addDuration", () => {
  it("gives the instant that much later", () => {
    expect(addDuration(made(instant(1000)), made(duration(250)))).toBe(1250);
  });

  it("gives the same instant for a zero duration", () => {
    expect(addDuration(made(instant(1000)), made(duration(0)))).toBe(1000);
  });

  it("crosses the epoch", () => {
    expect(addDuration(made(instant(-5)), made(duration(7)))).toBe(2);
  });

  it("reaches the largest safe integer", () => {
    expect(addDuration(made(instant(MAX - 1)), made(duration(1)))).toBe(MAX);
  });

  it("throws one past the largest safe integer", () => {
    expect(() => addDuration(made(instant(MAX)), made(duration(1)))).toThrow(RangeError);
  });
});

describe("Instant and Duration, to the compiler", () => {
  const at = made(instant(1000));
  const by = made(duration(250));

  it("come out of their constructors as Results", () => {
    expectTypeOf(at).toEqualTypeOf<Instant>();
    expectTypeOf(by).toEqualTypeOf<Duration>();
    expectTypeOf(addDuration(at, by)).toEqualTypeOf<Instant>();
  });

  it("refuse each other", () => {
    // @ts-expect-error a duration is not an instant
    const wrongInstant: Instant = by;
    // @ts-expect-error an instant is not a duration
    const wrongDuration: Duration = at;
    expect([wrongInstant, wrongDuration]).toEqual([250, 1000]);
    expectTypeOf<Instant>().not.toEqualTypeOf<Duration>();
  });

  it("refuse swapped arguments to addDuration", () => {
    // @ts-expect-error the instant comes first, the duration second
    expect(addDuration(by, at)).toBe(1250);
    // @ts-expect-error two instants cannot be added
    expect(addDuration(at, at)).toBe(2000);
  });

  it("refuse a plain number", () => {
    // @ts-expect-error only the constructor makes an instant
    const plainInstant: Instant = 1000;
    // @ts-expect-error only the constructor makes a duration
    const plainDuration: Duration = 250;
    // @ts-expect-error a plain number is not a duration
    expect(addDuration(at, 250)).toBe(1250);
    expect([plainInstant, plainDuration]).toEqual([1000, 250]);
  });

  it("are still numbers, so they compare without parsing", () => {
    expectTypeOf<Instant>().toExtend<number>();
    expectTypeOf<Duration>().toExtend<number>();
    expect(at < addDuration(at, by)).toBe(true);
  });

  it("are not a Date", () => {
    expectTypeOf<Instant>().not.toExtend<Date>();
    // @ts-expect-error a Date is not an instant
    const fromDate: Instant = new Date(1000);
    expect(fromDate).toBeInstanceOf(Date);
  });
});
