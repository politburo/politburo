import type { Handler } from "../handler/handler.ts";
import {
  type BindRole,
  RoleBindings,
  type RoleBindingsError,
  roleBindingsError,
  type UnbindRole,
} from "./role-bindings.ts";

// Thin: declare the topology's one bindings stream, load it and ask it to
// decide. Whether the person acting is an owner is the model's to judge, from
// its own state.

export const bindRole: Handler<BindRole, RoleBindingsError> = {
  name: "BindRole",
  error: roleBindingsError,
  streams: (command) => ({
    reads: [RoleBindings.stream(command.topology)],
    writes: [RoleBindings.stream(command.topology)],
  }),
  async decide(models, command, context) {
    const { model } = await models.load(RoleBindings, command.topology);
    return model.bind(command, context);
  },
};

export const unbindRole: Handler<UnbindRole, RoleBindingsError> = {
  name: "UnbindRole",
  error: roleBindingsError,
  streams: (command) => ({
    reads: [RoleBindings.stream(command.topology)],
    writes: [RoleBindings.stream(command.topology)],
  }),
  async decide(models, command, context) {
    const { model } = await models.load(RoleBindings, command.topology);
    return model.unbind(command, context);
  },
};
