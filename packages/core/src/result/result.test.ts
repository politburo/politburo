import { describe, expect, expectTypeOf, it } from "vitest";
import { type Err, err, type Ok, ok, type Result } from "./result.ts";

type HalveError = { readonly code: "odd"; readonly remainder: number } | { readonly code: "zero" };

function halve(input: number): Result<number, HalveError> {
  if (input === 0) return err({ code: "zero" });
  if (input % 2 !== 0) return err({ code: "odd", remainder: input % 2 });
  return ok(input / 2);
}

describe("Result", () => {
  it("ok carries the value", () => {
    expect(ok(4)).toEqual({ ok: true, value: 4 });
  });

  it("err carries the error with its code", () => {
    expect(err({ code: "zero" })).toEqual({ ok: false, error: { code: "zero" } });
  });

  it("is told apart by ok at run time", () => {
    expect(halve(8)).toEqual({ ok: true, value: 4 });
    expect(halve(0)).toEqual({ ok: false, error: { code: "zero" } });
    expect(halve(3)).toEqual({ ok: false, error: { code: "odd", remainder: 1 } });
  });
});

describe("Result, to the compiler", () => {
  it("narrows to the value when ok is true", () => {
    const result = halve(8);
    if (result.ok) {
      expectTypeOf(result).toEqualTypeOf<Ok<number>>();
      expectTypeOf(result.value).toEqualTypeOf<number>();
      // @ts-expect-error a success has no error
      result.error;
    }
  });

  it("narrows to the error when ok is false", () => {
    const result = halve(3);
    if (!result.ok) {
      expectTypeOf(result).toEqualTypeOf<Err<HalveError>>();
      expectTypeOf(result.error.code).toEqualTypeOf<"odd" | "zero">();
      // @ts-expect-error a failure has no value
      result.value;
    }
  });

  it("does not give the value or the error before ok is checked", () => {
    const result = halve(8);
    // @ts-expect-error not narrowed yet
    result.value;
    // @ts-expect-error not narrowed yet
    result.error;
  });

  it("narrows an error by its code", () => {
    const result = halve(3);
    if (!result.ok && result.error.code === "odd") {
      expectTypeOf(result.error.remainder).toEqualTypeOf<number>();
    }
    if (!result.ok && result.error.code === "zero") {
      // @ts-expect-error only the "odd" error has a remainder
      result.error.remainder;
    }
  });

  it("keeps the code a literal through err", () => {
    expectTypeOf(err({ code: "zero" })).toEqualTypeOf<Err<{ readonly code: "zero" }>>();
  });

  it("refuses an error with no code", () => {
    // @ts-expect-error an error is data with a code
    err({ message: "no code" });
    // @ts-expect-error a bare string is not an error
    err("zero");
    // @ts-expect-error the error type must carry a code
    type WithoutCode = Result<number, { readonly message: string }>;
    expectTypeOf<WithoutCode>().not.toBeAny();
  });

  it("refuses a code outside the declared union", () => {
    // @ts-expect-error "negative" is not one of this function's codes
    const wrong: Result<number, HalveError> = err({ code: "negative" });
    expect(wrong.ok).toBe(false);
  });

  it("is readonly", () => {
    const result = halve(8);
    // @ts-expect-error a result is never changed
    result.ok = false;
    expect(result.ok).toBe(false);
  });
});
