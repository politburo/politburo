import type { DeclaredStreams, Handler } from "../../src/handler/handler.ts";
import {
  type CloseDoor,
  Door,
  type DoorError,
  type DoorId,
  doorError,
  type InstallDoor,
  type OpenDoor,
} from "./door.ts";

// Each handler is thin: it declares the one stream it reads and writes, loads
// the door and asks it to decide. The kernel appends what the door returns.

function theDoor(id: DoorId): DeclaredStreams {
  return { reads: [Door.stream(id)], writes: [Door.stream(id)] };
}

export const installDoor: Handler<InstallDoor, DoorError> = {
  name: "InstallDoor",
  error: doorError,
  streams: (command) => theDoor(command.doorId),
  async decide(models, command, context) {
    const { model: door } = await models.load(Door, command.doorId);
    return door.install(command, context);
  },
};

export const openDoor: Handler<OpenDoor, DoorError> = {
  name: "OpenDoor",
  error: doorError,
  streams: (command) => theDoor(command.doorId),
  async decide(models, command, context) {
    const { model: door } = await models.load(Door, command.doorId);
    return door.open(command, context);
  },
};

export const closeDoor: Handler<CloseDoor, DoorError> = {
  name: "CloseDoor",
  error: doorError,
  streams: (command) => theDoor(command.doorId),
  async decide(models, command, context) {
    const { model: door } = await models.load(Door, command.doorId);
    return door.close(command, context);
  },
};
