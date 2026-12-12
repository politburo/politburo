import { err, ok, type Result } from "../result/result.ts";
import type { JsonObject, JsonValue } from "./json.ts";

export type PlainJsonError = {
  readonly code: "json_not_plain";
  /** Where the first refused value sits, such as `$.items[2].price`. */
  readonly path: string;
  readonly reason: string;
};

/**
 * Parses a value of unknown type into plain JSON, at run time: the check the
 * `JsonValue` type cannot make. The value returned is a copy, and
 * `JSON.parse(JSON.stringify(copy))` is equal to it, so what is stored is what
 * is read back.
 *
 * Refused, beyond what the type refuses: `NaN` and the infinities (stringified
 * as `null`), negative zero (stringified as `0`), an array with a hole or an
 * extra property, an array of a subclass, a property that is not enumerable or sits under a symbol key
 * (dropped), a getter (run), an object that is not a plain
 * object, and a value that contains itself.
 *
 * An own key named `__proto__` is refused too. `JSON.parse` and
 * `JSON.stringify` keep it, but code further on does not: `Object.assign` and
 * a plain assignment send it to the prototype setter, and Zod's `z.json()`
 * drops it without an issue. A payload is never allowed to hold one, so a
 * stored one is corruption and not a value to carry around.
 */
export function parsePlainJson(value: unknown): Result<JsonValue, PlainJsonError> {
  return parseValue(value, "$", []);
}

/** {@link parsePlainJson}, for a value that must be an object at the top. */
export function parsePlainJsonObject(value: unknown): Result<JsonObject, PlainJsonError> {
  // An array goes on to parseObject, which refuses it as not a plain object.
  if (typeof value !== "object" || value === null) return refuse("$", "not an object");
  return parseObject(value, "$", []);
}

function parseValue(value: unknown, path: string, ancestors: readonly object[]): Result<JsonValue, PlainJsonError> {
  if (value === null || typeof value === "string" || typeof value === "boolean") return ok(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return refuse(path, "a number that is not finite");
    if (Object.is(value, -0)) return refuse(path, "negative zero");
    return ok(value);
  }
  if (typeof value !== "object") return refuse(path, `a value of type ${typeof value}`);
  if (Array.isArray(value)) return parseArray(value, path, ancestors);
  return parseObject(value, path, ancestors);
}

function parseArray(
  value: readonly unknown[],
  path: string,
  ancestors: readonly object[],
): Result<JsonValue, PlainJsonError> {
  if (ancestors.includes(value)) return refuse(path, "a value that contains itself");
  // A subclass can answer for the array through methods of its own, and
  // JSON.stringify would not ask them.
  if (Object.getPrototypeOf(value) !== Array.prototype) return refuse(path, "not a plain array");
  // Every index and "length", and nothing else: no hole, no extra property.
  if (Reflect.ownKeys(value).length !== value.length + 1) return refuse(path, "an array with a hole or a property");
  const within = [...ancestors, value];
  const items: JsonValue[] = [];
  // No method of the input is called. Each index is read through its
  // descriptor, as for an object: a getter at an index has no value here and
  // is refused as undefined, without being run.
  for (let index = 0; index < value.length; index += 1) {
    const item: unknown = Reflect.getOwnPropertyDescriptor(value, String(index))?.value;
    const parsed = parseValue(item, `${path}[${index}]`, within);
    if (!parsed.ok) return parsed;
    items.push(parsed.value);
  }
  return ok(items);
}

function parseObject(value: object, path: string, ancestors: readonly object[]): Result<JsonObject, PlainJsonError> {
  if (ancestors.includes(value)) return refuse(path, "a value that contains itself");
  if (Object.getPrototypeOf(value) !== Object.prototype) return refuse(path, "not a plain object");
  const within = [...ancestors, value];
  const entries: [string, JsonValue][] = [];
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === "symbol") return refuse(path, "a symbol key");
    const at = `${path}.${key}`;
    if (key === "__proto__") return refuse(at, "a key named __proto__");
    const property = Reflect.getOwnPropertyDescriptor(value, key);
    if (property === undefined || !property.enumerable) return refuse(at, "a property that is not enumerable");
    // A getter has no value here and is refused as undefined, without being run.
    const item: unknown = property.value;
    const parsed = parseValue(item, at, within);
    if (!parsed.ok) return parsed;
    entries.push([key, parsed.value]);
  }
  return ok(Object.fromEntries(entries));
}

function refuse(path: string, reason: string): Result<never, PlainJsonError> {
  return err({ code: "json_not_plain", path, reason });
}
