import { z } from "zod";
import type { NewEvent, StoredEvent, StreamRef } from "../event/event.ts";
import { readStream } from "../event-store/event-store.ts";
import type { StorageTransaction } from "../storage/storage.ts";

/**
 * The part of an event that a model declares: its type, its version and its
 * payload. For a union of events this is a union too, one body per event.
 */
export type EventBody<E extends NewEvent = NewEvent> = E extends NewEvent
  ? { readonly type: E["type"]; readonly v: E["v"]; readonly payload: E["payload"] }
  : never;

/**
 * What the shared load function needs from a model. The model's class
 * implements it with static members, and is passed as it is:
 *
 *     load(tx, Door, id)
 *
 * `events` parses the body of each stored event of the stream into one of
 * the model's own events. It must refuse an event type or version the model
 * does not know, and a payload that does not match: load then throws.
 * `fromEvents` folds the parsed events, in stream order, into the model.
 */
export interface ModelClass<M, Body extends EventBody> {
  /** The kind of stream that holds this model's events, such as "position". */
  readonly streamKind: string;
  readonly events: z.ZodType<Body>;
  fromEvents(events: readonly (StoredEvent & Body)[]): M;
}

/** A model and the version of its stream it was folded from: 0 for a stream with no events. */
export type Loaded<M> = { readonly model: M; readonly version: number };

/**
 * Loads one model: reads its stream inside the caller's transaction, parses
 * each event into the model's own events and folds them through the model's
 * `fromEvents`. This is the one way a decision gets a model; snapshots, when
 * they come, go in here.
 *
 * Throws when a stored event does not parse for the model: an unknown type
 * or version, or a payload the model's schema refuses. Every event in the log
 * was appended by a decision of this model, so that is a bug or corruption,
 * not a failure to report.
 */
export async function load<M, Body extends EventBody>(
  tx: StorageTransaction,
  model: ModelClass<M, Body>,
  id: string,
): Promise<Loaded<M>> {
  const stream: StreamRef = { kind: model.streamKind, id };
  const stored = await readStream(tx, stream);
  const events = stored.map((event) => parseEvent(model, event));
  return { model: model.fromEvents(events), version: stored.at(-1)?.streamVersion ?? 0 };
}

/**
 * One stored event read as one of a model's own events, through the model's
 * schema. Throws when the schema refuses it, as load does.
 */
export function parseEvent<M, Body extends EventBody>(
  model: ModelClass<M, Body>,
  event: StoredEvent,
): StoredEvent & Body {
  const body = model.events.safeParse({ type: event.type, v: event.v, payload: event.payload });
  if (!body.success) {
    const at = `${event.stream.kind}/${event.stream.id} at stream version ${event.streamVersion}`;
    throw new Error(`Event ${event.type} v${event.v} in ${at} does not parse:\n${z.prettifyError(body.error)}`);
  }
  return { ...event, ...body.data };
}
