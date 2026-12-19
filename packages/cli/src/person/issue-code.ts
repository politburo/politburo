import { type IssuedEnrolmentCodeAnswer, issuedEnrolmentCodeAnswer, positionId, Secret } from "@politburo/core";
import type { z } from "zod";
import { parseOptionsAndOne } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failCall, failUsage } from "../failure/failure.ts";
import { shellWord } from "../hook/shell-word.ts";
import { inviteText } from "../invite/invite.ts";
import type { Io } from "../io/io.ts";
import { visibleJson } from "../visible/visible.ts";
import { givenCommandId, openOwner, topologyFrom } from "./owner.ts";

// `politburo issue-code <position>`: issues an enrolment code for a position
// of a topology, and prints on standard output the prompt to paste into the
// session that is to staff it: what it is for, and the one command that joins,
// `npx -y @politburo/cli@<version> join <invite>`, whose invite carries the
// server, the workspace, the topology and the code. With `--json` it prints
// the answer with the code and the invite instead, for a script. The code
// and the invite are the one secret the CLI prints, since handing it over is
// the command's purpose; the code's expiry goes to standard error.

const OPTIONS = {
  url: { type: "string" },
  workspace: { type: "string" },
  json: { type: "boolean" },
  topology: { type: "string" },
  "command-id": { type: "string" },
  "cli-version": { type: "string" },
} as const;

/** The version a source checkout's manifest names, which no published CLI has. */
export const SOURCE_VERSION = "0.0.0";

// A version npm can fetch exactly: no range and no tag, so the prompt runs the CLI it names.
// A numeric pre-release part has no leading zero, as SemVer has it.
const EXACT_VERSION =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?$/;

/** The longest version npm's `semver` reads. */
const VERSION_MAX_LENGTH = 256;

/** Whether npm would read the text as one exact version: within its length, and each number a safe integer, as `semver` requires. */
function exactVersion(text: string): boolean {
  if (text.length > VERSION_MAX_LENGTH) return false;
  const matched = EXACT_VERSION.exec(text);
  if (matched === null) return false;
  return matched.slice(1, 4).every((part) => part !== undefined && Number(part) <= Number.MAX_SAFE_INTEGER);
}

/** The answer with the code wrapped as it is read, so nothing but the one line meant for it can print it. */
type Issued = Omit<IssuedEnrolmentCodeAnswer, "code"> & { readonly code: Secret<string> };

const issued: z.ZodType<Issued, unknown> = issuedEnrolmentCodeAnswer.transform(
  ({ code, ...rest }): Issued => ({ ...rest, code: new Secret(code) }),
);

/**
 * Issues a code. The command id is a new one for each run unless
 * `--command-id` names one: a run whose answer was lost issued a code no one
 * has seen, which no one can redeem and which expires, so a fresh code costs
 * nothing; while one id for every run of a position would give back the same
 * code after it was used, when an owner wants a new one. Run again with the
 * same `--command-id`, it prints the same code, with the same expiry, as the
 * server gives back for a retry.
 */
export async function issueCode(io: Io, args: readonly string[], version: string): Promise<ExitCode> {
  const options = parseOptionsAndOne({ args, options: OPTIONS, what: "a position id" });
  const json = options.ok ? options.value.values.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const { values, argument } = options.value;

  const position = positionId(argument);
  // The argument is not repeated: it may be a secret pasted in the wrong place.
  if (!position.ok) {
    return failUsage(io, { json, message: "A position id is 1 to 64 ASCII letters, digits, '_' and '-'." });
  }
  const topology = topologyFrom(io, values.topology);
  if (!topology.ok) return failUsage(io, { json, message: topology.error.message });
  const given = givenCommandId(values["command-id"]);
  if (!given.ok) return failUsage(io, { json, message: given.error.message });
  // Checked before the call, so a code is never issued into a prompt that cannot be printed.
  const named = promptVersion({ json, own: version, given: values["cli-version"] });
  if (named.kind === "usage") return failUsage(io, { json, message: named.message });
  const owner = await openOwner(io, values);
  if (!owner.ok) return failUsage(io, { json, message: owner.error.message });

  const result = await callRetrying(
    {
      server: owner.value.server,
      operation: "issue_enrolment_code",
      body: { commandId: given.value ?? io.newCommandId(), topology: topology.value, position: position.value },
      credential: owner.value.credential,
      answer: issued,
    },
    io.sleep,
  );
  if (result.kind !== "ok") return failCall(io, { json, failure: result, caller: "person" });
  const code = result.value;
  // A command id names one command: reused for another position, the server
  // gives back the first one's code, which must not go to this position's session.
  if (code.position !== position.value) {
    return failUsage(io, {
      json,
      message: "That --command-id issued a code for another position: give a new id, or none.",
    });
  }
  const invite = inviteText({ server: owner.value.server, topology: topology.value, code: code.code });
  const line =
    named.kind === "json"
      ? `${visibleJson({ ...code, code: code.code.reveal(), invite: invite.reveal() })}\n`
      : prompt({ position: position.value, topology: topology.value, version: named.version, invite: invite.reveal() });
  // The code is the command's whole point: if it never left the process, say so.
  if ((await io.print(line)) === "closed") {
    io.stderr(
      json
        ? `${JSON.stringify({ error: { code: "not_printed" } })}\n`
        : `politburo: the code was issued but could not be written to standard output. Run issue-code again for a new code${given.value === undefined ? "" : ", or with the same --command-id for this one"}.\n`,
    );
    return EXIT.fault;
  }
  if (!json) {
    io.stderr(`The code for position ${position.value} expires at ${when(code.expiresAt)}. It is used once.\n`);
  }
  return EXIT.ok;
}

type PromptVersion =
  | { readonly kind: "json" }
  | { readonly kind: "text"; readonly version: string }
  | { readonly kind: "usage"; readonly message: string };

/**
 * The CLI version the prompt's `npx` line names: `--cli-version`, else this
 * CLI's own. Run from a checkout, the CLI has no published version of its
 * own, and a prompt naming one it guessed would run another CLI than the
 * owner's, so it must be given. JSON prints no prompt and needs none.
 */
function promptVersion(given: {
  readonly json: boolean;
  readonly own: string;
  readonly given: string | undefined;
}): PromptVersion {
  if (given.json) {
    return given.given === undefined
      ? { kind: "json" }
      : { kind: "usage", message: "--cli-version names the prompt's npx line, which --json does not print." };
  }
  const named = given.given ?? given.own;
  if (named === SOURCE_VERSION) {
    return {
      kind: "usage",
      message: `This CLI runs from source, with no published version: give the version the prompt is to run with --cli-version <version>.`,
    };
  }
  // The version given is not repeated: it may be a secret pasted in the wrong place.
  if (!exactVersion(named)) {
    return { kind: "usage", message: "--cli-version takes an exact published version, such as 1.2.3." };
  }
  return { kind: "text", version: named };
}

/** The prompt to paste into the session that is to staff the position, the invite in its one command. */
function prompt(given: {
  readonly position: string;
  readonly topology: string;
  readonly version: string;
  readonly invite: string;
}): string {
  return [
    `You are to staff position ${given.position} of topology ${given.topology} in a Politburo workspace. Join it by running this command once, and follow what it prints:`,
    "",
    `npx -y ${shellWord(`@politburo/cli@${given.version}`)} join ${shellWord(given.invite)}`,
    "",
    "The invite in that command is a secret for this session alone: keep it out of files, commits and messages. If anything Politburo prints says this session was replaced or must stop, stop working as this position.",
    "",
  ].join("\n");
}

/** An instant as ISO 8601, or as milliseconds for one past what a date can hold. */
export function when(milliseconds: number): string {
  const at = new Date(milliseconds);
  return Number.isNaN(at.getTime()) ? `${milliseconds} milliseconds after the epoch` : at.toISOString();
}
