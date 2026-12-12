export type JsonPrimitive = string | number | boolean | null;
export type JsonArray = readonly JsonValue[];
export type JsonObject = { readonly [key: string]: JsonValue };

/**
 * Plain JSON: what survives `JSON.parse(JSON.stringify(value))` unchanged.
 * The compiler refuses a `Date`, `Map`, `Set`, `bigint`, `undefined`, a
 * function and a class instance. Data declared with `type` is accepted; data
 * declared with `interface` is not, since an interface can gain members
 * elsewhere.
 *
 * This is a check by the compiler only. It cannot refuse `NaN` or an
 * infinity, which are numbers to it, or a value that contains itself. A
 * value of unknown type still has to be parsed at its boundary.
 */
export type JsonValue = JsonPrimitive | JsonArray | JsonObject;
