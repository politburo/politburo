#!/usr/bin/env node
// The host's release suite (#496) against a running Worker, over real HTTP
// with Node's `fetch`. Run it with Node directly, which strips the types:
//
//   POLITBURO_BASE_URL=https://politburo.example.org \
//   POLITBURO_OWNER_TOKEN=... \
//   node packages/host-cloudflare/tools/suite/suite.ts
//
// It runs the checks of what a team relies on side by side, each in a new
// workspace of its own named for the run: the smoke run whole; a session
// joining, listening, reading, acking and sending; a removed position's
// drain and handover; the minute's limit on sending; closing a workspace
// and opening it; a person's allowance, renewal and removal; and sessions on
// CLI 0.4.1, 0.12.0 and the newest, each installed from npm, joining,
// listening, reading, acking and sending. The host's readme says what each guards. The workspaces
// keep the run's data, so give it a deployment kept for such runs: a
// staging deployment, or one run on this machine. It closes one of its own
// workspaces and opens it again, and the people check's removal closes for
// good the two the person it added made, and asks every workspace the
// deployment noted to apply the removal, which in each makes the
// deployment's owner an owner of any topology whose owners can no longer
// sign in, such as the people an earlier run removed.
//
// It prints a record to paste into a pull request or a release's notes:
// each check's steps, their results and answers, then a summary. It never
// prints a token, a code, the owner token or the base URL. It exits 0 when
// every check passed, 1 when one failed, and 2 without a request when a
// setting is missing or malformed. The minute's limit waits until two to
// ten seconds into the server's clock minute and then for its next minute,
// so a run takes up to about two minutes. Run it only against a deployment
// with no chat webhook set, and never against production.
//
// CI runs the same suite in the Workers runtime, by `suite-run.test.ts`, with
// no secret. As the smoke run's, Node 22's `fetch` ignores HTTPS_PROXY: run it
// from a machine with direct access to the Worker.
import { refusedConnection } from "../settings/settings.ts";
import { npmClis } from "./clis.ts";
import { runSuite } from "./suite-run.ts";

const NAMES = ["POLITBURO_BASE_URL", "POLITBURO_OWNER_TOKEN"] as const;

function print(line: string): void {
  process.stdout.write(`${line}\n`);
}

// What the Worker told the owner alone goes to standard error, so the record on standard output can be pasted as it is.
function tellOwner(line: string): void {
  process.stderr.write(`\nFor you alone, not part of the record: ${line}\n`);
}

function settings(): { readonly baseUrl: string; readonly ownerToken: string } | string {
  const [baseUrl, ownerToken] = NAMES.map((name) => process.env[name] ?? "");
  const missing = NAMES.filter((name) => (process.env[name] ?? "") === "");
  if (missing.length > 0 || baseUrl === undefined || ownerToken === undefined) return `Set ${missing.join(", ")}.`;
  return refusedConnection(baseUrl, ownerToken) ?? { baseUrl, ownerToken };
}

const given = settings();
if (typeof given === "string") {
  print(`Release suite not started: ${given}`);
  process.exitCode = 2;
} else {
  const clis = npmClis();
  try {
    process.exitCode = (await runSuite({ ...given, fetch, print, tellOwner, clis })) === "passed" ? 0 : 1;
  } finally {
    clis.dispose();
  }
}
