import { type Id, type IdConstructor, idConstructor } from "../id/id.ts";
import type { JsonObject } from "../json/json.ts";
import type { Instant } from "../time/time.ts";

/** The command that caused an event. Handling the same command twice changes nothing. */
export type CommandId = Id<"CommandId">;
export const commandId: IdConstructor<"CommandId"> = idConstructor("CommandId");

/**
 * One stream of the workspace's log: the events of one model instance. `kind`
 * names the model, such as "position", and `id` the instance.
 */
export type StreamRef = { readonly kind: string; readonly id: string };

/**
 * Who asserts an event: the control plane for its own decisions, or the
 * position, person or provider whose report it records. Ids are plain strings
 * here; each model brands its own when it parses an event.
 */
export type AssertedBy =
  | { readonly kind: "control_plane" }
  | { readonly kind: "position"; readonly id: string }
  | { readonly kind: "person"; readonly id: string }
  | { readonly kind: "provider"; readonly id: string };

/**
 * An event as a decision returns it, before it is stored. A model declares its
 * events as a union of these, each with a literal `type` and `v` and its own
 * payload:
 *
 *     type PositionEvent =
 *       | NewEvent<"PositionCreated", 1, { readonly name: string }>
 *       | NewEvent<"PositionRetired", 1, { readonly reason: string }>;
 *
 * The payload must be plain JSON, so a `Date`, a `Map` or a class instance in
 * one does not compile.
 */
export type NewEvent<
  Type extends string = string,
  V extends number = number,
  Payload extends JsonObject = JsonObject,
> = {
  readonly type: Type;
  /** The version of this event type: 1, then 2 when its payload changes. */
  readonly v: V;
  readonly stream: StreamRef;
  readonly assertedBy: AssertedBy;
  /** When the asserter says it happened. Never used to order the log. */
  readonly occurredAt: Instant;
  readonly commandId: CommandId;
  readonly payload: Payload;
};

/**
 * An event as the log holds it. The store assigns the three added fields:
 * `streamVersion` counts from 1 within the stream with no gaps, `position` is
 * the event's place in the workspace's one log and only grows, and
 * `recordedAt` is the control plane's time when it recorded the event.
 */
export type StoredEvent<E extends NewEvent = NewEvent> = E & {
  readonly streamVersion: number;
  readonly position: number;
  readonly recordedAt: Instant;
};
