import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { commandId, type StoredEvent } from "../../src/event/event.ts";
import { parsePlainJsonObject } from "../../src/json/plain-json.ts";
import type { Result } from "../../src/result/result.ts";
import { instant } from "../../src/time/time.ts";

// One stored event per released version of each event type, in
// `events/<Type>-v<N>.json`, written by the code that version belongs to and
// never edited afterwards. A version whose payload takes more than one shape
// may keep a fixture of another shape beside it, named by a variant, in
// `events/<Type>-v<N>-<variant>.json`. A test reopens each one: it appends the fixture to
// a fresh store and loads its model, so a change that would make an event
// already in a log unreadable fails here first.
//
// A fixture is written only when it is missing and WRITE_EVENT_FIXTURES=1 is
// set, and never overwritten:
//
//     WRITE_EVENT_FIXTURES=1 pnpm vitest run --project core <the fixture's test>

const DIRECTORY = new URL("./events/", import.meta.url);

// Lowercase letters, digits and inner hyphens, so a variant's file is named as plainly as the rest.
const VARIANT = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function fixtureFile(type: string, v: number, variant?: string): URL {
  if (variant === undefined) return new URL(`${type}-v${v}.json`, DIRECTORY);
  if (!VARIANT.test(variant)) throw new Error(`Fixture variant ${JSON.stringify(variant)} is not a plain name`);
  return new URL(`${type}-v${v}-${variant}.json`, DIRECTORY);
}

function branded<I, T>(base: z.ZodType<I>, make: (value: I) => Result<T, { readonly code: string }>): z.ZodType<T> {
  return base.transform((value, context) => {
    const made = make(value);
    if (made.ok) return made.value;
    context.issues.push({ code: "custom", input: value, message: made.error.code });
    return z.NEVER;
  });
}

const time = branded(z.int(), instant);

const storedEvent: z.ZodType<StoredEvent> = z.strictObject({
  type: z.string().min(1),
  v: z.int().min(1),
  stream: z.strictObject({ kind: z.string().min(1), id: z.string().min(1) }),
  streamVersion: z.int().min(1),
  sequence: z.int().min(1),
  assertedBy: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("control_plane") }),
    z.strictObject({ kind: z.literal("position"), id: z.string().min(1) }),
    z.strictObject({ kind: z.literal("person"), id: z.string().min(1) }),
    z.strictObject({ kind: z.literal("provider"), id: z.string().min(1) }),
  ]),
  occurredAt: time,
  recordedAt: time,
  commandId: branded(z.string(), commandId),
  payload: branded(z.unknown(), parsePlainJsonObject),
});

/** The stored fixture of one version of one event type, or of its variant. Throws when it is missing or does not parse as a stored event. */
export function readEventFixture(type: string, v: number, variant?: string): StoredEvent {
  return storedEvent.parse(JSON.parse(readFileSync(fixtureFile(type, v, variant), "utf8")));
}

/**
 * The stored fixture for the event the code wrote, writing it first when it is
 * missing and WRITE_EVENT_FIXTURES=1 is set. Never overwrites one: a released
 * event type is never edited, so a fixture that differs from what the code
 * writes is the code's fault, not the fixture's.
 */
export function eventFixture(written: StoredEvent, variant?: string): StoredEvent {
  const file = fixtureFile(written.type, written.v, variant);
  if (!existsSync(file)) {
    if (process.env.WRITE_EVENT_FIXTURES !== "1") {
      const named = variant === undefined ? "" : ` (${variant})`;
      throw new Error(`No fixture for ${written.type} v${written.v}${named}. Write it with WRITE_EVENT_FIXTURES=1.`);
    }
    writeFileSync(file, `${JSON.stringify(written, null, 2)}\n`, { flag: "wx" });
  }
  return readEventFixture(written.type, written.v, variant);
}
