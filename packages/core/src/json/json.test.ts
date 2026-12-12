import { describe, expect, expectTypeOf, it } from "vitest";
import type { JsonArray, JsonObject, JsonValue } from "./json.ts";

// JsonValue is a type with no run-time part, so the compiler does the testing
// here: each `@ts-expect-error` fails `pnpm typecheck` if the line it covers
// starts to compile. The `expect` calls only keep the values in use.

class Money {
  readonly cents: number;
  constructor(cents: number) {
    this.cents = cents;
  }
}

describe("JsonValue, to the compiler", () => {
  it("accepts plain JSON", () => {
    const value: JsonValue = { name: "a", tags: ["x"], nested: { count: 2, none: null, flag: true, list: [[1], {}] } };
    expect(value).toBeDefined();
    expectTypeOf<string>().toExtend<JsonValue>();
    expectTypeOf<number>().toExtend<JsonValue>();
    expectTypeOf<boolean>().toExtend<JsonValue>();
    expectTypeOf<null>().toExtend<JsonValue>();
  });

  it("accepts data declared with type, readonly and with an optional key", () => {
    type Payload = { readonly name: string; readonly tags: readonly string[]; readonly note?: string };
    const payload: Payload = { name: "a", tags: ["x"] };
    const value: JsonValue = payload;
    expect(value).toEqual({ name: "a", tags: ["x"] });
  });

  it("refuses a Date", () => {
    // @ts-expect-error a Date is not plain JSON
    const value: JsonValue = new Date(0);
    // @ts-expect-error nor inside an object
    const nested: JsonValue = { at: new Date(0) };
    expect([value, nested]).toHaveLength(2);
  });

  it("refuses a Map", () => {
    // @ts-expect-error a Map is not plain JSON
    const value: JsonValue = new Map<string, number>();
    // @ts-expect-error nor inside an array
    const nested: JsonValue = [new Map<string, number>()];
    expect([value, nested]).toHaveLength(2);
  });

  it("refuses a Set", () => {
    // @ts-expect-error a Set is not plain JSON
    const value: JsonValue = new Set<number>();
    // @ts-expect-error nor inside an object
    const nested: JsonValue = { members: new Set<number>() };
    expect([value, nested]).toHaveLength(2);
  });

  it("refuses a bigint", () => {
    // @ts-expect-error a bigint is not plain JSON
    const value: JsonValue = 1n;
    // @ts-expect-error nor inside an object
    const nested: JsonValue = { count: 1n };
    expect([value, nested]).toHaveLength(2);
  });

  it("refuses undefined", () => {
    // @ts-expect-error undefined is not plain JSON
    const value: JsonValue = undefined;
    // @ts-expect-error nor as the value of a key: absent means a missing key
    const nested: JsonValue = { note: undefined };
    // @ts-expect-error nor inside an array
    const listed: JsonValue = [undefined];
    expect([value, nested, listed]).toHaveLength(3);
  });

  it("refuses a function", () => {
    // @ts-expect-error a function is not plain JSON
    const value: JsonValue = () => 1;
    // @ts-expect-error nor inside an object
    const nested: JsonValue = { run: () => 1 };
    expect([value, nested]).toHaveLength(2);
  });

  it("refuses a class instance", () => {
    // @ts-expect-error a class instance is not plain JSON
    const value: JsonValue = new Money(100);
    // @ts-expect-error nor inside an object
    const nested: JsonValue = { price: new Money(100) };
    expect([value, nested]).toHaveLength(2);
  });

  it("refuses a symbol", () => {
    // @ts-expect-error a symbol is not plain JSON
    const value: JsonValue = Symbol("s");
    expect(typeof value).toBe("symbol");
  });

  it("is readonly at every level", () => {
    const list: JsonArray = [1];
    const object: JsonObject = { a: 1 };
    // @ts-expect-error an array of JSON is never changed
    expect(() => list.push(2)).not.toThrow();
    // @ts-expect-error an object of JSON is never changed
    object.a = 2;
    expect([list, object]).toEqual([[1, 2], { a: 2 }]);
  });
});
