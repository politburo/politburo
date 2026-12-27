import { type Handler, sameCommandRetried } from "../handler/handler.ts";
import { parseEvent } from "../model/model.ts";
import { err, ok } from "../result/result.ts";
import {
  type BindRole,
  type ReassignError,
  type ReassignRole,
  RoleBindings,
  type RoleBindingsError,
  reassignError,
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
  async judgeRetry(models, command, earlier) {
    sameCommandRetried({ handler: "BindRole", command }, earlier, (event) => event.stream.id === command.topology);
    const { model } = await models.load(RoleBindings, command.topology);
    return model.holds(command.boundBy.id, "owner") ? ok(undefined) : err({ code: "role_binding_not_owner" });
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
  async judgeRetry(models, command, earlier) {
    sameCommandRetried({ handler: "UnbindRole", command }, earlier, (event) => event.stream.id === command.topology);
    // An owner may unbind their own role while another owner remains, and the command retried is then what took it
    // away: they held it when it was judged, and the stored answer is theirs.
    const ownRoleTaken = earlier.some((event) => {
      const unbound = parseEvent(RoleBindings, event);
      return (
        unbound.type === "RoleUnbound" &&
        unbound.payload.person === command.unboundBy.id &&
        unbound.payload.role === "owner"
      );
    });
    if (ownRoleTaken) return ok(undefined);
    const { model } = await models.load(RoleBindings, command.topology);
    return model.holds(command.unboundBy.id, "owner") ? ok(undefined) : err({ code: "role_binding_not_owner" });
  },
};

// The control plane's own takeover, issued once it judged who no longer
// counts, so no caller's standing is judged, on the first try or a retry.
export const reassignRole: Handler<ReassignRole, ReassignError> = {
  name: "ReassignRole",
  error: reassignError,
  streams: (command) => ({
    reads: [RoleBindings.stream(command.topology)],
    writes: [RoleBindings.stream(command.topology)],
  }),
  async decide(models, command, context) {
    const { model } = await models.load(RoleBindings, command.topology);
    return model.reassign(command, context);
  },
  async judgeRetry(_models, command, earlier) {
    sameCommandRetried({ handler: "ReassignRole", command }, earlier, (event) => event.stream.id === command.topology);
    return ok(undefined);
  },
};
