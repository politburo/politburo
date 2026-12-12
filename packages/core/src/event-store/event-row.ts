import { z } from "zod";
import { commandId, type StoredEvent } from "../event/event.ts";
import { parsePlainJsonObject } from "../json/plain-json.ts";
import type { SqlValue, StorageRow } from "../storage/storage.ts";
import { instant } from "../time/time.ts";

/** The columns of the events table, in the order {@link eventRowValues} gives them. */
export const EVENT_COLUMNS: string =
  "sequence, stream_kind, stream_id, stream_version, type, v, asserted_by, occurred_at, recorded_at, command_id, payload";

/** An event as the columns of its row. */
export type EventRow = {
  readonly sequence: number;
  readonly stream_kind: string;
  readonly stream_id: string;
  readonly stream_version: number;
  readonly type: string;
  readonly v: number;
  readonly asserted_by: string;
  readonly occurred_at: number;
  readonly recorded_at: number;
  readonly command_id: string;
  readonly payload: string;
};

export function eventRowValues(row: EventRow): readonly SqlValue[] {
  return [
    row.sequence,
    row.stream_kind,
    row.stream_id,
    row.stream_version,
    row.type,
    row.v,
    row.asserted_by,
    row.occurred_at,
    row.recorded_at,
    row.command_id,
    row.payload,
  ];
}

const jsonText = z.string().transform((text, ctx): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    // Not catch-and-continue: the issue fails the parse, and the caller throws.
    ctx.issues.push({ code: "custom", message: "not JSON text", input: text });
    return z.NEVER;
  }
});

const time = z.number().transform((milliseconds, ctx) => {
  const parsed = instant(milliseconds);
  if (parsed.ok) return parsed.value;
  ctx.issues.push({ code: "custom", message: parsed.error.code, input: milliseconds });
  return z.NEVER;
});

// SQLite stores a lone surrogate as U+FFFD, so two different names would
// address one stream and a read would return a name the append never had.
const wellFormed = (text: string): boolean => text.isWellFormed();
const NOT_WELL_FORMED = "not well-formed UTF-16";

const assertedBy = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("control_plane") }),
  z.strictObject({ kind: z.literal("position"), id: z.string().min(1).refine(wellFormed, NOT_WELL_FORMED) }),
  z.strictObject({ kind: z.literal("person"), id: z.string().min(1).refine(wellFormed, NOT_WELL_FORMED) }),
  z.strictObject({ kind: z.literal("provider"), id: z.string().min(1).refine(wellFormed, NOT_WELL_FORMED) }),
]);

const eventRow = z.object({
  sequence: z.int().min(1),
  stream_kind: z.string().min(1).refine(wellFormed, NOT_WELL_FORMED),
  stream_id: z.string().min(1).refine(wellFormed, NOT_WELL_FORMED),
  stream_version: z.int().min(1),
  type: z.string().min(1).refine(wellFormed, NOT_WELL_FORMED),
  v: z.int().min(1),
  asserted_by: jsonText.pipe(assertedBy),
  occurred_at: time,
  recorded_at: time,
  command_id: z.string().transform((text, ctx) => {
    const parsed = commandId(text);
    if (parsed.ok) return parsed.value;
    ctx.issues.push({ code: "custom", message: parsed.error.code, input: text });
    return z.NEVER;
  }),
  // Not z.json(): it drops an own `__proto__` key without an issue.
  payload: jsonText.transform((value, ctx) => {
    const parsed = parsePlainJsonObject(value);
    if (parsed.ok) return parsed.value;
    ctx.issues.push({ code: "custom", message: `${parsed.error.reason} at ${parsed.error.path}`, input: value });
    return z.NEVER;
  }),
});

/**
 * Parses one row of the events table. Throws on a row that does not parse:
 * the store wrote every row through this same parser, so such a row is a bug
 * or corruption, not a failure to report.
 */
export function parseEventRow(row: StorageRow): StoredEvent {
  const parsed = eventRow.safeParse(row);
  if (!parsed.success) throw new Error(`An event row does not parse:\n${z.prettifyError(parsed.error)}`);
  const columns = parsed.data;
  return {
    type: columns.type,
    v: columns.v,
    stream: { kind: columns.stream_kind, id: columns.stream_id },
    streamVersion: columns.stream_version,
    sequence: columns.sequence,
    assertedBy: columns.asserted_by,
    occurredAt: columns.occurred_at,
    recordedAt: columns.recorded_at,
    commandId: columns.command_id,
    payload: columns.payload,
  };
}
