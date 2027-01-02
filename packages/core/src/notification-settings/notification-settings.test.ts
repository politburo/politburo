import { expect, it } from "vitest";
import {
  type NotificationChoices,
  type NotificationPath,
  resolveNotificationSettings,
} from "./notification-settings.ts";

const defaults = { choice: "to-me", source: { kind: "default" } };
const teamNotifications = { choice: "off", source: { kind: "team", id: "shop", field: "notifications" } };
const teamPush = { choice: "all", source: { kind: "team", id: "shop", field: "push" } };
const workspaceNotifications = { choice: "to-me", source: { kind: "workspace", id: "site", field: "notifications" } };
const workspacePush = { choice: "all", source: { kind: "workspace", id: "site", field: "push" } };

function path(team: NotificationChoices): NotificationPath {
  return {
    position: { id: "position-id" },
    teams: [{ id: "shop", ...team }],
    topology: { id: "orders" },
    workspace: { id: "site", notifications: "to-me", push: "all" },
  };
}
function personal(sender: NotificationPath) {
  return resolveNotificationSettings({ kind: "personal", sender });
}

it.each([
  { team: { notifications: "off", push: "all" }, notifications: teamNotifications, push: teamPush },
  { team: { notifications: "off" }, notifications: teamNotifications, push: teamNotifications },
  { team: { push: "all" }, notifications: workspaceNotifications, push: teamPush },
  { team: {}, notifications: workspaceNotifications, push: workspacePush },
] as const)("resolves the two fields and their sources independently for $team", ({ team, notifications, push }) => {
  expect(personal(path(team))).toEqual({ notifications, push });
});

it("falls back independently beyond the workspace, including after each reset", () => {
  const branch = { ...path({}), teams: [], workspace: { id: "site" } };
  expect(personal(branch)).toEqual({ notifications: defaults, push: defaults });
  expect(personal({ ...branch, workspace: { id: "site", push: "all" } })).toEqual({
    notifications: defaults,
    push: workspacePush,
  });
  expect(personal({ ...branch, workspace: { id: "site", notifications: "to-me" } })).toEqual({
    notifications: workspaceNotifications,
    push: workspaceNotifications,
  });
});

it("follows the sender for personal mail and the receiver for mail between sessions", () => {
  const sender = {
    ...path({ notifications: "off" }),
    workspace: { id: "site", notifications: "all", push: "all" },
  } as const;
  const receiver = { ...sender, position: { id: "other" }, teams: [{ id: "desk", notifications: "all" }] } as const;
  expect(personal(sender)).toEqual({ notifications: teamNotifications, push: teamNotifications });
  const desk = { choice: "all", source: { kind: "team", id: "desk", field: "notifications" } };
  expect(resolveNotificationSettings({ kind: "between-sessions", sender, receiver })).toEqual({
    notifications: desk,
    push: desk,
  });
});

it("walks from position through nearest team and ancestors to topology before workspace", () => {
  const branch = {
    ...path({}),
    position: { id: "position-id", push: "off" },
    teams: [{ id: "shop" }, { id: "parent", notifications: "to-me" }, { id: "root", notifications: "off" }],
    topology: { id: "orders", notifications: "all" },
  } as const;
  expect(personal(branch)).toEqual({
    notifications: { choice: "to-me", source: { kind: "team", id: "parent", field: "notifications" } },
    push: { choice: "off", source: { kind: "position", id: "position-id", field: "push" } },
  });
  const topology = { choice: "all", source: { kind: "topology", id: "orders", field: "notifications" } };
  expect(personal({ ...branch, position: { id: "new-id" }, teams: [] })).toEqual({
    notifications: topology,
    push: topology,
  });
  const position = { choice: "off", source: { kind: "position", id: "position-id", field: "notifications" } };
  expect(personal({ ...branch, position: { id: "position-id", notifications: "off" } })).toEqual({
    notifications: position,
    push: position,
  });
});
