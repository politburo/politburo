import { z } from "zod";
import type { JsonObject } from "./json.ts";
import { parsePlainJsonObject } from "./plain-json.ts";

/** A column of JSON text, parsed. Text that is not JSON fails the parse. */
export const jsonText: z.ZodType<unknown, string> = z.string().transform((text, ctx): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    // Not catch-and-continue: the issue fails the parse, and the caller throws.
    ctx.issues.push({ code: "custom", message: "not JSON text", input: text });
    return z.NEVER;
  }
});

/**
 * A column of JSON text that holds a plain JSON object. Not `z.json()`, which
 * drops an own `__proto__` key without an issue: see `parsePlainJson`.
 */
export const plainJsonObjectText: z.ZodType<JsonObject, string> = jsonText.transform((value, ctx) => {
  const parsed = parsePlainJsonObject(value);
  if (parsed.ok) return parsed.value;
  ctx.issues.push({ code: "custom", message: `${parsed.error.reason} at ${parsed.error.path}`, input: value });
  return z.NEVER;
});
