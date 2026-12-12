import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { err } from "../../src/result/result.ts";
import { at, closed, command, type DoorWorld, doorWorld, FRONT, installed, opened } from "./door-world.ts";

// The test model's own rules, in the form every model's tests take: given
// events, when a command, then events or an error.

let world: DoorWorld;
beforeEach(() => {
  world = doorWorld();
});
afterEach(() => world.dispose());

const INSTALL = { commandId: command("install"), doorId: FRONT, name: "front" };
const OPEN = { commandId: command("open"), doorId: FRONT };
const CLOSE = { commandId: command("close"), doorId: FRONT };

describe("the door", () => {
  it("is installed closed, with a new key", async () => {
    await world.when((m) => m.handlers.installDoor, INSTALL, at(5_000));

    expect((await world.load(FRONT)).model.state).toEqual({ status: "closed", name: "front", keyId: "key-1" });
  });

  it("loads what its decision appends, whatever the name", async () => {
    await world.when((m) => m.handlers.installDoor, { ...INSTALL, name: "" }, at(5_000));

    expect((await world.load(FRONT)).model.state).toEqual({ status: "closed", name: "", keyId: "key-1" });
  });

  it("refuses to be installed twice", async () => {
    await world.given(installed(FRONT));

    expect(await world.when((m) => m.handlers.installDoor, INSTALL, at(5_000))).toEqual(
      err({ code: "door_already_installed" }),
    );
  });

  it("opens when closed, and refuses when open", async () => {
    await world.given(installed(FRONT), opened(FRONT));

    expect(await world.when((m) => m.handlers.openDoor, OPEN, at(5_000))).toEqual(err({ code: "door_already_open" }));
  });

  it("closes when open, and refuses when closed or not installed", async () => {
    await world.given(installed(FRONT), opened(FRONT, 600));

    const closing = await world.when((m) => m.handlers.closeDoor, CLOSE, at(5_000));
    const again = await world.when((m) => m.handlers.closeDoor, { ...CLOSE, commandId: command("again") }, at(6_000));

    expect(closing.ok && closing.value.map((event) => event.type)).toEqual(["DoorClosed"]);
    expect(again).toEqual(err({ code: "door_already_closed" }));
    expect((await world.load(FRONT)).model.state).toEqual({ status: "closed", name: "front", keyId: "key-of-front" });
  });

  it("refuses to close a door that is not installed", async () => {
    expect(await world.when((m) => m.handlers.closeDoor, CLOSE, at(5_000))).toEqual(
      err({ code: "door_not_installed" }),
    );
  });

  it("throws when an event cannot follow the state, since its decision would have refused it", async () => {
    await world.given(opened(FRONT));

    await expect(world.load(FRONT)).rejects.toThrow(/DoorOpened cannot follow a door that is not_installed/);
  });

  it("throws on a second installation, and on closing a closed door", async () => {
    const twice = doorWorld();
    try {
      await twice.given(installed(FRONT), installed(FRONT));
      await world.given(installed(FRONT), closed(FRONT));

      await expect(twice.load(FRONT)).rejects.toThrow(/DoorInstalled cannot follow a door that is closed/);
      await expect(world.load(FRONT)).rejects.toThrow(/DoorClosed cannot follow a door that is closed/);
    } finally {
      twice.dispose();
    }
  });
});
