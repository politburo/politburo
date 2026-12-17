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
// sessions in, holds the worker's receive and answers it with the lead's
// send, fetches the message, acks its receipt and its processing, reports a
// second session in for the lead's position and sees the first one told
// `session_replaced`. It also checks two things only the local runtime had
// shown before: that a request reaches its workspace's object at all (the
// first step, which is a fault if the object has no name), and that a held
// receive whose client goes away records no handover (a send after the
// disconnect leaves its delivery not handed over, and a receive from the same
// cursor then returns it once).
//
// It prints a record to paste into a pull request: each step, its result, how
// long it took, and each answer's status and error code. It never prints a
// token, a code, the owner token or the base URL, which names a deployment.
// It stops at the first step that fails, says which, and exits 1; it exits 2
// without a request when a setting is missing or malformed. Each run uses a
// new topology and new command ids, so it can run again in the same
// workspace. The owner's first request creates the workspace if it did not
// exist, and the workspace keeps the run's data: give it a workspace kept for
// smoke runs.
//
// The deployment's receive hold limit (`RECEIVE_HOLD_LIMIT_MS`) must be 3
// seconds or more: the send comes a second after the receive asks to wait.
//
// Node 22's `fetch` ignores the proxy that HTTPS_PROXY names. From a cloud
// session that reaches the internet only through such a proxy, every request
// fails with a connection error, and the run stops at its first step. Run it
// from a machine with direct access to the Worker.
import { idConstructor } from "@politburo/core";
import { runSmoke } from "./smoke-run.ts";

const NAMES = ["POLITBURO_BASE_URL", "POLITBURO_WORKSPACE", "POLITBURO_OWNER_TOKEN"] as const;

function print(line: string): void {
  process.stdout.write(`${line}\n`);
}

function settings(): { readonly baseUrl: string; readonly workspace: string; readonly ownerToken: string } | string {
  const [baseUrl, workspace, ownerToken] = NAMES.map((name) => process.env[name] ?? "");
  const missing = NAMES.filter((name) => (process.env[name] ?? "") === "");
  if (missing.length > 0 || baseUrl === undefined || workspace === undefined || ownerToken === undefined) {
    return `Set ${missing.join(", ")}.`;
  }
  if (!URL.canParse(baseUrl) || !["http:", "https:"].includes(new URL(baseUrl).protocol)) {
    return "POLITBURO_BASE_URL is not an http or https URL.";
  }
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
  process.exitCode = (await runSmoke({ ...given, fetch, print })) === "passed" ? 0 : 1;
}
