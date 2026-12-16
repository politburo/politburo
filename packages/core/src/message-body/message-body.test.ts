import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type MessageWorld, messageWorld } from "../../test-support/message/message-world.ts";
import { made } from "../../test-support/topology/topology-world.ts";
import { messageId } from "../message-id/message-id.ts";
import { instant } from "../time/time.ts";
import { MESSAGE_BODY_MAX_BYTES, measureBody, storeMessageBody } from "./message-body.ts";

// The bodies table, through its own writer and reader: what a send's handler
// stores and what fetch will read.

let world: MessageWorld;
beforeEach(() => {
  world = messageWorld();
});
afterEach(() => world.dispose());

const MESSAGE = made(messageId("message-1"));
const AT = made(instant(5_000));

describe("measuring a body", () => {
  it("gives its size in bytes of UTF-8, up to 64 KiB", () => {
    expect(measureBody("")).toEqual({ ok: true, value: 0 });
    expect(measureBody("a€")).toEqual({ ok: true, value: 4 });
    expect(measureBody("a".repeat(MESSAGE_BODY_MAX_BYTES))).toEqual({ ok: true, value: MESSAGE_BODY_MAX_BYTES });
    expect(measureBody("a".repeat(MESSAGE_BODY_MAX_BYTES + 1))).toEqual({
      ok: false,
      error: { code: "message_body_too_large" },
    });
  });

  it("refuses text that is not well-formed, whatever its size", () => {
    expect(measureBody("\uDC00")).toEqual({ ok: false, error: { code: "message_body_invalid" } });
  });
});

describe("the bodies table", () => {
  it("stores a body and reads it back by the message's id", async () => {
    await world.inTransaction((_core, tx) => storeMessageBody(tx, { message: MESSAGE, body: "hello", recordedAt: AT }));

    expect(await world.body(MESSAGE)).toBe("hello");
    expect(await world.body(made(messageId("message-2")))).toBeUndefined();
  });

  it("keeps a body whole through storage, an embedded NUL and text outside ASCII included", async () => {
    const body = "a\u0000b é€😀";
    await world.inTransaction((_core, tx) => storeMessageBody(tx, { message: MESSAGE, body, recordedAt: AT }));

    expect(await world.body(MESSAGE)).toBe(body);
  });

  it("refuses a second body for one message, and the transaction keeps neither", async () => {
    await expect(
      world.inTransaction(async (_core, tx) => {
        await storeMessageBody(tx, { message: MESSAGE, body: "first", recordedAt: AT });
        await storeMessageBody(tx, { message: MESSAGE, body: "second", recordedAt: AT });
      }),
    ).rejects.toThrow();

    expect(await world.bodies()).toEqual([]);
  });

  it("throws, writing nothing, on a body it could not read back", async () => {
    await expect(
      world.inTransaction((_core, tx) => storeMessageBody(tx, { message: MESSAGE, body: "\uD800", recordedAt: AT })),
    ).rejects.toThrow(/The body of message message-1 could not be read back/);

    expect(await world.bodies()).toEqual([]);
  });

  it("throws when a stored row's time does not parse", async () => {
    await world.inTransaction((_core, tx) =>
      tx.exec("INSERT INTO message_bodies (message_id, body, recorded_at) VALUES (?, ?, ?)", [
        MESSAGE,
        "hello",
        5_000.5,
      ]),
    );

    await expect(world.body(MESSAGE)).rejects.toThrow(/The body of message message-1 does not parse/);
  });

  it("throws when a stored row does not parse: here a body stored as bytes, not text", async () => {
    await world.inTransaction((_core, tx) =>
      tx.exec("INSERT INTO message_bodies (message_id, body, recorded_at) VALUES (?, ?, ?)", [
        MESSAGE,
        new Uint8Array([104, 105]),
        AT,
      ]),
    );

    await expect(world.body(MESSAGE)).rejects.toThrow(/The body of message message-1 does not parse/);
  });
});
