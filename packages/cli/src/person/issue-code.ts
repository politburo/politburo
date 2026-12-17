import { type IssuedEnrolmentCodeAnswer, issuedEnrolmentCodeAnswer, positionId, Secret } from "@politburo/core";
import type { z } from "zod";
import { parseOptionsAndOne } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failCall, failUsage } from "../failure/failure.ts";
import type { Io } from "../io/io.ts";
import { visibleJson } from "../visible/visible.ts";
import { givenCommandId, openOwner, topologyFrom } from "./owner.ts";

// `politburo issue-code <position>`: issues an enrolment code for a position
// of a topology, and prints the code alone on standard output, so it can be
// piped or put into `POLITBURO_ENROLMENT_CODE` for the session that is to
// report in. It is the one secret the CLI prints, since handing it over is
// the command's purpose; its expiry goes to standard error.

const OPTIONS = {
  url: { type: "string" },
  workspace: { type: "string" },
  json: { type: "boolean" },
  topology: { type: "string" },
  "command-id": { type: "string" },
} as const;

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
export async function issueCode(io: Io, args: readonly string[]): Promise<ExitCode> {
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
  const line = json ? `${visibleJson({ ...code, code: code.code.reveal() })}\n` : `${code.code.reveal()}\n`;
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

/** An instant as ISO 8601, or as milliseconds for one past what a date can hold. */
export function when(milliseconds: number): string {
  const at = new Date(milliseconds);
  return Number.isNaN(at.getTime()) ? `${milliseconds} milliseconds after the epoch` : at.toISOString();
}
