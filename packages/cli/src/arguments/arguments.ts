import { type ParseArgsConfig, parseArgs } from "node:util";
import { ok, type Result } from "@politburo/core";
import { type UsageError, usage } from "../configuration/configuration.ts";

// A command's options, read with Node's own parser. A command takes no
// positional arguments, and a usage error never repeats what was given: an
// argument may be a secret someone pasted where it does not belong, and
// what the CLI prints must never hold one.

/** The options every command that calls a server takes. */
export const SERVER_OPTIONS = {
  url: { type: "string" },
  workspace: { type: "string" },
  json: { type: "boolean" },
} as const;

type Options = NonNullable<ParseArgsConfig["options"]>;

/** The values of the options given, typed by Node's parser from the options' declared types. */
export type Values<O extends Options> = ReturnType<
  typeof parseArgs<{ options: O; strict: true; allowPositionals: false }>
>["values"];

export function parseOptions<const O extends Options>(
  args: readonly string[],
  options: O,
): Result<Values<O>, UsageError> {
  try {
    const { values } = parseArgs({ args: [...args], options, strict: true, allowPositionals: false } as const);
    return ok(values);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    // Only a plain long option's name is repeated: it cannot be a secret.
    const named = error instanceof Error ? /'(--[a-z][a-z-]*)(?: <value>)?'/.exec(error.message)?.[1] : undefined;
    switch (code) {
      case "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL":
        return usage("This command takes no arguments, and a secret is never given as one.");
      case "ERR_PARSE_ARGS_UNKNOWN_OPTION":
        return usage(named === undefined ? "An unknown option." : `An unknown option: ${named}.`);
      case "ERR_PARSE_ARGS_INVALID_OPTION_VALUE":
        return usage(
          named === undefined
            ? "An option is missing its value, or has one it does not take."
            : `${named} is missing its value, or has one it does not take.`,
        );
      default:
        throw error;
    }
  }
}
