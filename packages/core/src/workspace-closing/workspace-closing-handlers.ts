import type { DeclaredStreams, Handler } from "../handler/handler.ts";
import { load } from "../model/model.ts";
import { writeWorkspaceClosed } from "./workspace-closed-index.ts";
import {
  type CloseWorkspace,
  type OpenWorkspaceAgain,
  WorkspaceClosing,
  type WorkspaceClosingError,
  workspaceClosingError,
} from "./workspace-closing.ts";

// Each handler is thin: it declares the workspace's one stream, loads it and
// asks it to decide, and writes the index of whether the workspace is closed
// in the command's transaction, from the stream as the command left it.
// The routes `close_workspace` and `open_workspace` call them, through
// `workspace-closing-operations.ts`, for the deployment owner's token alone.

const THE_WORKSPACE: DeclaredStreams = { reads: [WorkspaceClosing.stream()], writes: [WorkspaceClosing.stream()] };

export const closeWorkspace: Handler<CloseWorkspace, WorkspaceClosingError> = {
  name: "CloseWorkspace",
  error: workspaceClosingError,
  streams: () => THE_WORKSPACE,
  async decide(models, command, context) {
    const { model } = await models.load(WorkspaceClosing, WorkspaceClosing.id);
    return model.close(command, context);
  },
  async writeIndexes(tx) {
    const { model } = await load(tx, WorkspaceClosing, WorkspaceClosing.id);
    await writeWorkspaceClosed(tx, model.state);
  },
};

export const openWorkspaceAgain: Handler<OpenWorkspaceAgain, WorkspaceClosingError> = {
  name: "OpenWorkspaceAgain",
  error: workspaceClosingError,
  streams: () => THE_WORKSPACE,
  async decide(models, command, context) {
    const { model } = await models.load(WorkspaceClosing, WorkspaceClosing.id);
    return model.open(command, context);
  },
  async writeIndexes(tx) {
    const { model } = await load(tx, WorkspaceClosing, WorkspaceClosing.id);
    await writeWorkspaceClosed(tx, model.state);
  },
};
