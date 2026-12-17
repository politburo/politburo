import { type ReportedInAnswer, reportedInAnswer } from "@politburo/core";
import { parseOptions, SERVER_OPTIONS } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import { ENV, serverFrom, stateHome } from "../configuration/configuration.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failCall, failUsage } from "../failure/failure.ts";
import type { Io } from "../io/io.ts";
import { parseState, type SessionState, STATE_FORMAT, writeState } from "../state/state.ts";

// `politburo enrol`: redeems an enrolment code at report-in and keeps what
// the session needs for every later command. The code comes from the
// environment or standard input, never an argument, which other processes
// can read. A second enrol for the same position replaces its state.

/** What a person is told after a refusal report-in can give. */
const HINTS: Readonly<Record<string, string>> = {
  enrolment_code_invalid: "The code is not one this workspace issued. Check the server, the workspace and the code.",
  enrolment_code_used: "A code is used once. Ask an owner of the topology for a new one.",
  enrolment_code_expired: "The code has expired. Ask an owner of the topology for a new one.",
};

export async function enrol(io: Io, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptions(args, SERVER_OPTIONS);
  // `--json` is read from the arguments as given, so even a usage error is written as JSON when asked.
  const json = options.ok ? options.value.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const server = serverFrom({ env: io.env, url: options.value.url, workspace: options.value.workspace });
  if (!server.ok) return failUsage(io, { json, message: server.error.message });

  const given = io.env[ENV.enrolmentCode];
  const code = (given === undefined || given === "" ? await io.stdin() : given).trim();
  if (code === "") {
    return failUsage(io, {
      json,
      message: `No enrolment code: set ${ENV.enrolmentCode} or give the code on standard input.`,
    });
  }

  // One command id for this invocation, so a retry the server already handled returns the same binding.
  const result = await callRetrying(
    {
      server: server.value,
      operation: "report_in",
      body: { commandId: io.newCommandId(), code },
      credential: { kind: "none" },
      answer: reportedInAnswer,
    },
    io.sleep,
  );
  if (result.kind !== "ok") return failCall(io, { json, failure: result, hints: HINTS });
  const answer = result.value;

  // Each membership has its charter, naming the topology; report-in gives one today.
  const topology = answer.charters[0]?.topology;
  const state =
    topology === undefined
      ? undefined
      : parseState({
          format: STATE_FORMAT,
          server: server.value.base,
          workspace: server.value.workspace,
          topology,
          position: answer.position,
          key: answer.key,
          team: answer.team,
          role: answer.role,
          generation: answer.generation,
          sessionToken: answer.token,
          mailboxToken: answer.mailboxToken,
          cursor: answer.mail.next,
        } satisfies SessionState);
  if (state === undefined || !state.ok) {
    return failCall(io, {
      json,
      failure: {
        kind: "fault",
        reason: "the server's answer to report-in names no topology or position this CLI can keep",
      },
    });
  }
  const file = await writeState(stateHome({ env: io.env, home: io.home }), state.value);
  io.stdout(json ? `${JSON.stringify(withoutTokens(answer))}\n` : describe(answer, state.value, file));
  return EXIT.ok;
}

/** The whole answer, for a script, with neither token in it. */
function withoutTokens(answer: ReportedInAnswer): object {
  const { token: _session, mailboxToken, ...rest } = answer;
  return { ...rest, mailboxToken: { validUntil: mailboxToken.validUntil } };
}

// Lines an agent reads at the start of a session: who it is, its charter, and the mail waiting.
function describe(answer: ReportedInAnswer, state: SessionState, file: string): string {
  const waiting = answer.mail.notices.length;
  const mail =
    waiting === 0
      ? "No mail is waiting."
      : `${waiting} ${waiting === 1 ? "delivery is" : "deliveries are"} waiting${answer.mail.more ? ", and more after them" : ""}.`;
  return [
    `Enrolled as position ${answer.position} (${answer.key}): role ${answer.role} in team ${answer.team} of topology ${state.topology}, generation ${answer.generation}.`,
    "",
    ...answer.charters.map((charter) => charter.text),
    "",
    mail,
    `State kept in ${file}.`,
    "",
  ].join("\n");
}
