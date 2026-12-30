import { type OperationName, roleBindingAnswer } from "@politburo/core";
import { type Options, parseOptions } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import type { ExitCode } from "../exit-code/exit-code.ts";
import { failCall, failUsage } from "../failure/failure.ts";
import type { PrintingIo } from "../io/io.ts";
import { printAnswer } from "../output/output.ts";
import { visibleJson, visibleLine } from "../visible/visible.ts";
import { openOwner, topologyFrom } from "./owner.ts";

// `politburo bind-role` and `unbind-role`: an owner of a topology binds a
// person to a role in it, or unbinds them. The person is named by their
// workspace user id, as the host's identity names them. Each run is one call
// under a new command id: a run whose answer was lost made its change, and
// running it again is refused as `role_binding_already_bound` or
// `role_binding_not_bound`, which says the change is already there, or, when
// the change took the owner role from the person running it, as
// `role_binding_not_owner`, since they are no longer an owner.

const OPTIONS = {
  url: { type: "string" },
  workspace: { type: "string" },
  json: { type: "boolean" },
  topology: { type: "string" },
  person: { type: "string" },
  role: { type: "string" },
} as const;

/** The options the command parses, which its help is made from. */
export const ROLE_OPTIONS: Options = OPTIONS;

/** Which of the two a run is: the route it calls, and the words its line uses. */
type Change = {
  readonly operation: OperationName & ("bind_role" | "unbind_role");
  readonly done: string;
  readonly relation: string;
  /** Whether the person holds the role once it is done, which a lost answer's `--json` line carries. */
  readonly bound: boolean;
  /** What running the command again does, which a lost answer's line says: it is refused, as nothing more is needed. */
  readonly again: string;
};

const BIND: Change = {
  operation: "bind_role",
  done: "Bound",
  relation: "to",
  bound: true,
  again: "Running bind-role again is refused, with 1, since the change is made.",
};
const UNBIND: Change = {
  operation: "unbind_role",
  done: "Unbound",
  relation: "from",
  bound: false,
  again: "Running unbind-role again is refused, with 1, since the change is made.",
};

export function bindRole(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  return changeRole(io, { args, change: BIND });
}

export function unbindRole(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  return changeRole(io, { args, change: UNBIND });
}

async function changeRole(
  io: PrintingIo,
  given: { readonly args: readonly string[]; readonly change: Change },
): Promise<ExitCode> {
  const { args, change } = given;
  const options = parseOptions(args, OPTIONS);
  const json = options.ok ? options.value.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const values = options.value;

  const topology = topologyFrom(io, values.topology);
  if (!topology.ok) return failUsage(io, { json, message: topology.error.message });
  // Any text: whether it is a person's id is the server's to judge.
  const person = values.person;
  if (person === undefined || person === "") {
    return failUsage(io, { json, message: "Name the person with --person <id>, their person id." });
  }
  const role = values.role ?? "owner";
  if (role !== "owner" && role !== "admin") return failUsage(io, { json, message: "--role is owner or admin." });
  const owner = await openOwner(io, values);
  if (!owner.ok) return failUsage(io, { json, message: owner.error.message });

  const result = await callRetrying(
    {
      server: owner.value.server,
      operation: change.operation,
      body: { commandId: io.newCommandId(), topology: topology.value, person, role },
      credential: owner.value.credential,
      answer: roleBindingAnswer,
    },
    io.sleep,
  );
  if (result.kind !== "ok") {
    const unsupported =
      role === "admin" &&
      result.kind === "refused" &&
      result.code === "request_invalid" &&
      Array.isArray(result.fields.path) &&
      result.fields.path[0] === "role";
    return failCall(io, {
      json,
      failure: result,
      caller: "person",
      ...(unsupported
        ? {
            sentences: {
              request_invalid:
                "This server has no admin role. This attempt stored nothing. Check whether an earlier attempt succeeded before trying again.",
            },
          }
        : {}),
    });
  }
  const binding = result.value;
  // The person's id is any text a caller gave, so it is shown with its control characters escaped.
  const sentence = `${change.done} ${visibleLine(binding.person)} ${change.relation} role ${visibleLine(binding.role)} in topology ${visibleLine(binding.topology)}.`;
  return printAnswer(io, {
    text: json ? `${visibleJson(binding)}\n` : `${sentence}\n`,
    json,
    taken: {
      said: `${sentence[0]?.toLowerCase() ?? ""}${sentence.slice(1)} ${change.again}`,
      fields: { person: binding.person, role: binding.role, topology: binding.topology, bound: change.bound },
    },
  });
}
