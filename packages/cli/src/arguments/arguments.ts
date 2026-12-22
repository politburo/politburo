import { type ParseArgsConfig, parseArgs } from "node:util";
import { ok, type Result } from "@politburo/core";
import { type UsageError, usage } from "../configuration/configuration.ts";

// A command's options, read with Node's own parser. A command takes no
// positional arguments, or exactly one that names a thing, such as a
// delivery, and a usage error never repeats what was given: an argument may
// be a secret someone pasted where it does not belong, and what the CLI
// prints must never hold one.

/** The options every command that calls a server takes. */
export const SERVER_OPTIONS = {
  url: { type: "string" },
  workspace: { type: "string" },
  json: { type: "boolean" },
} as const;

/** A table of options, as Node's parser takes it. */
export type Options = NonNullable<ParseArgsConfig["options"]>;

/** The values of the options given, typed by Node's parser from the options' declared types. */
export type Values<O extends Options> = ReturnType<
  typeof parseArgs<{ options: O; strict: true; allowPositionals: true }>
>["values"];

const NO_ARGUMENTS = "This command takes no arguments, and a secret is never given as one.";

/** Reads a command's options; any positional argument is a usage error. */
export function parseOptions<const O extends Options>(
  args: readonly string[],
  options: O,
): Result<Values<O>, UsageError> {
  const parsed = parse(args, options);
  if (!parsed.ok) return parsed;
  return parsed.value.positionals.length === 0 ? ok(parsed.value.values) : usage(NO_ARGUMENTS);
}

/**
 * Reads a command's options and the one positional argument it takes,
 * described by `what` for the usage error, such as "a delivery id". None, or
 * more than one, is a usage error that repeats none of them.
 */
export function parseOptionsAndOne<const O extends Options>(given: {
  readonly args: readonly string[];
  readonly options: O;
  readonly what: string;
}): Result<{ readonly values: Values<O>; readonly argument: string }, UsageError> {
  const { args, options, what } = given;
  const parsed = parse(args, options);
  if (!parsed.ok) return parsed;
  const [argument, ...more] = parsed.value.positionals;
  if (argument === undefined || more.length > 0) {
    return usage(`This command takes one argument, ${what}, and a secret is never given as one.`);
  }
  return ok({ values: parsed.value.values, argument });
}

/**
 * Reads a command's options and the one positional argument it may take,
 * for a command whose options can stand in for it. More than one is a usage
 * error that repeats none of them.
 */
export function parseOptionsAndMaybeOne<const O extends Options>(given: {
  readonly args: readonly string[];
  readonly options: O;
  readonly what: string;
}): Result<{ readonly values: Values<O>; readonly argument: string | undefined }, UsageError> {
  const { args, options, what } = given;
  const parsed = parse(args, options);
  if (!parsed.ok) return parsed;
  const [argument, ...more] = parsed.value.positionals;
  if (more.length > 0) {
    return usage(`This command takes at most one argument, ${what}, and a secret is never given as one.`);
  }
  return ok({ values: parsed.value.values, argument });
}

function parse<const O extends Options>(
  args: readonly string[],
  options: O,
): Result<{ readonly values: Values<O>; readonly positionals: readonly string[] }, UsageError> {
  try {
    const { values, positionals } = parseArgs({
      args: [...args],
      options,
      strict: true,
      allowPositionals: true,
    } as const);
    return ok({ values, positionals });
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    // Only a plain long option's name is repeated: it cannot be a secret.
    const named = error instanceof Error ? /'(--[a-z][a-z-]*)(?: <value>)?'/.exec(error.message)?.[1] : undefined;
    switch (code) {
      case "ERR_PARSE_ARGS_UNKNOWN_OPTION":
        return usage(named === undefined ? "An unknown option." : `An unknown option: ${named}.`);
      case "ERR_PARSE_ARGS_INVALID_OPTION_VALUE":
        // A value given apart from its option that starts with a dash reads as another option to the parser.
        if (named !== undefined && error instanceof Error && error.message.includes("ambiguous")) {
          return usage(`${named} has a value that starts with '-': give it as ${named}=<value>.`);
        }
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
