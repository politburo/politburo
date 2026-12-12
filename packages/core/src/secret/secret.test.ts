import { describe, expect, expectTypeOf, it } from "vitest";
import { Secret } from "./secret.ts";

// Printing through Node's util.inspect is tested in
// test-support/secret-inspect.test.ts, because lint bans node: imports in src.

const TOKEN = "tok-4f9a";

describe("Secret", () => {
  it("gives the value through reveal", () => {
    expect(new Secret(TOKEN).reveal()).toBe(TOKEN);
  });

  it("gives back the same object it wrapped", () => {
    const credential = { user: "u", password: "p" };
    expect(new Secret(credential).reveal()).toBe(credential);
  });

  it("prints as redacted through String()", () => {
    expect(String(new Secret(TOKEN))).toBe("redacted");
  });

  it("prints as redacted in a template literal", () => {
    expect(`${new Secret(TOKEN)}`).toBe("redacted");
  });

  it("prints as redacted when joined to a string", () => {
    expect(`token=${[new Secret(TOKEN)].join(",")}`).toBe("token=redacted");
  });

  it("prints as redacted through JSON.stringify", () => {
    expect(JSON.stringify(new Secret(TOKEN))).toBe('"redacted"');
  });

  it("prints as redacted inside a serialised object", () => {
    expect(JSON.stringify({ token: new Secret(TOKEN), list: [new Secret(TOKEN)] })).toBe(
      '{"token":"redacted","list":["redacted"]}',
    );
  });

  it("redacts a wrapped object as well as a wrapped string", () => {
    const secret = new Secret({ password: TOKEN });
    expect([String(secret), JSON.stringify(secret)]).toEqual(["redacted", '"redacted"']);
  });

  it("has no property that holds the value", () => {
    const secret = new Secret(TOKEN);
    expect(Reflect.ownKeys(secret)).toEqual([]);
    expect({ ...secret }).toEqual({});
    expect(Object.values(secret)).toEqual([]);
  });
});

describe("Secret, to the compiler", () => {
  it("reveals the type it wrapped", () => {
    expectTypeOf(new Secret(TOKEN).reveal()).toEqualTypeOf<string>();
    expectTypeOf(new Secret({ password: TOKEN }).reveal()).toEqualTypeOf<{ password: string }>();
  });

  it("has no readable value field", () => {
    const secret = new Secret(TOKEN);
    // @ts-expect-error the value comes out only through reveal
    expect(secret.value).toBeUndefined();
  });

  it("is not the value it wraps", () => {
    // @ts-expect-error a secret is not a string
    const leaked: string = new Secret(TOKEN);
    expect(typeof leaked).toBe("object");
  });

  it("cannot be made without its constructor", () => {
    // @ts-expect-error an object with the same methods is not a Secret
    const forged: Secret<string> = { reveal: () => TOKEN, toString: () => TOKEN, toJSON: () => TOKEN };
    expect(forged).not.toBeInstanceOf(Secret);
  });
});
