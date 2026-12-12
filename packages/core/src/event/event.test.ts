import { describe, expect, expectTypeOf, it } from "vitest";
import type { JsonObject } from "../json/json.ts";
import type { Result } from "../result/result.ts";
import { type Instant, instant } from "../time/time.ts";
import { type AssertedBy, type CommandId, commandId, type NewEvent, type StoredEvent } from "./event.ts";

// The envelope is types with almost no run-time part, so the compiler does the
// testing here: each `@ts-expect-error` fails `pnpm typecheck` if the line it
// covers starts to compile. The `expect` calls only keep the values in use.

type PositionCreated = NewEvent<"PositionCreated", 1, { readonly name: string }>;
type PositionRetired = NewEvent<"PositionRetired", 2, { readonly reason: string; readonly note?: string }>;
type PositionEvent = PositionCreated | PositionRetired;

class Money {
  readonly cents: number;
  constructor(cents: number) {
    this.cents = cents;
  }
}

// Throwing here is a test's shortcut to a valid value; domain code checks `ok`.
function made<T>(result: Result<T, { readonly code: string }>): T {
  if (!result.ok) throw new Error(`Expected a value, got ${result.error.code}`);
  return result.value;
}

const at: Instant = made(instant(1_000));
const command: CommandId = made(commandId("cmd-1"));
const envelope = {
  stream: { kind: "position", id: "p1" },
  assertedBy: { kind: "control_plane" },
  occurredAt: at,
  commandId: command,
} as const;

describe("NewEvent, to the compiler", () => {
  it("keeps the literal type and version a model declares", () => {
    expectTypeOf<PositionCreated["type"]>().toEqualTypeOf<"PositionCreated">();
    expectTypeOf<PositionCreated["v"]>().toEqualTypeOf<1>();
    expectTypeOf<PositionRetired["v"]>().toEqualTypeOf<2>();
    expectTypeOf<PositionCreated["payload"]>().toEqualTypeOf<{ readonly name: string }>();

    const created: PositionCreated = { ...envelope, type: "PositionCreated", v: 1, payload: { name: "reviewer" } };
    // @ts-expect-error another event's type is not this event's
    const wrongType: PositionCreated = { ...envelope, type: "PositionRetired", v: 1, payload: { name: "reviewer" } };
    // @ts-expect-error nor is another version
    const wrongVersion: PositionCreated = { ...envelope, type: "PositionCreated", v: 2, payload: { name: "reviewer" } };
    // @ts-expect-error nor another payload
    const wrongPayload: PositionCreated = { ...envelope, type: "PositionCreated", v: 1, payload: { reason: "x" } };
    expect([created, wrongType, wrongVersion, wrongPayload]).toHaveLength(4);
  });

  it("refuses a payload type that is not plain JSON", () => {
    // @ts-expect-error a Date is not plain JSON
    type WithDate = NewEvent<"X", 1, { readonly at: Date }>;
    // @ts-expect-error nor a Map
    type WithMap = NewEvent<"X", 1, { readonly members: Map<string, number> }>;
    // @ts-expect-error nor a Set
    type WithSet = NewEvent<"X", 1, { readonly members: Set<string> }>;
    // @ts-expect-error nor a bigint
    type WithBigint = NewEvent<"X", 1, { readonly count: bigint }>;
    // @ts-expect-error nor undefined as a value: absent means a missing key
    type WithUndefined = NewEvent<"X", 1, { readonly note: string | undefined }>;
    // @ts-expect-error nor a class instance
    type WithClass = NewEvent<"X", 1, { readonly price: Money }>;
    // @ts-expect-error nor a function
    type WithFunction = NewEvent<"X", 1, { readonly run: () => void }>;
    // @ts-expect-error nor an array at the top: a payload is an object
    type AsArray = NewEvent<"X", 1, readonly string[]>;
    // @ts-expect-error nor a string at the top
    type AsString = NewEvent<"X", 1, string>;
    type Names = [WithDate, WithMap, WithSet, WithBigint, WithUndefined, WithClass, WithFunction, AsArray, AsString];
    expectTypeOf<Names>().not.toBeNever();
    expectTypeOf<{ readonly name: string; readonly tags: readonly string[] }>().toExtend<JsonObject>();
  });

  it("refuses a payload value that is not plain JSON, whatever the event", () => {
    // @ts-expect-error a Date is not plain JSON
    const withDate: NewEvent = { ...envelope, type: "X", v: 1, payload: { at: new Date(0) } };
    // @ts-expect-error nor a class instance
    const withClass: NewEvent = { ...envelope, type: "X", v: 1, payload: { price: new Money(100) } };
    // @ts-expect-error nor undefined as a value
    const withUndefined: NewEvent = { ...envelope, type: "X", v: 1, payload: { note: undefined } };
    expect([withDate, withClass, withUndefined]).toHaveLength(3);
  });

  it("is what the store accepts, whatever the model", () => {
    expectTypeOf<PositionCreated>().toExtend<NewEvent>();
    expectTypeOf<PositionEvent>().toExtend<NewEvent>();
    expectTypeOf<readonly PositionEvent[]>().toExtend<readonly NewEvent[]>();
  });

  it("carries nothing the store assigns", () => {
    expectTypeOf<NewEvent>().not.toHaveProperty("streamVersion");
    expectTypeOf<NewEvent>().not.toHaveProperty("position");
    expectTypeOf<NewEvent>().not.toHaveProperty("recordedAt");
  });

  it("says who asserts it, with an id for everyone but the control plane", () => {
    const controlPlane: AssertedBy = { kind: "control_plane" };
    const position: AssertedBy = { kind: "position", id: "p1" };
    const person: AssertedBy = { kind: "person", id: "u1" };
    const provider: AssertedBy = { kind: "provider", id: "acme" };
    // @ts-expect-error a position is named
    const unnamed: AssertedBy = { kind: "position" };
    // @ts-expect-error a session asserts nothing by itself; its position does
    const unknownKind: AssertedBy = { kind: "session", id: "s1" };
    // @ts-expect-error the control plane has no id
    const namedControlPlane: AssertedBy = { kind: "control_plane", id: "x" };
    expect([controlPlane, position, person, provider, unnamed, unknownKind, namedControlPlane]).toHaveLength(7);
  });

  it("takes a command id and an instant, not a bare string or number", () => {
    // @ts-expect-error a string is not a command id until it is parsed
    const bareCommand: NewEvent = { ...envelope, commandId: "cmd-1", type: "X", v: 1, payload: {} };
    // @ts-expect-error a number is not an instant until it is parsed
    const bareTime: NewEvent = { ...envelope, occurredAt: 1_000, type: "X", v: 1, payload: {} };
    expect([bareCommand, bareTime]).toHaveLength(2);
  });
});

describe("StoredEvent, to the compiler", () => {
  it("adds what the store assigns", () => {
    expectTypeOf<StoredEvent["streamVersion"]>().toEqualTypeOf<number>();
    expectTypeOf<StoredEvent["position"]>().toEqualTypeOf<number>();
    expectTypeOf<StoredEvent["recordedAt"]>().toEqualTypeOf<Instant>();
    expectTypeOf<StoredEvent>().toExtend<NewEvent>();
  });

  it("keeps a model's union, so the type narrows the payload", () => {
    const stored: StoredEvent<PositionEvent> = {
      ...envelope,
      type: "PositionRetired",
      v: 2,
      payload: { reason: "count dropped" },
      streamVersion: 2,
      position: 7,
      recordedAt: at,
    };

    function describeEvent(event: StoredEvent<PositionEvent>): string {
      if (event.type === "PositionCreated") {
        expectTypeOf(event.v).toEqualTypeOf<1>();
        expectTypeOf(event.payload).toEqualTypeOf<{ readonly name: string }>();
        return event.payload.name;
      }
      expectTypeOf(event.v).toEqualTypeOf<2>();
      // @ts-expect-error a retired position's payload has no name
      expect(event.payload.name).toBeUndefined();
      return event.payload.reason;
    }

    expect(describeEvent(stored)).toBe("count dropped");
  });
});

describe("commandId", () => {
  it("parses an id and refuses what is not one", () => {
    expect(commandId("cmd-1")).toEqual({ ok: true, value: "cmd-1" });
    expect(commandId("")).toEqual({ ok: false, error: { code: "id_empty", kind: "CommandId" } });
  });
});
