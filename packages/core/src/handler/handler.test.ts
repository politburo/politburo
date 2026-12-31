import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { Door, type DoorError, type DoorEvent, doorError, type OpenDoor } from "../../test-support/door/door.ts";
import { openDoor } from "../../test-support/door/door-handlers.ts";
import {
  at,
  BACK,
  closed,
  command,
  type DoorWorld,
  doorWorld,
  FRONT,
  GIVEN_AT,
  installed,
  opened,
} from "../../test-support/door/door-world.ts";
import type { NewEvent } from "../event/event.ts";
import type { EventBody, ModelClass } from "../model/model.ts";
import { err, ok } from "../result/result.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import type { CallContext } from "./call-context.ts";
import type { Command, DeclaredStreams, Handler, Policy } from "./handler.ts";

let world: DoorWorld;
beforeEach(() => {
  world = doorWorld();
});
afterEach(() => world.dispose());

const OPEN_FRONT: OpenDoor = { commandId: command("open-front"), doorId: FRONT };

// The envelope the kernel adds to what a decision returns, for a door event
// appended at `now` as the stream's `streamVersion` and the log's `sequence`.
function storedAt(now: number, streamVersion: number, sequence: number) {
  return { streamVersion, sequence, recordedAt: now };
}

/** A handler for tests of the kernel itself, which decides with `decide` instead of a model. */
function testHandler(
  streams: DeclaredStreams,
  decide: Handler<Command, DoorError>["decide"],
  name = "TestCommand",
): Handler<Command, DoorError> {
  return { name, error: doorError, streams: () => streams, decide };
}

const BOTH_DOORS: DeclaredStreams = {
  reads: [Door.stream(FRONT), Door.stream(BACK)],
  writes: [Door.stream(FRONT), Door.stream(BACK)],
};

function withCommand<E extends NewEvent>(event: E, id: Command["commandId"]): E {
  return { ...event, commandId: id };
}

describe("handle: load, decide, append", () => {
  it("loads the model and appends the events it decides, in one transaction", async () => {
    await world.given(installed(FRONT));

    const result = await world.when((m) => m.handlers.openDoor, OPEN_FRONT, at(5_000));

    const event = { ...opened(FRONT, 5_000), commandId: OPEN_FRONT.commandId, ...storedAt(5_000, 2, 2) };
    expect(result).toEqual(ok([event]));
    expect(await world.log()).toEqual([{ ...installed(FRONT), ...storedAt(GIVEN_AT, 1, 1) }, event]);
    expect((await world.load(FRONT)).model.state).toEqual({
      status: "open",
      name: "front",
      keyId: "key-of-front",
      openedAt: 5_000,
    });
  });

  it("takes the time and new ids from the call context", async () => {
    const install = { commandId: command("install"), doorId: FRONT, name: "front" };

    const result = await world.when((m) => m.handlers.installDoor, install, at(7_000));

    expect(result.ok && result.value.map((event) => [event.occurredAt, event.recordedAt, event.payload])).toEqual([
      [7_000, 7_000, { name: "front", keyId: "key-1" }],
    ]);
  });

  it("returns a domain error and appends nothing", async () => {
    const result = await world.when((m) => m.handlers.openDoor, OPEN_FRONT, at(5_000));

    expect(result).toEqual(err({ code: "door_not_installed" }));
    expect(await world.log()).toEqual([]);
  });

  it("appends the events of several streams in the order decided, each at the version it was loaded at", async () => {
    await world.given(installed(FRONT), installed(BACK));
    const id = command("both");
    const handler = testHandler(BOTH_DOORS, async (models) => {
      await models.load(Door, FRONT);
      await models.load(Door, BACK);
      return ok([opened(FRONT), opened(BACK), closed(FRONT)].map((event) => withCommand(event, id)));
    });

    const result = await world.when(() => handler, { commandId: id }, at(5_000));

    expect(result.ok && result.value.map((event) => [event.type, event.stream.id, event.streamVersion])).toEqual([
      ["DoorOpened", "front", 2],
      ["DoorOpened", "back", 2],
      ["DoorClosed", "front", 3],
    ]);
    expect((await world.log()).map((event) => event.sequence)).toEqual([1, 2, 3, 4, 5]);
  });

  it("returns success with no events when the decision returns none, and appends nothing", async () => {
    const handler = testHandler(BOTH_DOORS, async () => ok([]));

    const result = await world.when(() => handler, { commandId: command("nothing") }, at(5_000));

    expect(result).toEqual(ok([]));
    expect(await world.log()).toEqual([]);
  });
});

describe("handle: a throw rolls everything back", () => {
  it("keeps no event and no outcome when the handler throws after appending", async () => {
    await world.given(installed(FRONT), installed(BACK));
    const id = command("half");
    // The front door's events are appended before the back door's event,
    // which carries another command's id, makes the handler throw.
    const handler = testHandler(BOTH_DOORS, async (models) => {
      await models.load(Door, FRONT);
      await models.load(Door, BACK);
      return ok([withCommand(opened(FRONT), id), withCommand(opened(BACK), command("other"))]);
    });

    await expect(world.when(() => handler, { commandId: id }, at(5_000))).rejects.toThrow(
      /DoorOpened for command other, not half/,
    );

    expect(await world.log()).toHaveLength(2);
    expect(await world.query("SELECT * FROM command_outcomes")).toEqual([]);
    // Nothing was kept, so the same command id can be handled afresh.
    const retried = await world.when((m) => m.handlers.openDoor, { commandId: id, doorId: FRONT }, at(6_000));
    expect(retried.ok).toBe(true);
  });

  it("throws on a domain error that is not plain JSON, and keeps nothing", async () => {
    const handler: Handler<Command, { readonly code: "bad"; readonly at: number }> = {
      name: "BadError",
      // Accepts NaN, so the error reaches the plain JSON check.
      error: z.strictObject({ code: z.literal("bad"), at: z.union([z.number(), z.nan()]) }),
      streams: () => BOTH_DOORS,
      decide: async () => err({ code: "bad", at: Number.NaN }),
    };

    await expect(world.when(() => handler, { commandId: command("bad") }, at(5_000))).rejects.toThrow(
      /outcome of command bad is not plain JSON: a number that is not finite at \$\.error\.at/,
    );

    expect(await world.query("SELECT * FROM command_outcomes")).toEqual([]);
  });

  it("throws on a handler with an empty name, whose outcome a retry could not read, and keeps nothing", async () => {
    await world.given(installed(FRONT));
    const id = command("unnamed");
    const handler = testHandler(
      BOTH_DOORS,
      async (models) => {
        await models.load(Door, FRONT);
        return ok([withCommand(opened(FRONT), id)]);
      },
      "",
    );

    await expect(world.when(() => handler, { commandId: id }, at(5_000))).rejects.toThrow(
      /outcome of command unnamed could not be read back.*command_name/s,
    );

    expect(await world.log()).toHaveLength(1);
    expect(await world.query("SELECT * FROM command_outcomes")).toEqual([]);
  });

  it("throws on a handler name that is not well-formed UTF-16, which storage would change, and keeps nothing", async () => {
    const handler = testHandler(BOTH_DOORS, async () => ok([]), "Test\ud800");

    await expect(world.when(() => handler, { commandId: command("c") }, at(5_000))).rejects.toThrow(
      /outcome of command c could not be read back.*not well-formed UTF-16/s,
    );

    expect(await world.query("SELECT * FROM command_outcomes")).toEqual([]);
  });

  it("throws on a domain error the handler's own schema refuses, which a retry could not read, and keeps nothing", async () => {
    const handler: Handler<Command, DoorError> = {
      name: "Narrow",
      error: z.strictObject({ code: z.literal("door_not_installed") }),
      streams: () => BOTH_DOORS,
      decide: async () => err({ code: "door_already_open" }),
    };

    await expect(world.when(() => handler, { commandId: command("c") }, at(5_000))).rejects.toThrow(
      /The returned error of Narrow does not parse/,
    );

    expect(await world.query("SELECT * FROM command_outcomes")).toEqual([]);
  });
});

describe("handle: the streams a handler declares", () => {
  it("declares further reads once, after the initial load and never on replay", async () => {
    await world.given(installed(FRONT), installed(BACK));
    let expansions = 0;
    const handler: Handler<Command, DoorError> = {
      ...testHandler({ reads: [Door.stream(FRONT)], writes: [] }, async (models, _command, _context, expanded) => {
        expect(expanded).toEqual([Door.stream(BACK)]);
        await models.load(Door, BACK);
        return ok([]);
      }),
      async expandReads(models) {
        await models.load(Door, FRONT);
        expansions++;
        return [Door.stream(BACK)];
      },
    };
    for (const now of [5000, 6000]) expect(await world.when(() => handler, OPEN_FRONT, at(now))).toEqual(ok([]));
    expect(expansions).toBe(1);
  });

  it("rejects undeclared loads during and after expansion", async () => {
    for (const early of [true, false]) {
      const handler: Handler<Command, DoorError> = {
        ...testHandler({ reads: [], writes: [] }, async (models) => {
          await models.load(Door, FRONT);
          return ok([]);
        }),
        async expandReads(models) {
          if (early) await models.load(Door, FRONT);
          return [Door.stream(BACK)];
        },
      };
      await expect(world.when(() => handler, OPEN_FRONT, at(5000))).rejects.toThrow(
        /loaded door\/front, a stream it did not declare/,
      );
    }
  });

  it("expands reads only, even when a decision loads and writes the same stream", async () => {
    await world.given(installed(FRONT));
    const handler: Handler<Command, DoorError> = {
      ...testHandler({ reads: [], writes: [] }, async (models, { commandId }) => {
        await models.load(Door, FRONT);
        return ok([withCommand(opened(FRONT), commandId)]);
      }),
      async expandReads() {
        return [Door.stream(FRONT)];
      },
    };
    await expect(world.when(() => handler, OPEN_FRONT, at(5000))).rejects.toThrow(
      /appended to door\/front, a stream it did not declare/,
    );
    expect(await world.log()).toHaveLength(1);
  });

  it("throws when the handler loads a stream it did not declare it reads", async () => {
    await world.given(installed(FRONT));
    const handler = testHandler({ reads: [Door.stream(BACK)], writes: [Door.stream(FRONT)] }, async (models) => {
      await models.load(Door, FRONT);
      return ok([]);
    });

    await expect(world.when(() => handler, { commandId: command("c") }, at(5_000))).rejects.toThrow(
      /TestCommand loaded door\/front, a stream it did not declare it reads/,
    );
  });

  it("tells streams of different kinds apart, though their ids are the same", async () => {
    await world.given(installed(FRONT));
    // The door's events under another stream kind: a model the handler did not declare.
    const window: ModelClass<Door, EventBody<DoorEvent>> = {
      streamKind: "window",
      events: Door.events,
      fromEvents: (events) => Door.fromEvents(events),
    };
    const handler = testHandler({ reads: [Door.stream(FRONT)], writes: [Door.stream(FRONT)] }, async (models) => {
      await models.load(window, FRONT);
      return ok([]);
    });

    await expect(world.when(() => handler, { commandId: command("c") }, at(5_000))).rejects.toThrow(
      /TestCommand loaded window\/front, a stream it did not declare it reads/,
    );
  });

  it("throws when the handler appends to a stream it did not declare it writes, and appends nothing", async () => {
    await world.given(installed(FRONT));
    const id = command("c");
    const handler = testHandler({ reads: [Door.stream(FRONT)], writes: [Door.stream(BACK)] }, async (models) => {
      await models.load(Door, FRONT);
      return ok([withCommand(opened(FRONT), id)]);
    });

    await expect(world.when(() => handler, { commandId: id }, at(5_000))).rejects.toThrow(
      /TestCommand appended to door\/front, a stream it did not declare it writes/,
    );
    expect(await world.log()).toHaveLength(1);
  });

  it("throws when the handler appends to a declared stream it did not load", async () => {
    await world.given(installed(FRONT));
    const id = command("c");
    const handler = testHandler(BOTH_DOORS, async () => ok([withCommand(opened(FRONT), id)]));

    await expect(world.when(() => handler, { commandId: id }, at(5_000))).rejects.toThrow(
      /TestCommand appended to door\/front without loading it/,
    );
    expect(await world.log()).toHaveLength(1);
  });
});

describe("handle: the same command id twice", () => {
  it("returns the first success again, and appends nothing the second time", async () => {
    await world.given(installed(FRONT));
    const first = await world.when((m) => m.handlers.openDoor, OPEN_FRONT, at(5_000));

    // Deciding again would refuse: the door is open now.
    const second = await world.when((m) => m.handlers.openDoor, OPEN_FRONT, at(6_000));

    expect(first.ok).toBe(true);
    expect(second).toEqual(first);
    expect(await world.log()).toHaveLength(2);
  });

  it("returns the first domain error again, even when deciding again would succeed", async () => {
    const first = await world.when((m) => m.handlers.openDoor, OPEN_FRONT, at(5_000));
    await world.when(
      (m) => m.handlers.installDoor,
      { commandId: command("install"), doorId: FRONT, name: "front" },
      at(6_000),
    );

    const second = await world.when((m) => m.handlers.openDoor, OPEN_FRONT, at(7_000));

    expect(first).toEqual(err({ code: "door_not_installed" }));
    expect(second).toEqual(first);
    expect((await world.log()).map((event) => event.type)).toEqual(["DoorInstalled"]);
  });

  it("returns success with no events again, without deciding again", async () => {
    // An event in the log, so a stored outcome that named a range would read it.
    await world.given(installed(FRONT));
    let decided = 0;
    const handler = testHandler(BOTH_DOORS, async () => {
      decided += 1;
      return ok([]);
    });
    const id = command("nothing");

    const first = await world.when(() => handler, { commandId: id }, at(5_000));
    const second = await world.when(() => handler, { commandId: id }, at(6_000));

    expect([first, second]).toEqual([ok([]), ok([])]);
    expect(decided).toBe(1);
    expect(await world.query("SELECT outcome FROM command_outcomes")).toEqual([{ outcome: '{"kind":"no_events"}' }]);
  });

  it("stores each outcome against its command id and the command's name", async () => {
    await world.given(installed(FRONT));
    await world.when((m) => m.handlers.openDoor, OPEN_FRONT, at(5_000));
    await world.when((m) => m.handlers.openDoor, { ...OPEN_FRONT, commandId: command("again") }, at(6_000));

    expect(await world.query("SELECT * FROM command_outcomes ORDER BY recorded_at")).toEqual([
      {
        command_id: "open-front",
        command_name: "OpenDoor",
        request_fingerprint: null,
        outcome: '{"kind":"events","first":2,"last":2}',
        recorded_at: 5_000,
      },
      {
        command_id: "again",
        command_name: "OpenDoor",
        request_fingerprint: null,
        outcome: '{"kind":"error","error":{"code":"door_already_open"}}',
        recorded_at: 6_000,
      },
    ]);
  });

  it("throws when a command id is used again by a command of another name", async () => {
    await world.given(installed(FRONT));
    await world.when((m) => m.handlers.openDoor, OPEN_FRONT, at(5_000));

    await expect(world.when((m) => m.handlers.closeDoor, OPEN_FRONT, at(6_000))).rejects.toThrow(
      /Command id open-front was used for OpenDoor and again for CloseDoor/,
    );
    expect(await world.log()).toHaveLength(2);
  });

  it("throws when the stored error no longer parses for the handler", async () => {
    const id = command("c");
    await world.when(
      () => testHandler(BOTH_DOORS, async () => err({ code: "door_not_installed" })),
      { commandId: id },
      at(5_000),
    );
    const stricter: Handler<Command, { readonly code: "other" }> = {
      name: "TestCommand",
      error: z.strictObject({ code: z.literal("other") }),
      streams: () => BOTH_DOORS,
      decide: async () => err({ code: "other" }),
    };

    await expect(world.when(() => stricter, { commandId: id }, at(6_000))).rejects.toThrow(
      /The stored error of TestCommand does not parse/,
    );
  });

  it("throws when a stored outcome does not parse", async () => {
    await world.query(
      `INSERT INTO command_outcomes (command_id, command_name, outcome, recorded_at) VALUES ('c', 'TestCommand', '{"kind":"events","first":0,"last":1}', 1)`,
    );
    const handler = testHandler(BOTH_DOORS, async () => ok([]));

    await expect(world.when(() => handler, { commandId: command("c") }, at(5_000))).rejects.toThrow(
      /The outcome of command c does not parse/,
    );
  });
});

describe("handle: a handler's policies", () => {
  // Opening the front door opens the back door too: a policy on the door's own
  // events, so the kernel's part is tested without a second model.
  let followed: number;
  beforeEach(() => {
    followed = 0;
  });

  const NOTHING: DeclaredStreams = { reads: [], writes: [] };

  function openBackToo(overrides: Partial<Policy<EventBody<DoorEvent>>> = {}): Policy<EventBody<DoorEvent>> {
    return {
      name: "OpenBackToo",
      source: Door,
      streams: (event) => (event.type === "DoorOpened" && event.stream.id === FRONT ? BOTH_DOORS : NOTHING),
      async decide(models, event, context) {
        if (event.type !== "DoorOpened" || event.stream.id !== FRONT) return ok([]);
        followed += 1;
        const { model: back } = await models.load(Door, BACK);
        return back.open({ commandId: event.commandId, doorId: BACK }, context);
      },
      ...overrides,
    };
  }

  function openFrontWith(...policies: readonly Policy[]): Handler<OpenDoor, DoorError> {
    return { ...openDoor, policies };
  }

  it("appends what a policy decides after the decision's events, under the command's id, in its outcome", async () => {
    await world.given(installed(FRONT), installed(BACK));

    const result = await world.when(() => openFrontWith(openBackToo()), OPEN_FRONT, at(5_000));

    const id = OPEN_FRONT.commandId;
    expect(result).toEqual(
      ok([
        { ...opened(FRONT, 5_000), commandId: id, ...storedAt(5_000, 2, 3) },
        { ...opened(BACK, 5_000), commandId: id, ...storedAt(5_000, 2, 4) },
      ]),
    );
    expect(await world.query("SELECT outcome FROM command_outcomes")).toEqual([
      { outcome: '{"kind":"events","first":3,"last":4}' },
    ]);
  });

  it("does not pass a policy's own events to policies", async () => {
    await world.given(installed(FRONT), installed(BACK));
    // Reacts to every DoorOpened: passed its own, it would open the back door twice and be refused.
    const anyDoor = openBackToo({
      streams: (event) => (event.type === "DoorOpened" ? BOTH_DOORS : NOTHING),
      async decide(models, event, context) {
        if (event.type !== "DoorOpened") return ok([]);
        followed += 1;
        const { model: back } = await models.load(Door, BACK);
        return back.open({ commandId: event.commandId, doorId: BACK }, context);
      },
    });

    const result = await world.when(() => openFrontWith(anyDoor), OPEN_FRONT, at(5_000));

    expect(result.ok && result.value.map((event) => event.stream.id)).toEqual(["front", "back"]);
    expect(followed).toBe(1);
  });

  it("runs every policy on every event, policy by policy within an event", async () => {
    await world.given(installed(FRONT), installed(BACK));
    const seen: string[] = [];
    const recorder = (name: string): Policy<EventBody<DoorEvent>> =>
      openBackToo({
        name,
        streams: () => NOTHING,
        async decide(_models, event) {
          seen.push(`${name} ${event.type} ${event.stream.id}`);
          return ok([]);
        },
      });
    const id = command("both");
    const handler: Handler<Command, DoorError> = {
      ...testHandler(BOTH_DOORS, async (models) => {
        await models.load(Door, FRONT);
        await models.load(Door, BACK);
        return ok([opened(FRONT), opened(BACK)].map((event) => withCommand(event, id)));
      }),
      policies: [recorder("first"), recorder("second")],
    };

    await world.when(() => handler, { commandId: id }, at(5_000));

    expect(seen).toEqual([
      "first DoorOpened front",
      "second DoorOpened front",
      "first DoorOpened back",
      "second DoorOpened back",
    ]);
  });

  it("returns the policy's events again on a retry, without running it again", async () => {
    await world.given(installed(FRONT), installed(BACK));
    const first = await world.when(() => openFrontWith(openBackToo()), OPEN_FRONT, at(5_000));

    const second = await world.when(() => openFrontWith(openBackToo()), OPEN_FRONT, at(6_000));

    expect(second).toEqual(first);
    expect(followed).toBe(1);
    expect(await world.log()).toHaveLength(4);
  });

  it("passes a policy no event of another model's stream", async () => {
    await world.given(installed(FRONT), installed(BACK));
    const window: ModelClass<Door, EventBody<DoorEvent>> = {
      streamKind: "window",
      events: Door.events,
      fromEvents: (events) => Door.fromEvents(events),
    };

    const result = await world.when(() => openFrontWith(openBackToo({ source: window })), OPEN_FRONT, at(5_000));

    expect(result.ok && result.value.map((event) => event.stream.id)).toEqual(["front"]);
    expect(followed).toBe(0);
  });

  it("runs no policy when the decision is refused", async () => {
    await world.given(installed(BACK));

    const result = await world.when(() => openFrontWith(openBackToo()), OPEN_FRONT, at(5_000));

    expect(result).toEqual(err({ code: "door_not_installed" }));
    expect(followed).toBe(0);
    expect(await world.log()).toHaveLength(1);
  });

  it("throws when a policy's model refuses, and keeps nothing of the command", async () => {
    await world.given(installed(FRONT));

    await expect(world.when(() => openFrontWith(openBackToo()), OPEN_FRONT, at(5_000))).rejects.toThrow(
      /Policy OpenBackToo was refused door_not_installed on DoorOpened in door\/front/,
    );

    expect(await world.log()).toHaveLength(1);
    expect(await world.query("SELECT * FROM command_outcomes")).toEqual([]);
  });

  it("throws when a policy loads a stream it did not declare it reads", async () => {
    await world.given(installed(FRONT), installed(BACK));
    const frontOnly = openBackToo({ streams: () => ({ reads: [Door.stream(FRONT)], writes: [Door.stream(BACK)] }) });

    await expect(world.when(() => openFrontWith(frontOnly), OPEN_FRONT, at(5_000))).rejects.toThrow(
      /Policy OpenBackToo loaded door\/back, a stream it did not declare it reads/,
    );
    expect(await world.log()).toHaveLength(2);
  });

  it("throws when a policy appends to a stream it did not declare it writes", async () => {
    await world.given(installed(FRONT), installed(BACK));
    const readOnly = openBackToo({ streams: () => ({ reads: [Door.stream(BACK)], writes: [] }) });

    await expect(world.when(() => openFrontWith(readOnly), OPEN_FRONT, at(5_000))).rejects.toThrow(
      /Policy OpenBackToo appended to door\/back, a stream it did not declare it writes/,
    );
    expect(await world.log()).toHaveLength(2);
  });

  it("throws when a policy decides an event for another command", async () => {
    await world.given(installed(FRONT), installed(BACK));
    const stranger = openBackToo({
      async decide(models, _event, context) {
        const { model: back } = await models.load(Door, BACK);
        return back.open({ commandId: command("other"), doorId: BACK }, context);
      },
    });

    await expect(world.when(() => openFrontWith(stranger), OPEN_FRONT, at(5_000))).rejects.toThrow(
      /Policy OpenBackToo returned DoorOpened for command other, not open-front/,
    );
    expect(await world.log()).toHaveLength(2);
  });

  it("throws when a decided event does not parse for the policy's source model", async () => {
    await world.given(installed(FRONT));
    // A handler that appends to a door stream an event the door does not know.
    const id = command("odd");
    const handler: Handler<Command, DoorError> = {
      ...testHandler(BOTH_DOORS, async (models) => {
        await models.load(Door, FRONT);
        return ok([{ ...opened(FRONT), type: "DoorPainted", commandId: id }]);
      }),
      policies: [openBackToo()],
    };

    await expect(world.when(() => handler, { commandId: id }, at(5_000))).rejects.toThrow(
      /Event DoorPainted v1 in door\/front at stream version 2 does not parse/,
    );
    expect(await world.log()).toHaveLength(1);
  });
});

describe("handle: a handler's content", () => {
  // Content goes in a table of its own; this one stands in for the bodies table.
  async function storeNote(tx: StorageTransaction, note: string, context: CallContext): Promise<void> {
    await tx.exec("CREATE TABLE IF NOT EXISTS notes (note TEXT NOT NULL, recorded_at INTEGER NOT NULL)", []);
    await tx.exec("INSERT INTO notes (note, recorded_at) VALUES (?, ?)", [note, context.now]);
  }

  let stored: number;
  beforeEach(() => {
    stored = 0;
  });

  function openFrontNoting(
    store: Handler<OpenDoor, DoorError>["storeContent"] = async (tx, _command, context) => {
      stored += 1;
      // Sees the events appended in the same transaction: content is written after them.
      const [row] = await tx.query("SELECT COUNT(*) AS events FROM events", []);
      await storeNote(tx, `after ${String(row?.events)} events`, context);
    },
  ): Handler<OpenDoor, DoorError> {
    return { ...openDoor, storeContent: store };
  }

  it("stores the content after the events, in the same transaction, when the decision succeeds", async () => {
    await world.given(installed(FRONT));

    const result = await world.when(() => openFrontNoting(), OPEN_FRONT, at(5_000));

    expect(result.ok).toBe(true);
    expect(await world.query("SELECT note, recorded_at FROM notes")).toEqual([
      { note: "after 2 events", recorded_at: 5_000 },
    ]);
    expect(stored).toBe(1);
  });

  it("stores no content for a refusal", async () => {
    const result = await world.when(() => openFrontNoting(), OPEN_FRONT, at(5_000));

    expect(result).toEqual(err({ code: "door_not_installed" }));
    expect(stored).toBe(0);
  });

  it("stores the content once: a retry replays the outcome and stores nothing", async () => {
    await world.given(installed(FRONT));
    await world.when(() => openFrontNoting(), OPEN_FRONT, at(5_000));

    const again = await world.when(() => openFrontNoting(), OPEN_FRONT, at(6_000));

    expect(again.ok).toBe(true);
    expect(stored).toBe(1);
    expect(await world.query("SELECT note FROM notes")).toEqual([{ note: "after 2 events" }]);
  });

  it("keeps no event, no outcome and no content when storing the content throws", async () => {
    await world.given(installed(FRONT));
    const failing = openFrontNoting(async (tx, _command, context) => {
      await storeNote(tx, "half", context);
      throw new Error("The content could not be stored");
    });

    await expect(world.when(() => failing, OPEN_FRONT, at(5_000))).rejects.toThrow(/could not be stored/);

    expect(await world.log()).toHaveLength(1);
    expect(await world.query("SELECT * FROM command_outcomes")).toEqual([]);
    expect(await world.query("SELECT name FROM sqlite_schema WHERE name = 'notes'")).toEqual([]);
  });
});

describe("handle: a refusal's rows", () => {
  // A table that holds no fact of the log, as `send_limit_told` is for the send's refusals at a limit.
  async function keepRefusal(tx: StorageTransaction, code: string, context: CallContext): Promise<void> {
    await tx.exec("CREATE TABLE IF NOT EXISTS refusals (code TEXT NOT NULL, recorded_at INTEGER NOT NULL)", []);
    await tx.exec("INSERT INTO refusals (code, recorded_at) VALUES (?, ?)", [code, context.now]);
  }

  let written: number;
  beforeEach(() => {
    written = 0;
  });

  function openFrontKeeping(
    write: Handler<OpenDoor, DoorError>["writeRefusalIndexes"] = async (tx, { context, error }) => {
      written += 1;
      // The refusal's outcome is not stored yet: the rows are written before it, in the same transaction.
      const [row] = await tx.query("SELECT COUNT(*) AS outcomes FROM command_outcomes", []);
      await keepRefusal(tx, `${error.code} before ${String(row?.outcomes)} outcomes`, context);
    },
  ): Handler<OpenDoor, DoorError> {
    return { ...openDoor, writeRefusalIndexes: write };
  }

  it("writes the refusal's rows before its outcome, in the same transaction", async () => {
    const result = await world.when(() => openFrontKeeping(), OPEN_FRONT, at(5_000));

    expect(result).toEqual(err({ code: "door_not_installed" }));
    expect(await world.query("SELECT code, recorded_at FROM refusals")).toEqual([
      { code: "door_not_installed before 0 outcomes", recorded_at: 5_000 },
    ]);
    expect(written).toBe(1);
  });

  it("writes nothing for a decision that succeeds", async () => {
    await world.given(installed(FRONT));

    const result = await world.when(() => openFrontKeeping(), OPEN_FRONT, at(5_000));

    expect(result.ok).toBe(true);
    expect(written).toBe(0);
  });

  it("writes once: a retry replays the refusal and writes nothing", async () => {
    await world.when(() => openFrontKeeping(), OPEN_FRONT, at(5_000));

    const again = await world.when(() => openFrontKeeping(), OPEN_FRONT, at(6_000));

    expect(again).toEqual(err({ code: "door_not_installed" }));
    expect(written).toBe(1);
  });

  it("keeps no outcome and no row when writing the rows throws", async () => {
    const failing = openFrontKeeping(async (tx, { context }) => {
      await keepRefusal(tx, "half", context);
      throw new Error("The refusal's rows could not be written");
    });

    await expect(world.when(() => failing, OPEN_FRONT, at(5_000))).rejects.toThrow(/could not be written/);

    expect(await world.query("SELECT * FROM command_outcomes")).toEqual([]);
    expect(await world.query("SELECT name FROM sqlite_schema WHERE name = 'refusals'")).toEqual([]);
  });
});
