#!/usr/bin/env node
// The smoke run: the minimum version end to end against a running Worker, over
// real HTTP with Node's `fetch`. Run it with Node directly, which strips the
// types; there is no build step:
//
//   POLITBURO_BASE_URL=https://politburo.example.org \
//   POLITBURO_WORKSPACE=smoke \
//   POLITBURO_OWNER_TOKEN=... \
//   node packages/host-cloudflare/tools/smoke/smoke.ts
//
// It applies a small topology, issues two enrolment codes, reports two
// sessions in, sees a receive with no mail held for the wait it asked, has
// the worker's listener wait and answers it with the lead's send, fetches the message, acks its receipt and its processing, reports a
// second session in for the lead's position and sees the first one told
// `session_replaced`. It also checks two things only the local runtime had
// shown before: that a request reaches its workspace's object at all (the
// first step, which is a fault if the object has no name), and that a held
// receive whose client goes away records no handover (a send after the
// disconnect leaves its delivery not handed over, and a receive from the same
// cursor then returns it once). Last, once those checks have passed, the
// worker acks both messages as done, so the run leaves no mail unread for a
// deployment with a webhook to tell a person of (#402); a run that stops part
// way says in its record that such a telling may follow from what it left.
//
// It prints a record to paste into a pull request: each step, its result, how
// long it took, and each answer's status and error code. It never prints a
// token, a code, the owner token or the base URL, which names a deployment.
// What the Worker tells the owner alone, such as a missing directory, goes to
// standard error and not into the record.
// It stops at the first step that fails, says which, and exits 1; it exits 2
// without a request when a setting is missing or malformed. Each run uses a
// new topology and new command ids, so it can run again in the same
// workspace. The owner's first request creates the workspace if it did not
// exist, and the workspace keeps the run's data: give it a workspace kept for
// smoke runs.
//
// The run's pauses are a second against a deployed Worker, and 6 seconds
// against one on this machine, as `pauseFor` chooses by the base URL (#540):
// a machine that also runs other work, as CI does, can stall a round trip
// well past what a deployment's network does. The run fails at its first
// receive when the round trip is more than half the pause, rather than trust
// the pauses. The receive hold limit (`RECEIVE_HOLD_LIMIT_MS`) must be three
// pauses or more, 3 seconds on a deployment: the run first asks a receive to
// wait two pauses, and its send comes a pause after the listener asks to wait.
//
// Node 22's `fetch` ignores the proxy that HTTPS_PROXY names. From a cloud
// session that reaches the internet only through such a proxy, every request
// fails with a connection error, and the run stops at its first step. Run it
// from a machine with direct access to the Worker.
import { idConstructor } from "@politburo/core";
import { refusedConnection } from "../settings/settings.ts";
import { pauseFor, runSmoke } from "./smoke-run.ts";

const NAMES = ["POLITBURO_BASE_URL", "POLITBURO_WORKSPACE", "POLITBURO_OWNER_TOKEN"] as const;

function print(line: string): void {
  process.stdout.write(`${line}\n`);
}

// What the Worker told the owner alone goes to standard error, so the record on standard output can be pasted as it is.
function tellOwner(line: string): void {
  process.stderr.write(`\nFor you alone, not part of the record: ${line}\n`);
}

function settings(): { readonly baseUrl: string; readonly workspace: string; readonly ownerToken: string } | string {
  const [baseUrl, workspace, ownerToken] = NAMES.map((name) => process.env[name] ?? "");
  const missing = NAMES.filter((name) => (process.env[name] ?? "") === "");
  if (missing.length > 0 || baseUrl === undefined || workspace === undefined || ownerToken === undefined) {
    return `Set ${missing.join(", ")}.`;
  }
  const refused = refusedConnection(baseUrl, ownerToken);
  if (refused !== undefined) return refused;
  if (!idConstructor("WorkspaceId")(workspace).ok) {
    return "POLITBURO_WORKSPACE is not a workspace id: 1 to 64 ASCII letters, digits, _ and -, starting with a letter or a digit.";
  }
  return { baseUrl, workspace, ownerToken };
}

const given = settings();
if (typeof given === "string") {
  print(`Smoke run not started: ${given}`);
  process.exitCode = 2;
} else {
  process.exitCode =
    (await runSmoke({ ...given, fetch, print, tellOwner, pauseMs: pauseFor(given.baseUrl) })) === "passed" ? 0 : 1;
}
