import {
  addedPersonAnswer,
  allowanceAnswer,
  appliedTopologyAnswer,
  CHARTER_HEADER,
  CHARTER_READS,
  DRAIN_HEADER,
  DRAIN_READS,
  DRAIN_TOLD,
  fetchedAnswer,
  handedOverAnswer,
  issuedEnrolmentCodeAnswer,
  listedPeopleAnswer,
  listedPositionsAnswer,
  listedReturnsAnswer,
  listedSentAnswer,
  RETURNS_HEADER,
  RETURNS_READS,
  type RemovalAnswer,
  type ReportedInAnswer,
  receivedAnswer,
  removalAnswer,
  renewedPersonAnswer,
  reportedInAnswer,
  roleBindingAnswer,
  sentAnswer,
  workspaceClosedAnswer,
  workspaceOpenedAnswer,
} from "@politburo/core";
import {
  type Answer,
  check,
  describe,
  errorCode,
  fieldOf,
  NotJson,
  reasonOf,
  resultOf,
  StepFailed,
  stopOf,
  withoutHost,
} from "../answers/answers.ts";
import { LONGEST_RESTART_MS } from "../local-server/restart.ts";
import { runSmoke, type SmokeFetch } from "../smoke/smoke-run.ts";

// The host's release suite (#496): checks of what a team relies on, made
// against a running Worker over its HTTP routes, each in a workspace of its
// own that the run makes, so a run can be made again on the same server and
// no check reads another's mail. Written with web-standard APIs alone, as the
// smoke run is, so `suite.ts` runs it from Node over real HTTP and a test runs
// it in the Workers runtime through the Worker's own `fetch`, with no secret.
// See `suite.ts` for how to run it, and the host's readme for what each check
// guards.

/**
 * The pause between requests that must not overlap, as the smoke run's: a
 * hold is taken within it. A run whose server answers more slowly, as a new
 * one on the platform does, passes a longer one as {@link SuiteSettings.pauseMs}.
 */
export const PAUSE_MS = 1_000;
/** The wait a listener asks for: longer than any pause, and capped by the deployment's own limit. */
const LISTEN_WAIT_MS = 30_000;
/**
 * How long after a send's answer a waiting listener may be answered, when
 * the run gives no {@link SuiteSettings.wakeBoundMs}. A send wakes the hold
 * at once; a listener that missed it is still answered, by the hold's last
 * look at its end, so a bound tells a wake from no wake only where the hold
 * lasts past it: {@link holdsPastTheWake} checks that it lasts the time
 * {@link holdNeedMs} gives for the bound, so the bound may be any length and
 * a longer one asks a longer hold.
 */
export const WAKE_BOUND_MS = 1_000;
/** How many messages the update check leaves unread across the update. */
const UPDATE_UNREAD = 3;
/**
 * How long a listener may take to make its first ask for mail, as the
 * server records it, CLI 0.4.1's start under Node included, before a check
 * takes it as one that never started waiting. A send to a listener that has
 * not asked is found waiting by its first ask, so a wake check would pass
 * with no wake (#514), and an update under a listener not yet asking would
 * pass without testing that a listener keeps waiting across it (#515).
 */
const LISTEN_ASK_BOUND_MS = 10_000;
/** How often the owner's list is read while a check waits for its listener's ask. */
const LISTEN_ASK_POLL_MS = 250;
/**
 * How far past the wake's bound a listener's hold must last, from the send,
 * before a check takes a quick answer as a wake. A hold that ends unwoken has
 * a last look, which finds a message sent just before as quickly as a wake
 * would, so a hold ending within the bound of the send passes with no wake
 * (#514): a deployment with a short hold limit, or a CLI asking a short wait.
 * The checks catch the first and not the second, as the older-CLIs check
 * times the lead's hold, with the suite's own wait; no CLI it runs asks a
 * wait that short.
 */
const HOLD_MARGIN_MS = 1_000;
/** How often the clean-up of an add that had no answer tries, a pause apart, so a server's restart does not leave the person active. */
const CLEAN_UP_TRIES = 4;
/**
 * The longest the CLI's listener waits between asks after a failure, as
 * `BACKOFF_MAX` in the CLI's `mail/listen.ts` has it: it asks again at one
 * second, then two, four and so on up to this.
 */
const CLI_BACKOFF_MAX_MS = 60_000;
/**
 * How long a message sent after an update may wait before the listener that
 * waited across it names it, beyond what its backoff explains. A server away
 * for some seconds is asked again within about as many seconds of answering,
 * and never later than {@link CLI_BACKOFF_MAX_MS}, so the bound grows with
 * the update up to that and no further: a slow runner's update fails no
 * release that has nothing wrong, and a listener slower than its backoff
 * explains fails.
 */
const UPDATE_WAIT_BOUND_MS = 20_000;
/** How long the update check's listener is allowed for the steps between its parts, past their own waits. */
const UPDATE_STEPS_MS = 10_000;

/** The longest a message sent after an update of `updateMs` may wait for the listener, as {@link namedWithinBound} judges. */
export function updateWaitBoundMs(updateMs: number): number {
  return UPDATE_WAIT_BOUND_MS + Math.min(updateMs, CLI_BACKOFF_MAX_MS);
}

/** Whether a message that waited `waitedMs` after an update of `updateMs` was named within the update check's bound. */
export function namedWithinBound({
  waitedMs,
  updateMs,
}: {
  readonly waitedMs: number;
  readonly updateMs: number;
}): boolean {
  return waitedMs <= updateWaitBoundMs(updateMs);
}

/**
 * How long the update check's listener is given in all, from its start to
 * the mail after the update, made of its parts (#515): its first ask, the
 * longest update the run allows, the wait the bound allows the mail after an
 * update that long, and the steps between. So a sound release whose update
 * takes as long as the run allows is named before this ends it.
 */
export function updateListenMs(longestUpdateMs: number): number {
  return LISTEN_ASK_BOUND_MS + longestUpdateMs + updateWaitBoundMs(longestUpdateMs) + UPDATE_STEPS_MS;
}
/** {@link updateListenMs} for a run that serves its own server, whose update is at most {@link LONGEST_RESTART_MS}: the old server's end and the new one's start. */
export const UPDATE_LISTEN_MS: number = updateListenMs(LONGEST_RESTART_MS);
/**
 * Where in the server's clock minute the limit's burst may start. The limit
 * counts the server's clock minute, not the last sixty seconds, so a burst
 * that crosses into the next minute passes whole with nothing wrong, as the
 * owners found. The minute is read from the server's `Date` header, to the
 * second, so the window starts two seconds in; started by ten seconds,
 * thirty sends side by side end inside the minute even where each answer
 * takes some seconds.
 */
const BURST_START_EARLIEST_MS = 2_000;
const BURST_START_LATEST_MS = 10_000;
/** How long the send after the refusal waits between tries while the server's minute has not yet turned. */
const NEXT_MINUTE_RETRY_MS = 1_000;
/** How many tries the send after the refusal makes, past the time the refusal names, before the check fails. */
const NEXT_MINUTE_TRIES = 10;
const MINUTE_MS = 60_000;
/**
 * The minute's limit: deliveries from one sender to positions in a clock
 * minute, which no topology changes. Written here and not read from the core,
 * so the check holds the deployment to the number its users are told.
 */
const MINUTE_BOUND = 30;

/**
 * How long to wait, from `into` milliseconds into the server's clock minute,
 * for the limit's burst to start inside its window: none inside it, to the
 * window's start before it, and to the next minute's window after it.
 */
export function burstWait(into: number): number {
  if (into < BURST_START_EARLIEST_MS) return BURST_START_EARLIEST_MS - into;
  if (into > BURST_START_LATEST_MS) return MINUTE_MS - into + BURST_START_EARLIEST_MS;
  return 0;
}

/**
 * The server's time by its answer's `Date` header, to the second, or this
 * machine's clock where it sends none. Cloudflare's edge sends one.
 */
function serverTime(answer: Answer, clock: () => number): number {
  const date = answer.headers.get("date");
  const at = date === null ? Number.NaN : Date.parse(date);
  return Number.isNaN(at) ? clock() : at;
}

/** The checks, in the order the record gives them. */
export const CHECKS = ["smoke", "session", "drain", "limit", "close", "people", "older"] as const;

/**
 * The oldest CLIs a session may still be running, each with its flag for the
 * ack that it is done with a message: 0.4.1, the oldest the host keeps
 * working (the owners' ruling of 28 Dec 2026), and 0.12.0, one from between
 * it and the newest that takes `--done`, which 0.10.0 was the first to. The
 * newest is asked of npm at run time, so it is never stale.
 */
export const OLDER_CLIS = [
  { version: "0.4.1", done: "--finished" },
  { version: "0.12.0", done: "--done" },
] as const;

/** One run of an installed CLI: its exit code and what it printed, standard output and error together. */
export type CliRun = (
  args: readonly string[],
  options: { readonly input?: string; readonly signal?: AbortSignal },
) => Promise<{ readonly code: number; readonly out: string }>;

/** How the older-sessions check gets its CLIs: the newest version's number, and an install of a version with its own home. */
export type Clis = {
  readonly newest: () => Promise<string>;
  readonly install: (version: string) => Promise<CliRun>;
};

export type CheckName = (typeof CHECKS)[number];

/**
 * The update check (#501), apart from {@link CHECKS} and run only when asked
 * for by name: it needs a server the run can update in place, which a run
 * that serves its own server has, or one that deployed its own on the
 * platform (#502), never one against a deployment it did not make.
 */
export const UPDATE_CHECK = "update";

/** A check the suite can run: one of {@link CHECKS}, or the update check. */
export type RunName = CheckName | typeof UPDATE_CHECK;

const EVERY_CHECK: readonly RunName[] = [...CHECKS, UPDATE_CHECK];

/**
 * Puts the new package in place of the server's, on the same storage and at
 * the same address, resolving once the server answers as the new package:
 * a run that serves its own server ends it and serves the new one, and the
 * platform run deploys the new package over its own. It throws, with a
 * reason that names no credential, when it cannot.
 */
export type Update = () => Promise<void>;

export type SuiteSettings = {
  readonly fetch: SmokeFetch;
  /** The Worker's origin: requests go to `<origin>/w/<workspace>/v1/<operation>`, and any path it has is ignored. */
  readonly baseUrl: string;
  /** The deployment owner's token: the suite makes its own workspaces and closes one. */
  readonly ownerToken: string;
  /** Prints one line of the record. */
  readonly print: (line: string) => void;
  /** Prints a line for the owner alone, apart from the record, as the smoke run's `tellOwner`. */
  readonly tellOwner: (line: string) => void;
  /** The pause between requests that must not overlap; {@link PAUSE_MS} when absent. Tests shorten it. */
  readonly pauseMs?: number;
  /**
   * How long after a send's answer a waiting listener may be answered and
   * the send still be taken to have woken it; {@link WAKE_BOUND_MS} when
   * absent. A longer bound asks a longer hold of the deployment, past it by
   * {@link HOLD_MARGIN_MS}, so it never lets a hold's end pass for a wake.
   */
  readonly wakeBoundMs?: number;
  /**
   * This machine's clock in milliseconds since the epoch, `Date.now` when
   * absent: the limit check measures with it, from the server's time.
   */
  readonly clock?: () => number;
  /**
   * How the limit check waits for a time of the server's clock minute, a
   * timer when absent. Tests move a fake clock that the Worker reads too,
   * so no test waits a real minute.
   */
  readonly minuteWait?: (milliseconds: number) => Promise<void>;
  /**
   * The clock the smoke run measures with, passed to it as its `now`;
   * `performance.now` when absent. Tests set it, as the smoke run's own do,
   * so no test of the run hangs on the runner's speed.
   */
  readonly now?: () => number;
  /** The checks to run; every one of {@link CHECKS} when absent, never the update check. Tests run one at a time. */
  readonly checks?: readonly RunName[];
  /** The CLIs the older-sessions and update checks run; without them those checks fail at their first step. */
  readonly clis?: Clis;
  /** How the update check updates the server; without it that check fails at its first step. */
  readonly update?: Update;
  /** The longest the update may take, which the update check's listener is given beside its steps; {@link LONGEST_RESTART_MS} when absent. */
  readonly longestUpdateMs?: number;
};

/** Whether every check passed. The record says which step of which check failed, and why. */
export type SuiteOutcome = "passed" | "failed";

/** What a check's steps can do: a step of the record, a request, a pause and the minute's clock. */
type Steps = {
  readonly workspace: string;
  readonly topology: string;
  /** A command id the run has not used before, named for the check's record. */
  readonly id: (name: string) => string;
  readonly step: <T>(name: string, work: () => Promise<T>) => Promise<T>;
  readonly post: (authorization: string | undefined, sent: Sent) => Promise<Answer>;
  readonly pause: () => Promise<void>;
  /** {@link SuiteSettings.wakeBoundMs}, or its default. */
  readonly wakeBoundMs: number;
  readonly sleep: (milliseconds: number) => Promise<void>;
  /** The wait for a time of the server's clock minute, as {@link SuiteSettings.minuteWait}. */
  readonly minuteWait: (milliseconds: number) => Promise<void>;
  readonly clock: () => number;
  /** The base URL's origin, as an invite names the server. */
  readonly origin: string;
  readonly clis: Clis | undefined;
  readonly update: Update | undefined;
  /** {@link updateListenMs} for the run's longest update. */
  readonly updateListenMs: number;
};

type Sent = {
  readonly operation: string;
  /**
   * Where the request goes: the check's own workspace when absent, another
   * workspace by name, or the deployment's routes, `/d/v1/<operation>`.
   */
  readonly at?: "deployment" | { readonly workspace: string };
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
};

/** A check's record: its lines, and whether every step passed. */
type Ran = {
  readonly name: RunName;
  readonly lines: readonly string[];
  readonly passed: boolean;
  readonly took: number;
};

/** Unwinds a check after a failed step's row and reason are printed. */
class CheckStopped extends Error {}

const TITLES: { readonly [Name in RunName]: string } = {
  smoke: "The smoke run, whole",
  session: "A session joins, listens, reads, acks and sends",
  drain: "A removed position drains and hands over",
  limit: "The minute's limit on sending",
  close: "Closing a workspace and opening it",
  people: "A person's allowance, renewal and removal",
  older: "Sessions on older CLIs join, listen, read, ack and send",
  update: "A server updated in place keeps its mail and its listeners",
};

/**
 * Runs the suite against the Worker at `baseUrl` as its deployment owner,
 * printing a record of each check, with each step's row, and a summary.
 * The checks run side by side, each in its own new workspace, and the record
 * gives them in {@link CHECKS}' order. A check stops at its first failed step;
 * the others run on. Never prints a token, a code, the owner token or the
 * base URL.
 */
export async function runSuite(settings: SuiteSettings): Promise<SuiteOutcome> {
  const { print } = settings;
  const base = new URL(settings.baseUrl);
  const run = `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
  const asked = settings.checks;
  const chosen: readonly RunName[] = asked === undefined ? CHECKS : EVERY_CHECK.filter((name) => asked.includes(name));
  // The update check ends the server the others would be using side by side, so it runs alone.
  if (chosen.includes(UPDATE_CHECK) && chosen.length > 1) {
    throw new Error("The update check runs alone: it ends the server the other checks are using.");
  }

  print("## Release suite");
  print("");
  print(`Run ${run}, started ${new Date().toISOString()}, ${chosen.length} checks, each in a new workspace.`);

  const told = new Set<string>();
  const ran = await Promise.all(
    chosen.map((name) => runCheck({ name, run, base, settings, tellOwner: (line) => told.add(line) })),
  );

  for (const { name, lines } of ran) {
    print("");
    print(`### ${TITLES[name]}`);
    print("");
    for (const line of lines) print(line);
  }
  print("");
  print("### Summary");
  print("");
  print("| Check | Result | Took |");
  print("| --- | --- | --- |");
  for (const { name, passed, took } of ran) {
    print(`| ${TITLES[name]} | ${passed ? "pass" : "FAIL"} | ${Math.round(took / 1000)} s |`);
  }
  const failed = ran.filter((each) => !each.passed).length;
  print("");
  print(failed === 0 ? `All ${ran.length} checks passed.` : `${failed} of ${ran.length} checks failed.`);
  print("");
  print(
    `Each check's workspace, named suite-${run}-<check>, now holds this run's test data on this deployment, in a topology named team-${run}, or for the smoke run the one its own record names.`,
  );
  if (chosen.includes("people")) {
    print(
      `The people check also leaves data in suite-${run}-people-2 and suite-${run}-people-admin where created, and the person it added stays listed as removed, unless its record says the removal failed.`,
    );
  }
  // After the record's last line, as the smoke run does, so the record can be selected without it.
  for (const line of told) settings.tellOwner(line);
  return failed === 0 ? "passed" : "failed";
}

async function runCheck({
  name,
  run,
  base,
  settings,
  tellOwner,
}: {
  readonly name: RunName;
  readonly run: string;
  readonly base: URL;
  readonly settings: SuiteSettings;
  readonly tellOwner: (line: string) => void;
}): Promise<Ran> {
  const lines: string[] = [];
  const started = performance.now();
  const workspace = `suite-${run}-${name}`;
  const pauseMs = settings.pauseMs ?? PAUSE_MS;
  const sleep = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));
  if (name === "smoke") {
    const outcome = await runSmoke({
      fetch: settings.fetch,
      baseUrl: base.origin,
      workspace,
      ownerToken: settings.ownerToken,
      print: (line) => lines.push(line),
      tellOwner,
      pauseMs,
      ...(settings.now === undefined ? {} : { now: settings.now }),
    });
    return { name, lines, passed: outcome === "passed", took: performance.now() - started };
  }

  const answers: string[] = [];
  // Held to the check's end, so a step a failed check still runs, such as its clean-up, keeps its row in the table.
  const failures: string[] = [];
  let count = 0;
  const post = async (authorization: string | undefined, sent: Sent): Promise<Answer> => {
    const path =
      sent.at === "deployment" ? "d" : `w/${encodeURIComponent(sent.at === undefined ? workspace : sent.at.workspace)}`;
    const response = await settings.fetch(`${base.origin}/${path}/v1/${sent.operation}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...sent.headers,
        ...(authorization === undefined ? {} : { authorization }),
      },
      body: JSON.stringify(sent.body),
      // The Worker never redirects, and following one would resend a code or a token elsewhere.
      redirect: "manual",
      ...(sent.signal === undefined ? {} : { signal: sent.signal }),
    });
    const text = await response.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      answers.push(`${response.status} (not JSON)`);
      throw new NotJson(sent.operation, response.status);
    }
    const answer = { status: response.status, body, headers: response.headers };
    answers.push(describe(answer));
    return answer;
  };
  const step = async <T>(stepName: string, work: () => Promise<T>): Promise<T> => {
    count += 1;
    answers.length = 0;
    const at = performance.now();
    const row = (result: string): string =>
      `| ${count} | ${stepName} | ${result} | ${Math.round(performance.now() - at)} ms | ${summarise(answers)} |`;
    try {
      const value = await work();
      lines.push(row("pass"));
      return value;
    } catch (error) {
      lines.push(row("FAIL"));
      failures.push(`Failed at step ${count}, "${stepName}": ${withoutHost(reasonOf(error), base)}.`);
      throw new CheckStopped();
    }
  };
  let ids = 0;
  const steps: Steps = {
    workspace,
    topology: `team-${run}`,
    id: (what) => {
      ids += 1;
      return `${run}-${ids}-${what}`;
    },
    step,
    post,
    pause: () => sleep(pauseMs),
    wakeBoundMs: settings.wakeBoundMs ?? WAKE_BOUND_MS,
    sleep,
    minuteWait: settings.minuteWait ?? sleep,
    clock: settings.clock ?? ((): number => Date.now()),
    origin: base.origin,
    clis: settings.clis,
    update: settings.update,
    updateListenMs: updateListenMs(settings.longestUpdateMs ?? LONGEST_RESTART_MS),
  };

  lines.push("| # | Step | Result | Took | Answers |");
  lines.push("| --- | --- | --- | --- | --- |");
  try {
    await WORK[name](steps, owner(settings.ownerToken));
  } catch (error) {
    if (!(error instanceof CheckStopped)) throw error;
    lines.push("", ...failures);
    return { name, lines, passed: false, took: performance.now() - started };
  }
  lines.push("");
  lines.push(`All ${count} steps passed.`);
  return { name, lines, passed: true, took: performance.now() - started };
}

/** A step's answers as its row names them, a run of the same answer counted once, so the limit's burst takes one cell. */
function summarise(answers: readonly string[]): string {
  if (answers.length === 0) return "none";
  const runs: { answer: string; times: number }[] = [];
  for (const answer of answers) {
    const last = runs.at(-1);
    if (last?.answer === answer) last.times += 1;
    else runs.push({ answer, times: 1 });
  }
  return runs.map(({ answer, times }) => (times === 1 ? answer : `${answer} ×${times}`)).join(", ");
}

const owner = (token: string): string => `Owner ${token}`;
const bearer = (token: string): string => `Bearer ${token}`;

/** A session the check reported in, with the authorisations its calls carry. */
type Session = {
  readonly position: string;
  readonly generation: number;
  /** The session token, for every call but a receive by its listener. */
  readonly calls: string;
  /** The listener's token, which a receive takes. */
  readonly listens: string;
  /** The cursor its first receive starts from. */
  readonly next: number;
};

/**
 * A send limit above its default, which only a person who may raise the
 * limits may apply: the day's deliveries from one sender, one more than the
 * 4,000 a topology has when it sets none.
 */
const RAISED_LIMITS = { sender_per_day: 4_001 } as const;

const person = (token: string): string => `Person ${token}`;

/** A person applies the team in a workspace, and the answer is taken whole: the status and the body. */
async function personApply(
  t: Steps,
  as: string,
  {
    workspace,
    baseVersion,
    limits,
    key,
  }: { readonly workspace: string; readonly baseVersion: number; readonly limits?: unknown; readonly key: string },
): Promise<Answer> {
  return t.post(as, {
    at: { workspace },
    operation: "apply_topology",
    body: {
      commandId: t.id(key),
      topology: t.topology,
      baseVersion,
      document: teamDocument(t.topology, ["worker"], limits),
    },
  });
}

/** Whether a person token is read as nobody's: a route a person may call does not know who calls. */
async function readsAsNobody(t: Steps, as: string, workspace: string): Promise<void> {
  const answer = await t.post(as, {
    at: { workspace },
    operation: "list_positions",
    body: { topology: t.topology, after: 0 },
  });
  check(
    answer.status === 401 && errorCode(answer.body) === "caller_unidentified",
    `expected 401 caller_unidentified, as for a token nobody holds, got ${describe(answer)}`,
  );
}

/** The team every check but the smoke run starts from: a lead and two workers, so a check can remove one. */
function teamDocument(topology: string, workers: readonly string[], limits?: unknown): unknown {
  const team: Record<string, unknown> = { lead: { role: "lead" } };
  for (const worker of workers) team[worker] = { role: "worker" };
  return limits === undefined ? { topology, teams: { suite: team } } : { topology, limits, teams: { suite: team } };
}

/** The owner applies the team, a new topology at version 1, and the step gives each position's id by its key. */
async function applyTeam(t: Steps, as: string, workers: readonly string[]): Promise<ReadonlyMap<string, string>> {
  return t.step("The owner applies a new topology", async () => {
    const applied = resultOf(
      await t.post(as, {
        operation: "apply_topology",
        body: {
          commandId: t.id("apply"),
          topology: t.topology,
          baseVersion: 0,
          document: teamDocument(t.topology, workers),
        },
      }),
      appliedTopologyAnswer,
    );
    check(applied.version === 1, `expected version 1, got ${applied.version}`);
    return new Map(applied.positions.map((position) => [position.key.replace(/^suite\//, ""), position.id]));
  });
}

function positionOf(positions: ReadonlyMap<string, string>, key: string): string {
  const id = positions.get(key);
  if (id === undefined) throw new StepFailed(`the topology has no position ${key}`);
  return id;
}

/** Use an owner-made workspace so the added person has only admin rights here.
 * The two workspaces that person made must still close when they go. */
async function adminMail(steps: Steps, owner: string, admin: string, id: string): Promise<void> {
  const workspace = `${steps.workspace}-admin`;
  const t: Steps = {
    ...steps,
    workspace,
    post: (caller, request) => steps.post(caller, { ...request, at: { workspace } }),
  };
  const positions = await applyTeam(t, owner, ["worker"]);
  const topology = t.topology;
  await t.step("The owner binds the person as an admin", async () => {
    const bound = resultOf(
      await t.post(owner, {
        operation: "bind_role",
        body: { commandId: t.id("bind-admin"), topology, person: id, role: "admin" },
      }),
      roleBindingAnswer,
    );
    check(bound.person === id && bound.role === "admin", "the binding did not give the person admin");
  });
  await t.step("The admin cannot make themselves an owner", async () => {
    const answer = await t.post(admin, {
      operation: "bind_role",
      body: { commandId: t.id("bind-owner"), topology, person: id, role: "owner" },
    });
    check(
      answer.status === 403 && errorCode(answer.body) === "role_binding_not_owner",
      `expected 403 role_binding_not_owner, got ${describe(answer)}`,
    );
  });
  await t.step("The admin applies the next version", async () => {
    const applied = resultOf(
      await t.post(admin, {
        operation: "apply_topology",
        body: {
          commandId: t.id("apply-admin"),
          topology,
          baseVersion: 1,
          document: teamDocument(topology, ["worker", "helper"]),
        },
      }),
      appliedTopologyAnswer,
    );
    check(applied.version === 2, `expected version 2, got ${applied.version}`);
  });
  const worker = await join(t, admin, { positions, name: "worker", key: "worker", issuer: "admin" });
  await t.step("The worker reads the admin's directive", async () => {
    const body = "Report the result.";
    const sent = resultOf(
      await t.post(admin, {
        operation: "send",
        body: {
          commandId: t.id("admin-direct"),
          topology,
          to: { kind: "position", position: worker.position },
          kind: "direct",
          body,
        },
      }),
      sentAnswer,
    );
    check(sent.deliveries.length === 1, "expected one directive");
    const read = resultOf(
      await t.post(worker.calls, { operation: "fetch", body: { topology, delivery: sent.deliveries[0] } }),
      fetchedAnswer,
    );
    check(
      read.body === body && read.sender.kind === "person" && read.sender.person === id,
      "the directive did not come from the admin",
    );
  });
  await t.step("The admin reads the worker's answer", async () => {
    const body = "The check passed.";
    const sent = resultOf(
      await t.post(worker.calls, {
        operation: "send",
        body: {
          commandId: t.id("worker-answer"),
          topology,
          to: { kind: "person_role", role: "admin" },
          kind: "inform",
          body,
        },
      }),
      sentAnswer,
    );
    check(sent.deliveries.length === 1, "expected one answer");
    const read = resultOf(
      await t.post(admin, { operation: "fetch", body: { topology, delivery: sent.deliveries[0] } }),
      fetchedAnswer,
    );
    check(
      read.body === body && read.sender.kind === "position" && read.sender.position === worker.position,
      "the answer did not come from the worker",
    );
  });
}

/** The owner issues a code for the position and a session reports in with it: a session joins. */
async function join(
  t: Steps,
  as: string,
  {
    positions,
    name,
    key,
    issuer = "owner",
  }: {
    readonly positions: ReadonlyMap<string, string>;
    readonly name: string;
    readonly key: string;
    readonly issuer?: string;
  },
): Promise<Session> {
  // Looked up in the step, so an apply whose answer lacks the position fails the check and not the run.
  const { position, code } = await t.step(`The ${issuer} issues an enrolment code for the ${name}`, async () => {
    const id = positionOf(positions, key);
    const issued = resultOf(
      await t.post(as, {
        operation: "issue_enrolment_code",
        body: { commandId: t.id(`issue-${key}`), topology: t.topology, position: id },
      }),
      issuedEnrolmentCodeAnswer,
    );
    return { position: id, code: issued.code };
  });
  return t.step(`A session reports in as the ${name}`, async () => {
    const reported: ReportedInAnswer = resultOf(
      await t.post(undefined, { operation: "report_in", body: { commandId: t.id(`report-${key}`), code } }),
      reportedInAnswer,
    );
    check(reported.position === position, "the session reported in for another position");
    check(reported.generation === 1, `expected generation 1, got ${reported.generation}`);
    return {
      position,
      generation: reported.generation,
      calls: bearer(reported.token),
      listens: bearer(reported.mailboxToken.text),
      next: reported.mail.next,
    };
  });
}

async function send(
  t: Steps,
  from: Session,
  {
    to,
    kind,
    body,
    key,
  }: { readonly to: string; readonly kind: "direct" | "inform"; readonly body: string; readonly key: string },
): Promise<Answer> {
  return t.post(from.calls, {
    operation: "send",
    body: { commandId: t.id(key), topology: t.topology, to: { kind: "position", position: to }, kind, body },
  });
}

/** A send that must be stored, with the one delivery it made. */
async function sent(t: Steps, from: Session, message: Parameters<typeof send>[2]): Promise<string> {
  const answer = resultOf(await send(t, from, message), sentAnswer);
  check(answer.deliveries.length === 1, `expected one delivery, got ${answer.deliveries.length}`);
  return answer.deliveries[0] ?? "";
}

/** Acks the receipt of a delivery, which leaves its mail unread no more. */
async function ackReceipt(t: Steps, by: Session, delivery: string): Promise<void> {
  const answer = await t.post(by.calls, {
    operation: "ack_receipt",
    body: { commandId: t.id("ack-receipt"), topology: t.topology, delivery },
  });
  check(answer.status === 200, `expected 200 to the receipt ack, got ${describe(answer)}`);
}

/** Receives every delivery after the session's cursor, at once, and acks each one's receipt. */
async function takeAll(t: Steps, by: Session, after: number): Promise<number> {
  let cursor = after;
  for (;;) {
    const got = resultOf(
      await t.post(by.listens, { operation: "receive", body: { topology: t.topology, after: cursor } }),
      receivedAnswer,
    );
    for (const notice of got.notices) await ackReceipt(t, by, notice.delivery);
    if (got.notices.length === 0) return cursor;
    cursor = got.next;
  }
}

/** A receive by the session's listener that waits, settled at once so a failure before it is read is no unhandled rejection. */
function listen(
  t: Steps,
  by: Session,
  { after, signal }: { readonly after: number; readonly signal: AbortSignal },
): Promise<{ readonly answer: Answer; readonly at: number } | { readonly error: unknown }> {
  return t
    .post(by.listens, {
      operation: "receive",
      body: { topology: t.topology, after, wait: LISTEN_WAIT_MS },
      signal,
    })
    .then(
      (answer) => ({ answer, at: performance.now() }),
      (error: unknown) => ({ error }),
    );
}

async function heard(waiting: ReturnType<typeof listen>): Promise<{ readonly answer: Answer; readonly at: number }> {
  const outcome = await waiting;
  if ("error" in outcome) throw outcome.error;
  return outcome;
}

/**
 * Waits until the server records `position`'s first ask for mail, as the
 * owner's list of positions shows it; it fails past
 * {@link LISTEN_ASK_BOUND_MS}, or with the listener's own reason as soon as
 * `ended` gives one. Only a first ask is seen, as the server keeps a later
 * ask's time only every few minutes. The server records
 * an ask for each receive under the mailbox token, held or not, before it
 * looks for mail; every listener the suite runs, 0.4.1's and 0.12.0's as
 * published included, sends its wait on its first receive too, so the ask on
 * record is that held receive's, and a listener that never reached the
 * server, or stalled before its first call, is told from one waiting on it.
 */
async function askedForMail(
  t: Steps,
  as: string,
  { position, ended }: { readonly position: string; readonly ended: Promise<string> },
): Promise<void> {
  const started = performance.now();
  // A listener that ended has a reason of its own, which waiting out the bound would lose.
  const over = ended.then((reason) => ({ reason }));
  for (;;) {
    const asked = await lastAsked(t, as, position);
    if (asked !== undefined) return;
    const waited = performance.now() - started;
    check(
      waited < LISTEN_ASK_BOUND_MS,
      `the server had no ask for mail from the listener ${Math.round(waited)} ms after it started`,
    );
    const stopped = await Promise.race([t.sleep(LISTEN_ASK_POLL_MS).then(() => undefined), over]);
    if (stopped !== undefined) {
      const after = Math.round(performance.now() - started);
      throw new StepFailed(
        `the server had no ask for mail from the listener ${after} ms after it started, and ${stopped.reason}`,
      );
    }
  }
}

/** The time of `position`'s last ask for mail as the owner's list of positions has it, absent before its first. */
async function lastAsked(t: Steps, as: string, position: string): Promise<number | undefined> {
  const listed = resultOf(
    await t.post(as, {
      operation: "list_positions",
      body: { topology: t.topology, after: 0 },
      // Without it the list passes over each position's mail, as the released CLIs up to 0.5.0 read it.
      headers: { [CHARTER_HEADER]: CHARTER_READS },
    }),
    listedPositionsAnswer,
  );
  return listed.positions.find((each) => each.id === position)?.mail?.lastAskedAt;
}

/** Whether a listener answered `answeredAfterMs` after the send's answer was woken by it, under a wake bound of `wakeBoundMs`. */
export function wokenBySend({
  answeredAfterMs,
  wakeBoundMs,
}: {
  readonly answeredAfterMs: number;
  readonly wakeBoundMs: number;
}): boolean {
  return answeredAfterMs <= wakeBoundMs;
}

/**
 * How long a hold with nothing to answer must last before a quick answer is
 * taken as a wake: what the woken hold had lasted at the send,
 * `heldAtSendMs`, the wake's bound and {@link HOLD_MARGIN_MS}.
 */
export function holdNeedMs({
  heldAtSendMs,
  wakeBoundMs,
}: {
  readonly heldAtSendMs: number;
  readonly wakeBoundMs: number;
}): number {
  return heldAtSendMs + wakeBoundMs + HOLD_MARGIN_MS;
}

/**
 * Fails unless a hold by `by`'s listener, with nothing to answer, lasts
 * `need` milliseconds, as {@link holdNeedMs} gives it. A hold that would have ended sooner,
 * under the deployment's limit, could have been answered by its last look
 * with no wake.
 */
async function holdsPastTheWake(
  t: Steps,
  by: Session,
  { after, need }: { readonly after: number; readonly need: number },
): Promise<void> {
  const probing = new AbortController();
  const started = performance.now();
  const probe = listen(t, by, { after, signal: probing.signal });
  try {
    const ended = await Promise.race([probe, t.sleep(need).then(() => undefined)]);
    if (ended === undefined) return;
    if ("error" in ended) throw ended.error;
    // Any answer but an empty one is a fault of its own, not the limit's.
    const answer = resultOf(ended.answer, receivedAnswer);
    check(answer.notices.length === 0, "a hold with nothing to answer was answered with a notice");
    throw new StepFailed(
      `a hold with nothing to answer ended ${Math.round(ended.at - started)} ms after it was asked for, under the ${Math.round(need)} ms that tell a wake from a hold's end: the deployment's hold limit is too short to judge the wake`,
    );
  } finally {
    probing.abort();
    await probe;
  }
}

/** How a listener the suite runs as a CLI ended: its exit and its output, the invite's code redacted. */
function cliEnded(
  waiting: Promise<{ readonly code: number; readonly out: string }>,
  codes: readonly string[],
): Promise<string> {
  return waiting.then(({ code: exit, out }) => `exit ${exit}: ${redacted(out, codes)}`);
}

/** npm's newest CLI, as the run's {@link Clis} name it, in a step of its own. */
async function newestCli(t: Steps): Promise<string> {
  return t.step("npm names the newest CLI", async () => {
    if (t.clis === undefined) throw new StepFailed("this run was given no way to install a CLI");
    const version = await t.clis.newest().catch((error: unknown) => {
      throw new StepFailed(error instanceof Error ? error.message : String(error));
    });
    check(/^\d+\.\d+\.\d+$/.test(version), "npm named no version of the CLI");
    return version;
  });
}

async function installCli(t: Steps, version: string): Promise<CliRun> {
  return t.step(`CLI ${version} is installed`, () => {
    if (t.clis === undefined) throw new StepFailed("this run was given no way to install a CLI");
    return t.clis.install(version);
  });
}

/** The owner issues a code for the position, and a session on the CLI `run` joins with an invite holding it, as a person pastes one. */
async function joinOnCli(
  t: Steps,
  as: string,
  {
    positions,
    key,
    name,
    run,
  }: {
    readonly positions: ReadonlyMap<string, string>;
    readonly key: string;
    readonly name: string;
    readonly run: CliRun;
  },
): Promise<{ readonly position: string; readonly code: string }> {
  const issued = await t.step(`The owner issues an enrolment code for the ${name}`, async () => {
    const id = positionOf(positions, key);
    const answer = resultOf(
      await t.post(as, {
        operation: "issue_enrolment_code",
        body: { commandId: t.id(`issue-${key}`), topology: t.topology, position: id },
      }),
      issuedEnrolmentCodeAnswer,
    );
    return { position: id, code: answer.code };
  });
  await t.step(`A ${name} joins with an invite`, async () => {
    const named = JSON.stringify({ server: t.origin, workspace: t.workspace, topology: t.topology });
    const { code: exit, out } = await run(["join", "-"], { input: `pb1.${base64url(named)}.${issued.code}` });
    check(exit === 0, `expected join to exit 0, got ${exit}: ${redacted(out, [issued.code])}`);
  });
  return issued;
}

const WORK: { readonly [Name in Exclude<RunName, "smoke">]: (t: Steps, as: string) => Promise<void> } = {
  session: async (t, as) => {
    const positions = await applyTeam(t, as, ["worker"]);
    const lead = await join(t, as, { positions, name: "lead", key: "lead" });
    const worker = await join(t, as, { positions, name: "worker", key: "worker" });

    const listening = new AbortController();
    try {
      // Taken before the receive starts, as the older CLIs' check takes it: the hold begins with the receive, not when
      // the server's record of its ask is seen, so a slow poll would leave the hold's need short of the time held.
      const askedAt = performance.now();
      const waiting = listen(t, worker, { after: worker.next, signal: listening.signal });
      await t.step("The worker's listener asks the server for mail", async () => {
        await askedForMail(t, as, {
          position: worker.position,
          ended: waiting.then((outcome) =>
            "error" in outcome
              ? `its receive failed: ${reasonOf(outcome.error)}`
              : `its receive was answered, status ${outcome.answer.status}`,
          ),
        });
      });
      // The ask is recorded before the receive looks for mail: a send in between would be found, not woken for.
      await t.pause();
      const body = `Release suite ${t.topology}: to the worker.`;
      const { delivery, sentAt } = await t.step("The lead sends to the worker while the worker listens", async () => ({
        delivery: await sent(t, lead, { to: worker.position, kind: "direct", body, key: "to-worker" }),
        sentAt: performance.now(),
      }));
      const next = await t.step("The worker's listener is answered by the send", async () => {
        const { answer, at } = await heard(waiting);
        const got = resultOf(answer, receivedAnswer);
        check(
          got.notices.length === 1 && got.notices[0]?.delivery === delivery,
          `expected the one notice of the send, got ${got.notices.length} notices`,
        );
        check(
          wokenBySend({ answeredAfterMs: at - sentAt, wakeBoundMs: t.wakeBoundMs }),
          `the listener was answered ${Math.round(at - sentAt)} ms after the send, more than ${t.wakeBoundMs} ms: the send did not wake it`,
        );
        return got.next;
      });
      await t.step("A hold with nothing to answer lasts past the time the wake took", () =>
        holdsPastTheWake(t, worker, {
          after: next,
          need: holdNeedMs({ heldAtSendMs: sentAt - askedAt, wakeBoundMs: t.wakeBoundMs }),
        }),
      );
      await t.step("The worker reads the message", async () => {
        const fetched = resultOf(
          await t.post(worker.calls, { operation: "fetch", body: { topology: t.topology, delivery } }),
          fetchedAnswer,
        );
        check(fetched.body === body, "the fetched body is not the body sent");
        check(
          fetched.sender.kind === "position" && fetched.sender.position === lead.position,
          "the fetched message's sender is not the lead",
        );
      });
      await t.step("The worker acks the message's receipt", () => ackReceipt(t, worker, delivery));
      await t.step("The worker acks that it is done with the message", async () => {
        const answer = await t.post(worker.calls, {
          operation: "ack_processing",
          // As `ack --done` sends it, which a server from before #296 requires.
          body: { commandId: t.id("ack-done"), topology: t.topology, delivery, outcome: "finished" },
        });
        check(answer.status === 200, `expected 200, got ${describe(answer)}`);
      });
      await t.step("The lead's sent mail says the worker is done with it", async () => {
        const listed = resultOf(
          await t.post(lead.calls, { operation: "list_sent", body: { topology: t.topology, delivery } }),
          listedSentAnswer,
        );
        const entry = listed.sent[0];
        check(
          listed.sent.length === 1 && entry?.delivery === delivery,
          `expected the one delivery sent, got ${listed.sent.length}`,
        );
        check(entry?.state === "done", `expected the state done, got ${entry?.state}`);
      });
      const reply = await t.step("The worker sends to the lead", () =>
        sent(t, worker, {
          to: lead.position,
          kind: "inform",
          body: `Release suite ${t.topology}: to the lead.`,
          key: "to-lead",
        }),
      );
      await t.step("The lead receives the worker's message and acks its receipt", async () => {
        const got = resultOf(
          await t.post(lead.listens, { operation: "receive", body: { topology: t.topology, after: lead.next } }),
          receivedAnswer,
        );
        check(
          got.notices.length === 1 && got.notices[0]?.delivery === reply,
          `expected the one notice of the worker's send, got ${got.notices.length} notices`,
        );
        await ackReceipt(t, lead, reply);
      });
    } finally {
      listening.abort();
    }
  },

  drain: async (t, as) => {
    const positions = await applyTeam(t, as, ["worker", "gone"]);
    const lead = await join(t, as, { positions, name: "lead", key: "lead" });
    const gone = await join(t, as, { positions, name: "position to remove", key: "gone" });
    const taken = await t.step("The lead sends a first message to the position to remove", () =>
      sent(t, lead, { to: gone.position, kind: "direct", body: `Release suite ${t.topology}: taken.`, key: "taken" }),
    );
    const left = await t.step("The lead sends a second message to it", () =>
      sent(t, lead, { to: gone.position, kind: "direct", body: `Release suite ${t.topology}: left.`, key: "left" }),
    );
    await t.step("Its session takes the first, and is done with it", async () => {
      const got = resultOf(
        await t.post(gone.listens, { operation: "receive", body: { topology: t.topology, after: gone.next } }),
        receivedAnswer,
      );
      check(
        got.notices.length === 2 && got.notices[0]?.delivery === taken,
        `expected the two notices in order, got ${got.notices.length}`,
      );
      await ackReceipt(t, gone, taken);
      const done = await t.post(gone.calls, {
        operation: "ack_processing",
        body: { commandId: t.id("ack-done"), topology: t.topology, delivery: taken, outcome: "finished" },
      });
      check(done.status === 200, `expected 200, got ${describe(done)}`);
    });
    await t.step("The owner applies the topology without it, which leaves its session to drain", async () => {
      const applied = resultOf(
        await t.post(as, {
          operation: "apply_topology",
          body: {
            commandId: t.id("remove"),
            topology: t.topology,
            baseVersion: 1,
            document: teamDocument(t.topology, ["worker"]),
          },
        }),
        appliedTopologyAnswer,
      );
      check(applied.version === 2, `expected version 2, got ${applied.version}`);
      check(applied.terminated === undefined || applied.terminated.length === 0, "the apply terminated a position");
    });
    await t.step("Its session is told to hand over", async () => {
      const answer = await t.post(gone.calls, {
        operation: "receive",
        body: { topology: t.topology, after: 0 },
        headers: { [DRAIN_HEADER]: DRAIN_READS },
      });
      check(answer.status === 200, `expected 200, got ${describe(answer)}`);
      check(answer.headers.get(DRAIN_HEADER) === DRAIN_TOLD, "the answer does not tell the session to hand over");
    });
    await t.step("A draining session may renew its listener's token, and not direct another", async () => {
      const renewed = await t.post(gone.calls, { operation: "issue_mailbox_token", body: {} });
      check(renewed.status === 200, `expected 200 to the token's renewal, got ${describe(renewed)}`);
      const refused = await send(t, gone, {
        to: positionOf(positions, "worker"),
        kind: "direct",
        body: "A directive while draining.",
        key: "refused",
      });
      check(
        refused.status === 409 && errorCode(refused.body) === "position_draining",
        `expected 409 position_draining, got ${describe(refused)}`,
      );
    });
    await t.step("Its session hands over", async () => {
      const handed = resultOf(
        await t.post(gone.calls, { operation: "hand_over", body: { commandId: t.id("hand-over") } }),
        handedOverAnswer,
      );
      check(handed.retiredIn === 2, `expected it retired in version 2, got ${handed.retiredIn}`);
    });
    await t.step("Its session can do nothing more", async () => {
      const answer = await t.post(gone.calls, { operation: "receive", body: { topology: t.topology, after: 0 } });
      check(
        answer.status === 409 && errorCode(answer.body) === "session_position_retired" && stopOf(answer.body) === true,
        `expected 409 session_position_retired with stop, got ${describe(answer)}`,
      );
    });
    await t.step("The lead's returns hold the message it did not take, and not the one it did", async () => {
      const listed = resultOf(
        await t.post(lead.calls, {
          operation: "list_returns",
          body: { topology: t.topology, after: 0 },
          headers: { [RETURNS_HEADER]: RETURNS_READS },
        }),
        listedReturnsAnswer,
      );
      check(
        listed.returns.length === 1 && listed.returns[0]?.delivery === left,
        `expected the one return of the second message, got ${listed.returns.length} returns`,
      );
    });
    await t.step("The lead reads the return, with why it came back", async () => {
      const answer = await t.post(lead.calls, {
        operation: "fetch_return",
        body: { topology: t.topology, delivery: left },
      });
      check(answer.status === 200, `expected 200, got ${describe(answer)}`);
      const reason = fieldOf(fieldOf(answer.body, "result"), "reason");
      check(typeof reason === "string" && reason !== "", "the return gives no reason");
    });
  },

  limit: async (t, as) => {
    const positions = await applyTeam(t, as, ["worker"]);
    const lead = await join(t, as, { positions, name: "lead", key: "lead" });
    const worker = await join(t, as, { positions, name: "worker", key: "worker" });
    const bound = MINUTE_BOUND;
    // This machine's clock, set off by the server's from an answer just before: only the time between them is this clock's.
    const serverNow = await t.step("The check waits for the first seconds of the server's clock minute", async () => {
      const answer = await t.post(lead.calls, { operation: "list_sent", body: { topology: t.topology } });
      check(answer.status === 200, `expected 200, got ${describe(answer)}`);
      const offset = serverTime(answer, t.clock) - t.clock();
      const now = (): number => t.clock() + offset;
      await t.minuteWait(burstWait(now() % MINUTE_MS));
      return now;
    });
    const minute = Math.floor(serverNow() / MINUTE_MS);
    // Side by side, so the burst's length is about one answer's, not the sum of them: one after another, thirty
    // answers of two seconds each, from a server slow with nothing wrong, would run into the next minute (#549).
    await t.step(`The lead sends ${bound} messages, each stored`, async () => {
      // Every send ends before the step does, so none lands after its row is written.
      const settled = await Promise.allSettled(
        Array.from({ length: bound }, (_, index) =>
          sent(t, lead, {
            to: worker.position,
            kind: "direct",
            body: `Release suite: ${index + 1} of ${bound}.`,
            key: `burst-${index + 1}`,
          }),
        ),
      );
      const refused = settled.find((outcome) => outcome.status === "rejected");
      if (refused !== undefined) throw refused.reason;
    });
    const nextAt = await t.step("The next is refused at the minute's limit, which the refusal names", async () => {
      const answer = await send(t, lead, { to: worker.position, kind: "direct", body: "One too many.", key: "over" });
      const error = fieldOf(answer.body, "error");
      const at = fieldOf(error, "nextAt");
      // Judged first, by the server's own minute, so a burst that crossed one, which any limit passes, is not read as a broken limit.
      // Only this limit's refusal names the minute by its end; any other answer is dated by its Date header, so a wrong limit is named below.
      const atThisLimit =
        answer.status === 429 &&
        errorCode(answer.body) === "send_limit_reached" &&
        fieldOf(error, "limit") === "sender_per_minute" &&
        typeof at === "number";
      const answeredIn = atThisLimit
        ? Math.floor(at / MINUTE_MS) - 1
        : Math.floor(serverTime(answer, serverNow) / MINUTE_MS);
      check(
        answeredIn === minute,
        "the burst ran into the server's next clock minute, so it shows nothing of the limit: run the suite again",
      );
      check(
        answer.status === 429 && errorCode(answer.body) === "send_limit_reached",
        `expected 429 send_limit_reached, got ${describe(answer)}`,
      );
      check(
        fieldOf(error, "limit") === "sender_per_minute",
        `expected the limit sender_per_minute, got ${String(fieldOf(error, "limit"))}`,
      );
      check(fieldOf(error, "bound") === bound, `expected the bound ${bound}, got ${String(fieldOf(error, "bound"))}`);
      check(typeof at === "number", "the refusal names no time to send again");
      const next = (minute + 1) * MINUTE_MS;
      check(at === next, `expected the time to send again to be the next minute's start, ${next}, got ${String(at)}`);
      return next;
    });
    await t.step("After the time the refusal names, the lead sends again", async () => {
      await t.minuteWait(Math.max(0, nextAt - serverNow()));
      // Tried again while the server still refuses for this minute, so the clocks need not agree to the second.
      for (let tries = 1; ; tries += 1) {
        const answer = await send(t, lead, {
          to: worker.position,
          kind: "direct",
          body: "The next minute.",
          key: "after",
        });
        if (answer.status === 200) {
          const result = resultOf(answer, sentAnswer);
          check(result.deliveries.length === 1, `expected one delivery, got ${result.deliveries.length}`);
          return;
        }
        const refusedFor = fieldOf(fieldOf(answer.body, "error"), "nextAt");
        check(
          answer.status === 429 && refusedFor === nextAt && tries < NEXT_MINUTE_TRIES,
          `expected 200 with a result, got ${describe(answer)}`,
        );
        await t.minuteWait(NEXT_MINUTE_RETRY_MS);
      }
    });
    await t.step("The worker acks the receipt of all it was sent, so no mail is left unread", async () => {
      await takeAll(t, worker, worker.next);
    });
  },

  close: async (t, as) => {
    const positions = await applyTeam(t, as, ["worker"]);
    const lead = await join(t, as, { positions, name: "lead", key: "lead" });
    const worker = await join(t, as, { positions, name: "worker", key: "worker" });
    const listening = new AbortController();
    try {
      const waiting = listen(t, worker, { after: worker.next, signal: listening.signal });
      await t.pause();
      await t.step("The owner closes the workspace while the worker listens", async () => {
        resultOf(
          await t.post(as, { operation: "close_workspace", body: { commandId: t.id("close") } }),
          workspaceClosedAnswer,
        );
      });
      // The closing ends no hold: the listener's answer, at its hold's end, tells it to stop, and a CLI's listener then ends.
      await t.step("The worker's listener is told to stop, as the workspace is closed", async () => {
        const { answer } = await heard(waiting);
        check(
          answer.status === 403 && errorCode(answer.body) === "workspace_closed" && stopOf(answer.body) === true,
          `expected 403 workspace_closed with stop, got ${describe(answer)}`,
        );
      });
      await t.step("A session's send is refused while the workspace is closed", async () => {
        const answer = await send(t, lead, { to: worker.position, kind: "direct", body: "Closed.", key: "closed" });
        check(
          answer.status === 403 && errorCode(answer.body) === "workspace_closed",
          `expected 403 workspace_closed, got ${describe(answer)}`,
        );
      });
      await t.step("The owner opens the workspace", async () => {
        resultOf(
          await t.post(as, { operation: "open_workspace", body: { commandId: t.id("open") } }),
          workspaceOpenedAnswer,
        );
      });
      const delivery = await t.step("The lead's session sends again, with the token it had", () =>
        sent(t, lead, { to: worker.position, kind: "direct", body: `Release suite ${t.topology}: open.`, key: "open" }),
      );
      await t.step("The worker receives it and acks its receipt", async () => {
        const got = resultOf(
          await t.post(worker.listens, { operation: "receive", body: { topology: t.topology, after: worker.next } }),
          receivedAnswer,
        );
        check(
          got.notices.length === 1 && got.notices[0]?.delivery === delivery,
          `expected the one notice of the send, got ${got.notices.length} notices`,
        );
        await ackReceipt(t, worker, delivery);
      });
    } finally {
      listening.abort();
    }
  },

  people: async (t, as) => {
    const second = `${t.workspace}-2`;
    const add = { commandId: t.id("add"), name: `Release suite ${t.topology}` };
    // The add's last answer, absent while none came.
    let answered: Answer | undefined;
    const adding = async () => {
      answered = undefined;
      const answer = await t.post(as, { at: "deployment", operation: "add_person", body: add });
      answered = answer;
      return resultOf(answer, addedPersonAnswer);
    };
    let added: Awaited<ReturnType<typeof adding>>;
    try {
      added = await t.step("The owner adds a person, allowed no workspace", adding);
    } catch (error) {
      // A refusal made nobody, and the same add again would only be refused again.
      if (answered !== undefined && answered.status >= 400 && answered.status < 500) throw error;
      // An add whose answer was lost, failed or did not parse may have made the person all the same. The same add
      // again, under its command id, names the person it made rather than adding another, and is tried a few
      // times, a pause apart, so that a server restarting does not leave the person active (#514).
      // Once an add names the person, later tries go straight to the removal, and a removal whose answer was lost
      // is read back before it counts as failed.
      let made = answered?.status === 200 ? personNamed(answered.body) : undefined;
      await t.step("The owner removes the person an unanswered add may have made", async () => {
        try {
          await tried(t, async () => {
            made ??= (await adding()).person;
            const answer = await removeEveryPage(t, as, made);
            check(answer.person === made, "the removal named another person");
          });
        } catch (error) {
          if (made === undefined || !(await removedAlready(t, as, made))) throw error;
        }
      });
      throw error;
    }
    // Removed even where a step fails, so the run leaves no person active on the deployment.
    let removed = false;
    try {
      await t.step("The owner allows the person one workspace, and no raising of the limits", async () => {
        const allowed = resultOf(
          await t.post(as, {
            at: "deployment",
            operation: "set_allowance",
            body: { person: added.person, commandId: t.id("allow-one"), workspaces: 1, raisesLimits: "no" },
          }),
          allowanceAnswer,
        );
        check(
          allowed.workspaces === 1 && allowed.raisesLimits === "no",
          `expected one workspace and no raising, got ${allowed.workspaces} and ${allowed.raisesLimits}`,
        );
      });
      const first = person(added.token);
      await t.step("The person makes a workspace by applying a topology where none is", async () => {
        const applied = resultOf(
          await personApply(t, first, { workspace: t.workspace, baseVersion: 0, key: "make" }),
          appliedTopologyAnswer,
        );
        check(applied.version === 1, `expected version 1, got ${applied.version}`);
      });
      await t.step("A second workspace is refused, past the person's allowance", async () => {
        const answer = await personApply(t, first, { workspace: second, baseVersion: 0, key: "second" });
        check(
          answer.status === 403 && errorCode(answer.body) === "workspace_allowance_reached",
          `expected 403 workspace_allowance_reached, got ${describe(answer)}`,
        );
      });
      await t.step("Raising a limit is refused, as the person may not raise one", async () => {
        const answer = await personApply(t, first, {
          workspace: t.workspace,
          baseVersion: 1,
          limits: RAISED_LIMITS,
          key: "raise",
        });
        check(
          answer.status === 403 && errorCode(answer.body) === "limit_not_yours_to_raise",
          `expected 403 limit_not_yours_to_raise, got ${describe(answer)}`,
        );
      });
      await t.step("The owner allows the person two workspaces, and raising the limits", async () => {
        const allowed = resultOf(
          await t.post(as, {
            at: "deployment",
            operation: "set_allowance",
            body: { person: added.person, commandId: t.id("allow-two"), workspaces: 2, raisesLimits: "yes" },
          }),
          allowanceAnswer,
        );
        check(
          allowed.workspaces === 2 && allowed.raisesLimits === "yes",
          `expected two workspaces and raising, got ${allowed.workspaces} and ${allowed.raisesLimits}`,
        );
      });
      await t.step("The person makes the second workspace", async () => {
        const applied = resultOf(
          await personApply(t, first, { workspace: second, baseVersion: 0, key: "second-again" }),
          appliedTopologyAnswer,
        );
        check(applied.version === 1, `expected version 1, got ${applied.version}`);
      });
      await t.step("The person raises the limit", async () => {
        const applied = resultOf(
          await personApply(t, first, {
            workspace: t.workspace,
            baseVersion: 1,
            limits: RAISED_LIMITS,
            key: "raise-again",
          }),
          appliedTopologyAnswer,
        );
        check(applied.version === 2, `expected version 2, got ${applied.version}`);
      });
      const renewed = await t.step("The owner renews the person's token", async () =>
        resultOf(
          await t.post(as, {
            at: "deployment",
            operation: "renew_person",
            body: { person: added.person, commandId: t.id("renew") },
          }),
          renewedPersonAnswer,
        ),
      );
      const now = person(renewed.token);
      await t.step("The earlier token reads as nobody's", () => readsAsNobody(t, first, t.workspace));
      await t.step("The renewed token lists the person's positions", async () => {
        const answer = await t.post(now, {
          operation: "list_positions",
          body: { topology: t.topology, after: 0 },
        });
        check(answer.status === 200, `expected 200, got ${describe(answer)}`);
      });
      await adminMail(t, as, now, added.person);
      await t.step("The owner removes the person, and the removal closes both its workspaces", async () => {
        const answer = await removeEveryPage(t, as, added.person);
        // Set only once the removal was answered, so one whose request failed is asked again below.
        removed = true;
        check(answer.person === added.person, "the removal named another person");
        // This run's two alone: another run's workspace slow to answer is no fault of this removal's.
        for (const workspace of [t.workspace, second]) {
          check(!answer.unanswered.includes(workspace), `${workspace} did not answer the removal`);
          check(
            answer.workspaces.some((each) => each.workspace === workspace && each.closes !== undefined),
            `the removal does not close ${workspace}, which only the person owned`,
          );
        }
      });
      await t.step("The removed person's token reads as nobody's", () => readsAsNobody(t, now, t.workspace));
    } finally {
      if (!removed) {
        await t.step("The owner removes the person the failed check added", async () => {
          const answer = await removeEveryPage(t, as, added.person);
          check(!answer.unanswered.includes(t.workspace), `${t.workspace} did not answer the removal`);
        });
      }
    }
  },
  older: async (t, as) => {
    const newest = await newestCli(t);
    const versions = [...OLDER_CLIS, { version: newest, done: "--done" }];
    const runs: CliRun[] = [];
    for (const { version } of versions) runs.push(await installCli(t, version));
    const keys = versions.map((_, index) => `cli-${index + 1}`);
    const positions = await applyTeam(t, as, keys);
    const lead = await join(t, as, { positions, name: "lead", key: "lead" });
    let leadNext = lead.next;
    for (const [index, { version, done }] of versions.entries()) {
      const key = keys[index] ?? "";
      const run = runs[index];
      if (run === undefined) throw new Error("Each version has its install");
      const { position, code } = await joinOnCli(t, as, { positions, key, name: `session on CLI ${version}`, run });
      const cli = async (
        what: string,
        args: readonly string[],
        options: Parameters<CliRun>[1] = {},
      ): Promise<string> => {
        const { code: exit, out } = await run(args, options);
        check(exit === 0, `expected ${what} to exit 0, got ${exit}: ${redacted(out, [code])}`);
        return out;
      };
      const listening = new AbortController();
      const listenedAt = performance.now();
      const waiting = run(["listen", "--once"], {
        signal: AbortSignal.any([listening.signal, AbortSignal.timeout(LISTEN_WAIT_MS)]),
      }).then(
        (ran) => ({ ...ran, at: performance.now() }),
        (error: unknown) => ({ code: -1, out: reasonOf(error), at: performance.now() }),
      );
      try {
        await t.step(`CLI ${version}'s listener asks the server for mail`, () =>
          askedForMail(t, as, { position, ended: cliEnded(waiting, [code]).then((how) => `it ended, ${how}`) }),
        );
        // The ask is recorded before the receive looks for mail: a send in between would be found, not woken for.
        await t.pause();
        const body = `Release suite ${t.topology}: to CLI ${version}.`;
        const { delivery, sentAt } = await t.step(
          `The lead sends to the session on CLI ${version} while its listener waits`,
          async () => ({
            delivery: await sent(t, lead, { to: position, kind: "direct", body, key: `to-${key}` }),
            sentAt: performance.now(),
          }),
        );
        await t.step(`CLI ${version}'s listener is woken by the send and names the delivery`, async () => {
          const { code: exit, out, at } = await waiting;
          // The time first: a listener the send did not wake ends at the hold's end or the abort's, and names
          // nothing, which would blame the CLI for what the server did.
          check(
            wokenBySend({ answeredAfterMs: at - sentAt, wakeBoundMs: t.wakeBoundMs }),
            `the listener ended ${Math.round(at - sentAt)} ms after the send, more than ${t.wakeBoundMs} ms: the send did not wake it`,
          );
          check(exit === 0, `expected listen --once to exit 0, got ${exit}: ${redacted(out, [code])}`);
          check(out.split(/\s+/).includes(delivery), "the listener's line does not name the delivery sent");
        });
        // The CLI asks its own published wait, as the run gives it no setting, so the deployment's limit is what may
        // end its hold sooner. The lead's listener asks for it with the suite's long wait, from the CLI's start.
        await t.step(`The deployment's hold lasts past the time CLI ${version}'s wake took`, () =>
          holdsPastTheWake(t, lead, {
            after: leadNext,
            need: holdNeedMs({ heldAtSendMs: sentAt - listenedAt, wakeBoundMs: t.wakeBoundMs }),
          }),
        );
        await t.step(`CLI ${version} reads the message`, async () => {
          const out = await cli("read", ["read", delivery]);
          check(out.includes(body), "read does not show the body sent");
        });
        const state = async (): Promise<string | undefined> =>
          resultOf(
            await t.post(lead.calls, { operation: "list_sent", body: { topology: t.topology, delivery } }),
            listedSentAnswer,
          ).sent[0]?.state;
        await t.step(`CLI ${version} acks the message's receipt`, async () => {
          await cli("ack", ["ack", delivery]);
          const now = await state();
          check(now === "receipt_acked", `expected the state receipt_acked, got ${now}`);
        });
        await t.step(`CLI ${version} acks that it is done with the message, by ${done}`, async () => {
          await cli(`ack ${done}`, ["ack", delivery, done]);
          const now = await state();
          check(now === "done", `expected the state done, got ${now}`);
        });
        const reply = `Release suite ${t.topology}: from CLI ${version}.`;
        await t.step(`CLI ${version} sends to the lead`, () =>
          cli("send", ["send", "--to", lead.position, "--kind", "inform", "--body", reply]),
        );
        await t.step(`The lead receives CLI ${version}'s message and acks its receipt`, async () => {
          const got = resultOf(
            await t.post(lead.listens, { operation: "receive", body: { topology: t.topology, after: leadNext } }),
            receivedAnswer,
          );
          const notice = got.notices[0];
          if (got.notices.length !== 1 || notice === undefined) {
            throw new StepFailed(`expected one notice, got ${got.notices.length}`);
          }
          const fetched = resultOf(
            await t.post(lead.calls, { operation: "fetch", body: { topology: t.topology, delivery: notice.delivery } }),
            fetchedAnswer,
          );
          check(fetched.body === reply, "the fetched body is not the body the CLI sent");
          check(
            fetched.sender.kind === "position" && fetched.sender.position === position,
            `the fetched message's sender is not the session on CLI ${version}`,
          );
          await ackReceipt(t, lead, notice.delivery);
          leadNext = got.next;
        });
      } finally {
        listening.abort();
        await waiting;
      }
    }
  },
  update: async (t, as) => {
    const update = t.update;
    await t.step("The run serves a server it can update", async () => {
      if (update === undefined) throw new StepFailed("this run was given no way to update its server");
    });
    const version = await newestCli(t);
    const run = await installCli(t, version);
    const positions = await applyTeam(t, as, ["unread", "listener"]);
    const lead = await join(t, as, { positions, name: "lead", key: "lead" });
    const unread = await join(t, as, { positions, name: "worker whose mail stays unread", key: "unread" });
    const { position: listener, code } = await joinOnCli(t, as, {
      positions,
      key: "listener",
      name: `listener's session on CLI ${version}`,
      run,
    });
    const kept = await t.step(`The lead sends ${UPDATE_UNREAD} messages to the worker, left unread`, async () => {
      const each: { readonly delivery: string; readonly body: string }[] = [];
      for (let count = 1; count <= UPDATE_UNREAD; count += 1) {
        const body = `Release suite ${t.topology}: unread ${count} of ${UPDATE_UNREAD}.`;
        each.push({
          delivery: await sent(t, lead, { to: unread.position, kind: "direct", body, key: `unread-${count}` }),
          body,
        });
      }
      return each;
    });

    const listening = new AbortController();
    const waiting = run(["listen", "--once"], {
      signal: AbortSignal.any([listening.signal, AbortSignal.timeout(t.updateListenMs)]),
    }).then(
      (ran) => ({ ...ran, at: performance.now() }),
      (error: unknown) => ({ code: -1, out: reasonOf(error), at: performance.now() }),
    );
    // Whether the listener has ended, without waiting for it: the timer runs after any end already settled.
    const ended = (): Promise<boolean> =>
      Promise.race([waiting.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 0))]);
    const endedSaying = async (): Promise<string> => {
      const { code: exit, out } = await waiting;
      return `exit ${exit}: ${redacted(out, [code])}`;
    };
    try {
      await t.step(`CLI ${version}'s listener asks the server for mail before the update`, async () => {
        await askedForMail(t, as, {
          position: listener,
          ended: endedSaying().then((how) => `it ended, ${how}`),
        });
        if (await ended()) throw new StepFailed(`the listener ended before the update, ${await endedSaying()}`);
      });
      const tookMs = await t.step("The server is updated by the new package, its storage kept", async () => {
        const at = performance.now();
        await update?.().catch((error: unknown) => {
          throw new StepFailed(`the update failed: ${reasonOf(error)}`);
        });
        return performance.now() - at;
      });
      await t.step(`CLI ${version}'s listener did not end over the update`, async () => {
        if (await ended()) throw new StepFailed(`the listener ended over the update, ${await endedSaying()}`);
      });
      const body = `Release suite ${t.topology}: to the listener, after the update.`;
      const { delivery, sentAt } = await t.step("The lead sends to the listener after the update", async () => ({
        delivery: await sent(t, lead, { to: listener, kind: "direct", body, key: "after-update" }),
        sentAt: performance.now(),
      }));
      await t.step(
        `The listener comes back after the update and names the delivery within ${UPDATE_WAIT_BOUND_MS / 1_000} s of the send, past its backoff`,
        async () => {
          const { code: exit, out, at } = await waiting;
          check(exit === 0, `expected listen --once to exit 0, got ${exit}: ${redacted(out, [code])}`);
          check(out.split(/\s+/).includes(delivery), "the listener's line does not name the delivery sent");
          check(
            namedWithinBound({ waitedMs: at - sentAt, updateMs: tookMs }),
            `the message waited ${Math.round(at - sentAt)} ms for the listener, more than the ${updateWaitBoundMs(tookMs)} ms allowed after an update of ${Math.round(tookMs)} ms`,
          );
        },
      );
      await t.step("The worker's unread mail is all there after the update, each body as sent", async () => {
        const got = resultOf(
          await t.post(unread.listens, { operation: "receive", body: { topology: t.topology, after: unread.next } }),
          receivedAnswer,
        );
        const found = got.notices.map((notice) => notice.delivery);
        const lost = kept.filter((each) => !found.includes(each.delivery)).length;
        check(
          lost === 0 && found.length === kept.length,
          `expected the ${kept.length} deliveries sent before the update, got ${found.length}, ${lost} of them lost`,
        );
        for (const [index, each] of kept.entries()) {
          const fetched = await t.post(unread.calls, {
            operation: "fetch",
            body: { topology: t.topology, delivery: each.delivery },
          });
          check(
            fetched.status === 200 && resultOf(fetched, fetchedAnswer).body === each.body,
            `message ${index + 1} of ${kept.length} is not the one sent: ${describe(fetched)}`,
          );
        }
      });
      await t.step("The worker acks each message's receipt after the update", async () => {
        for (const each of kept) await ackReceipt(t, unread, each.delivery);
      });
      await t.step(`CLI ${version}'s session sends to the lead after the update`, async () => {
        const { code: exit, out } = await run(
          [
            "send",
            "--to",
            lead.position,
            "--kind",
            "inform",
            "--body",
            `Release suite ${t.topology}: after the update.`,
          ],
          {},
        );
        check(exit === 0, `expected send to exit 0, got ${exit}: ${redacted(out, [code])}`);
      });
    } finally {
      listening.abort();
      await waiting;
    }
  },
};

/**
 * A removal of `person`, asked page by page under one command id, each after
 * the workspace the page before named as `next`, joined into one answer, as
 * the CLI's `person remove` does: a removal asks a bounded number of noted
 * workspaces a page, so on a deployment kept for the suite this run's own
 * come after many runs' others.
 */
/** The person an add's answer names, where its body names one, as an answer the schema refuses still may. */
function personNamed(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null || !("result" in body)) return undefined;
  const { result } = body;
  if (typeof result !== "object" || result === null || !("person" in result)) return undefined;
  return typeof result.person === "string" ? result.person : undefined;
}

/** Whether the deployment's list of people has `person` removed: false where it cannot be read. */
async function removedAlready(t: Steps, as: string, person: string): Promise<boolean> {
  try {
    const listed = resultOf(
      await t.post(as, { at: "deployment", operation: "list_people", body: {} }),
      listedPeopleAnswer,
    );
    return listed.people.find((each) => each.person === person)?.removed === true;
  } catch {
    // A list that cannot be read shows nothing removed, and the removal's own failure stands.
    return false;
  }
}

/** `attempt`, tried up to {@link CLEAN_UP_TRIES} times a pause apart, failing with its last failure. */
async function tried(t: Steps, attempt: () => Promise<void>): Promise<void> {
  for (let left = CLEAN_UP_TRIES; ; left -= 1) {
    try {
      return await attempt();
    } catch (error) {
      if (left <= 1) throw error;
      await t.pause();
    }
  }
}

async function removeEveryPage(t: Steps, as: string, person: string): Promise<RemovalAnswer> {
  const commandId = t.id("remove");
  const workspaces: RemovalAnswer["workspaces"][number][] = [];
  const unanswered: string[] = [];
  let after: string | undefined;
  for (;;) {
    const page = resultOf(
      await t.post(as, {
        at: "deployment",
        operation: "remove_person",
        body: { person, commandId, ...(after === undefined ? {} : { after }) },
      }),
      removalAnswer,
    );
    workspaces.push(...page.workspaces);
    unanswered.push(...page.unanswered);
    if (page.next === undefined) return { person: page.person, name: page.name, workspaces, unanswered };
    if (after !== undefined && page.next <= after)
      throw new StepFailed("a page of the removal named no workspace after the last");
    after = page.next;
  }
}

/** A CLI's output for a failure line: every code it was given, and any run of 32 or more token characters, redacted. */
function redacted(out: string, codes: readonly string[]): string {
  let text = out;
  for (const code of codes) text = text.split(code).join("[redacted]");
  text = text.replace(/[A-Za-z0-9._~+/=-]{32,}/g, "[redacted]").trim();
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

function base64url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
