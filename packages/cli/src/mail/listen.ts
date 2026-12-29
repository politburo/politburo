import { randomUUID } from "node:crypto";
import {
  issuedMailboxTokenAnswer,
  listedUnackedAnswer,
  ok,
  RECEIVE_WAIT_MAX,
  type Result,
  receivedAnswer,
  Secret,
  unreachable,
} from "@politburo/core";
import { type Options, parseOptions } from "../arguments/arguments.ts";
import { CALL_TIMEOUT_DEFAULT, type CallResult, call, type DrainDeadline } from "../client/client.ts";
import { ENV, type UsageError, usage } from "../configuration/configuration.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { type CallFailure, type CallTiming, failCall, failUsage, lineStart, timingFields } from "../failure/failure.ts";
import { type Printed, type PrintingIo, STARTER_GONE, STDERR_LOST } from "../io/io.ts";
import {
  charterChangedLine,
  charterNotKeptLine,
  charterStandingLine,
  charterUnreadLine,
  cursorOf,
  deliveryOf,
  drainingLine,
  type Mail,
  mailInOrder,
  type Notice,
  noticeLine,
  type Returned,
  returnedLine,
  SERVER_ANSWERING_LINE,
  serverFailingLine,
  TAKEN_OVER_LINE,
} from "../notice/notice.ts";
import { obtainCharter } from "../obtain-charter/obtain-charter.ts";
import { reportInAgainAs } from "../refusal/refusal.ts";
import { readBinding } from "../state/kept-binding.ts";
import { charterDue, clearCharterDue } from "../state/kept-charter.ts";
import { isFileSystemError, keepStopTold } from "../state/kept-heartbeat.ts";
import {
  keepListener,
  LISTENER_GRACE_MS,
  LISTENER_REARM_MS,
  readListener,
  removeListener,
} from "../state/kept-listener.ts";
import { changeShown, printedReturn, readShown } from "../state/kept-shown.ts";
import { errorCode, keepCursor, keepMailboxToken, type SessionState, type StateKept } from "../state/state.ts";
import { visibleJson } from "../visible/visible.ts";
import { openSession, SESSION_OPTIONS, type Session } from "./session.ts";

// `politburo listen`: a loop of waiting receives with the session's mailbox
// token, one at a time, that prints a line for each notice as mail arrives
// and keeps the cursor after each line, so a stop and a start again lose no
// notice. A start prints again what this session has not acked, and returns not yet
// fetched, but for those it printed again within ten minutes, and a run
// prints none twice (#523); past that a line is printed again only when the
// stop falls between printing it and keeping its cursor. It gets a
// new mailbox token with the session token when its own runs out, ends with
// the stop code when told to stop, and waits longer each time after a failure
// or an empty answer that did not hold. Once every call has failed for ten
// minutes it says so once and asks every five minutes, until the server
// answers again, which it says too (24 Dec 2026, #222).

const OPTIONS = {
  ...SESSION_OPTIONS,
  wait: { type: "string" },
  once: { type: "boolean" },
  // Taken only to be refused with a sentence of its own: a person is never notified.
  "as-person": { type: "boolean" },
} as const;

/** The options the command parses, which its help is made from. */
export const LISTEN_OPTIONS: Options = OPTIONS;

/**
 * The wait each receive asks for, in milliseconds, unless `--wait` or
 * `POLITBURO_LISTEN_WAIT` says otherwise: below the hold a host gives by
 * default (50 seconds on the Cloudflare host), so the wait asked for, not the
 * host's limit, ends a hold.
 */
export const LISTEN_WAIT_DEFAULT = 45_000;

/** The shortest wait that may be asked for: an empty answer sooner than {@link HELD_MIN} did not hold. */
export const LISTEN_WAIT_MIN = 1_000;

/** The longest wait that may be asked for: the longest a receive takes. */
export const LISTEN_WAIT_MAX: number = RECEIVE_WAIT_MAX;

/**
 * An empty answer that came back sooner than this, in milliseconds, did not
 * hold: a host that has reached a cap answers at once, and asking again at
 * once would only meet the cap again.
 */
export const HELD_MIN = 1_000;

/** The first wait after a failure or an answer that did not hold, in milliseconds; each one after doubles it. */
export const BACKOFF_FIRST = 1_000;

/** The longest wait after failures, in milliseconds. */
export const BACKOFF_MAX = 60_000;

/**
 * How long every call the listener makes must have failed, in milliseconds,
 * before it says so and asks less often: ten minutes, as the owners ruled
 * (24 Dec 2026, #222). It is counted by the listener's own measure, the time
 * each failed call ran, no more than that call may run, and each wait it asked
 * for, never by the clock alone, so a machine that slept or a clock that
 * jumped does not make an outage of one failure.
 */
export const OUTAGE_AFTER_MS = 600_000;

/** How often the listener asks once it has said every call failed, in milliseconds: every five minutes. */
export const OUTAGE_ASK_EVERY_MS = 300_000;

/** The wait before asking again after `failures` failures in a row, one or more. */
export function backoff(failures: number): number {
  return Math.min(BACKOFF_FIRST * 2 ** (failures - 1), BACKOFF_MAX);
}

export async function listen(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptions(args, OPTIONS);
  const json = options.ok ? options.value.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const values = options.value;
  if (values["as-person"] === true) {
    return failUsage(io, {
      json,
      message:
        "listen is a session's command, since a person is never notified: list a person's mail with inbox --as-person.",
    });
  }
  // An empty variable is as good as none; an empty flag is a value given wrongly.
  const environment = io.env[ENV.listenWait];
  const wait =
    values.wait !== undefined
      ? waitFrom(values.wait)
      : environment === undefined || environment === ""
        ? ok(LISTEN_WAIT_DEFAULT)
        : waitFrom(environment);
  if (!wait.ok) return failUsage(io, { json, message: wait.error.message });
  const session = await openSession(io, values);
  if (!session.ok) return failUsage(io, { json, message: session.error.message });
  return new Listener(io, { session: session.value, wait: wait.value, json, once: values.once === true }).run();
}

// The wait from a flag or the environment: whole milliseconds within the bounds.
function waitFrom(given: string): Result<number, UsageError> {
  const milliseconds = /^[0-9]{1,7}$/.test(given) ? Number(given) : Number.NaN;
  if (!(milliseconds >= LISTEN_WAIT_MIN && milliseconds <= LISTEN_WAIT_MAX)) {
    return usage(
      `The wait is whole milliseconds from ${LISTEN_WAIT_MIN} to ${LISTEN_WAIT_MAX}, given by --wait or ${ENV.listenWait}.`,
    );
  }
  return ok(milliseconds);
}

/** How one turn of the loop ended: go round again, or end with this exit code. */
type Turn = { readonly kind: "again" } | { readonly kind: "end"; readonly exit: ExitCode };

const AGAIN: Turn = { kind: "again" };
/** A run another took the place of ends, as the run says once it has ended (#348). */
const TAKEN_OVER: Turn = { kind: "end", exit: EXIT.ok };

// The loop's state: the session's state as last kept, with its newest mailbox
// token and the cursor of the last notice printed, and the failures in a row.
class Listener {
  readonly #io: PrintingIo;
  readonly #session: Session;
  readonly #wait: number;
  readonly #json: boolean;
  readonly #once: boolean;
  #state: SessionState;
  #failures = 0;
  // Whether the mailbox token in use was issued after the last receive was
  // made, so a refusal of it is not met by asking for yet another. Any receive
  // made, whatever its ending, makes it not fresh: a token issued before a long
  // failure may have run out by the time the server answers.
  #fresh = false;
  // Whether the server refused the mailbox token, whatever the clock says of it.
  #refused = false;
  // Whether a charter is to be fetched and told before the next receive: the
  // server said it changed, or an earlier run left it due, and no line has
  // told it yet.
  #charterDue = false;
  // Whether this run printed the draining line, which it prints once however often the server tells it.
  #drainPrinted = false;
  // How many fetches of a due charter have failed in a row, in this run: the
  // count its waits are made from. It is the charter's own, apart from
  // `#failures`, so a receive between two fetches, told or held, does not
  // bring its waits back to a second; only a fetch that succeeds does.
  #charterFailures = 0;
  // Whether a receive comes before the due charter is asked for again: a fetch
  // whose wait has reached the backoff's cap is failing for good, not in
  // passing, so a receive comes between two such fetches and mail is not held
  // behind it.
  #receiveOwed = false;
  // How long the calls failing in a row have failed, by the listener's own
  // measure (`OUTAGE_AFTER_MS`), while every call fails with a fault or on the
  // network; absent once the server answers. Every kind of call counts, a
  // renewal and a charter's fetch as well as a receive, since each is a call
  // the server did not answer.
  #failingFor: number | undefined = undefined;
  // Whether this outage's line was printed, which makes the wait between asks
  // the outage's own, and is told again once the server answers.
  #failingTold = false;
  // Whether this run has printed again what was printed before and not acked or fetched, which it does before its
  // first receive (#523), and again once a window that held a line back has passed.
  #caughtUp = false;
  // Whether a receive comes before the catch-up is tried again: a catch-up that failed must not keep mail waiting.
  #receiveBeforeCatchUp = false;
  // When the earliest window that held a line back ends, after which the run catches up again; absent when none did.
  #catchUpAgainAt: number | undefined = undefined;
  // The deliveries this run printed, notices and returns, none of which it prints again.
  #printed: ReadonlySet<string> = new Set();

  constructor(
    io: PrintingIo,
    given: {
      readonly session: Session;
      readonly wait: number;
      readonly json: boolean;
      readonly once: boolean;
    },
  ) {
    this.#io = io;
    this.#session = given.session;
    this.#state = given.session.state;
    this.#wait = given.wait;
    this.#json = given.json;
    this.#once = given.once;
  }

  // This run's own id, so it takes away only the file it kept (#255).
  readonly #id = randomUUID();
  // Whether a file of this run's promise could not be kept: told once. Each
  // later promise is still tried, since a passing fault such as a full disk
  // would otherwise leave the last promise kept to run out under a listener
  // that is running, and the hooks would tell the agent it had ended.
  #promiseFailed = false;
  // Whether this run has kept a promise that it is listening, which a later run of the session may replace.
  #keptListening = false;
  // Whether another run of the session took this run's place, which ends it keeping nothing (#348).
  #replaced = false;

  /**
   * Listens, keeping beside the state the time by which it promises to have
   * written again, so the tool-use hook can tell the agent when it is gone
   * (23 Dec 2026, #255). An end it reaches leaves a promise of the time the
   * agent takes to arm it again, but for a stop, after which the agent must
   * not arm it, which takes the file away, and for the end of the process
   * that started it again for a proxy, which nobody asked for: it leaves a
   * promise that it is listening, so the next hook sees its process gone and
   * tells the session once the operating system no longer lists it (#264).
   * A line lost on standard error while it goes on listening leaves the
   * same promise (#293), and one that tells its own end leaves that end's;
   * a notice that was lost ends it through the print, as before, with the
   * promise of ten minutes, so `2>&1` leaves whichever loss is met first.
   */
  async run(): Promise<ExitCode> {
    const exit = await this.#listen();
    if (this.#replaced) {
      // The later run's promise stands, so nothing is kept; the line tells the session not to arm this one again,
      // and is told on a best effort, since a run nobody reads is the common case.
      await this.#io.print(`${this.#json ? visibleJson({ taken_over: true }) : TAKEN_OVER_LINE}\n`);
      return exit;
    }
    if (exit === EXIT.stop) {
      try {
        await removeListener({ home: this.#session.home, session: this.#state, id: this.#id });
      } catch (error) {
        if (!isFileSystemError(error)) throw error;
        this.#promiseNotKept(error);
      }
    } else if (this.#io.interrupt.reason === STARTER_GONE || this.#io.interrupt.reason === STDERR_LOST) {
      // Kept even by a run that had kept none yet, its starter gone while it
      // loaded: with no file, the hooks would never tell the session. A run
      // that lost standard error is told the same way, since nobody asked it
      // to stop and whoever read it may be gone (#293). Another
      // run's promise read just before the write is left, since it may be a
      // later run's; the check is no lock (#264).
      await this.#promise(CALL_TIMEOUT_DEFAULT, { state: "listening", others: "kept" });
    } else {
      await this.#promise(LISTENER_REARM_MS - LISTENER_GRACE_MS, { state: "ended", others: "replaced" });
    }
    return exit;
  }

  // Keeps the promise to write again within the time given and the grace. A
  // file the file system refuses is told once, and listening goes on: the
  // listener matters more than the hooks' word of its end.
  // A listener that said it ended is told only once its time to be armed again has passed, whatever its process.
  // Says whether another run took this one's place, which it reads before each call and each wait, so a run taken
  // over makes no call once it knows and its caller ends it (#348); the promise kept is then the later run's, and
  // this run keeps nothing more, its end included.
  async #promise(
    milliseconds: number,
    how: {
      readonly state: "listening" | "ended";
      readonly others: "replaced" | "kept";
    } = { state: "listening", others: "replaced" },
  ): Promise<boolean> {
    const { state, others } = how;
    try {
      if (state === "listening" && others === "replaced" && (await this.#takenOver())) return true;
      await keepListener({
        home: this.#session.home,
        session: this.#state,
        id: this.#id,
        others,
        until: this.#io.now() + milliseconds + LISTENER_GRACE_MS,
        machine: this.#io.machine.name,
        process: this.#io.machine.process,
        state,
        within: milliseconds,
      });
      if (state === "listening" && others === "replaced") this.#keptListening = true;
    } catch (error) {
      if (!isFileSystemError(error)) throw error;
      this.#promiseNotKept(error);
    }
    return false;
  }

  /**
   * Whether another run of this session, running on this machine, has kept its
   * promise in place of this run's, in a home whose position is bound to a
   * session (25 Dec 2026, #348). The kit arms plain `listen`, which runs until
   * a signal, so a run left behind by a resume, with nobody reading what it
   * prints, would go on renewing as listening once the run armed after it had
   * ended, and the hooks would never tell the session its listener stopped.
   * The run armed later wins: its first promise replaces the earlier run's,
   * which this run, having kept one, meets before its next call or wait, or
   * once a receive answers, and ends there, printing and keeping nothing of that answer, so the mail is left for
   * the run that took its place, and saying it was taken over. A run
   * that has kept none yet passes over what it finds, so a run armed after another takes its place; the read and
   * the write are no lock, so an earlier run that writes just after a later run's first promise ends that run
   * instead, which arming again mends. A home no session is
   * bound to is left as it was, since two sessions sharing it may each arm a
   * listener of their own, which would end each other in turn.
   */
  async #takenOver(): Promise<boolean> {
    if (!this.#keptListening) return false;
    const { home } = this.#session;
    if ((await readBinding(home, this.#state)) === undefined) return false;
    const kept = await readListener(home, this.#state);
    const { machine } = this.#io;
    const taken =
      kept !== undefined &&
      // Equivalent to the process check while one process runs one listen, as every run does: kept for the day a
      // process runs two.
      kept.id !== this.#id &&
      kept.state === "listening" &&
      kept.machine !== "" &&
      kept.machine === machine.name &&
      kept.process !== machine.process &&
      machine.running(kept.process) === "running";
    if (taken) this.#replaced = true;
    return taken;
  }

  #promiseNotKept(error: unknown): void {
    if (this.#promiseFailed) return;
    this.#promiseFailed = true;
    this.#io.stderr(
      this.#json
        ? `${JSON.stringify({ warning: { code: "listener_not_kept", reason: errorCode(error) } })}\n`
        : `politburo: that this listener is running could not be kept beside the session's state (${errorCode(error)}): it is tried again at each step, and until it is kept the hooks may tell the agent it ended, or not tell it when it does.\n`,
    );
  }

  async #listen(): Promise<ExitCode> {
    // A charter asked for by an earlier run and never told, or told on a line
    // that may not have reached anyone: the server has stopped telling, so it
    // is fetched before anything else.
    this.#charterDue = await charterDue(this.#session.home, this.#state);
    for (;;) {
      if (this.#io.interrupt.aborted) return EXIT.ok;
      if (this.#charterDue && !this.#receiveOwed) {
        // A charter fetched by a run taken over would be told to nobody, and its mark taken away (#348). Untested: a
        // run reaches a due charter after its first promise only after a fetch that failed, which no test stages.
        if (await this.#promise(CALL_TIMEOUT_DEFAULT)) return EXIT.ok;
        const told = await this.#charterChanged();
        if (told.kind === "end") return told.exit;
        // A line was printed, which ends a run made to end at the first.
        if (!this.#charterDue && this.#once) return EXIT.ok;
        continue;
      }
      // A line held back by its window is printed once the window has passed, however long the run has gone on.
      if (this.#caughtUp && this.#catchUpAgainAt !== undefined && this.#io.now() >= this.#catchUpAgainAt) {
        this.#caughtUp = false;
        this.#catchUpAgainAt = undefined;
      }
      const turn = this.#needsToken()
        ? await this.#renew()
        : this.#caughtUp || this.#receiveBeforeCatchUp
          ? await this.#receive()
          : await this.#catchUp();
      if (turn.kind === "end") return turn.exit;
    }
  }

  // A token the server refused, or one that runs out before a hold of the whole
  // wait would end, since the server holds a listener no longer than its token.
  // A token just issued is used once whatever this machine's clock says of it:
  // a clock far ahead of the server's would otherwise ask for token after token.
  #needsToken(): boolean {
    if (this.#refused) return true;
    return !this.#fresh && this.#state.mailboxToken.validUntil - this.#io.now() < this.#wait;
  }

  async #renew(): Promise<Turn> {
    const { server, credential, home } = this.#session;
    // A listener armed again after a day renews first, while the file holds the last run's lapsed promise.
    // One bound for the call and for what its failure counts toward an outage, so the two cannot part.
    const limit = CALL_TIMEOUT_DEFAULT;
    if (await this.#promise(limit)) return TAKEN_OVER;
    const started = this.#io.now();
    // The session token, not the mailbox token: only a session may be issued one.
    const result = await call({
      server,
      operation: "issue_mailbox_token",
      body: {},
      credential,
      answer: issuedMailboxTokenAnswer,
      timeout: limit,
      signal: this.#io.interrupt,
    });
    if (result.kind !== "ok") return this.#failed(result, { timing: this.#timing(started), counter: "receive", limit });
    const answered = await this.#answered();
    if (answered !== undefined) return answered;
    // A drain the renewal's answer told is said before the token is kept, since a token that cannot be kept ends
    // the run before any receive could tell it.
    if (result.drainTold === true) {
      const closed = await this.#drain(result.drainDeadline);
      if (closed !== undefined) return closed;
    }
    const mailboxToken = { text: new Secret(result.value.text), validUntil: result.value.validUntil };
    const kept = await keepMailboxToken({ home, state: this.#session.state, mailboxToken });
    if (kept.kind !== "kept") return this.#notKept(kept, "the new mailbox token");
    this.#state = { ...this.#state, mailboxToken };
    this.#fresh = true;
    this.#refused = false;
    return AGAIN;
  }

  async #receive(): Promise<Turn> {
    const { server } = this.#session;
    this.#receiveOwed = false;
    this.#receiveBeforeCatchUp = false;
    // The call lasts as long as its hold, and then as long as any other call; its failure counts no more.
    const limit = this.#wait + CALL_TIMEOUT_DEFAULT;
    if (await this.#promise(limit)) return TAKEN_OVER;
    const started = this.#io.now();
    const result = await call({
      server,
      operation: "receive",
      body: { topology: this.#state.topology, after: this.#state.cursor, wait: this.#wait },
      credential: { kind: "bearer", token: this.#state.mailboxToken.text },
      answer: receivedAnswer,
      timeout: limit,
      signal: this.#io.interrupt,
    });
    // Measured before anything is kept, which takes time of its own.
    const timing = this.#timing(started);
    const fresh = this.#fresh;
    this.#fresh = false;
    if (result.kind !== "ok") {
      if (result.kind === "refused" && result.code === "mailbox_token_invalid" && !fresh) {
        this.#refused = true;
        return (await this.#answered()) ?? AGAIN;
      }
      return this.#failed(result, { timing, counter: "receive", limit });
    }
    // Taken over during the hold: the mail is left for the run that took this one's place, its cursor unmoved.
    if (await this.#takenOver()) return TAKEN_OVER;
    // Said before anything the answer brings: the server answered again, which a refused token shows as well as mail.
    const answered = await this.#answered();
    if (answered !== undefined) return answered;
    const { notices, returns, next } = result.value;
    // The drain before the charter, which can end the turn before anything
    // else is printed: telling it takes no fetch, and a charter that cannot
    // be fetched or kept would otherwise keep it from the session.
    if (result.drainTold === true) {
      const closed = await this.#drain(result.drainDeadline);
      if (closed !== undefined) return closed;
    }
    // Then the charter, so mail in the same answer is read under the charter
    // it was sent under. A fetch that ends listen, or one that failed and is
    // to be asked again, keeps no cursor, so the notices come again with the
    // next receive, after the charter.
    if (result.charterChanged === true) {
      this.#charterDue = true;
      const told = await this.#charterChanged();
      // A fetch failing past the cap leaves the charter due and lets the
      // notices through, so the server telling on every receive holds no mail.
      if (told.kind === "end" || (this.#charterDue && !this.#receiveOwed)) return told;
    }
    // Notices and returns in the mailbox's order, each cursor kept once its line is printed.
    const mail = mailInOrder(notices, returns);
    for (const each of mail) {
      // One this run printed at its catch-up, a return kept past the cursor kept, is not printed again, though its cursor is kept.
      if (!this.#printed.has(deliveryOf(each))) {
        const printed = await this.#print(each);
        if (printed !== "written") return this.#unwritten(printed.unwritten);
        this.#printed = new Set([...this.#printed, deliveryOf(each)]);
        // Kept for the next run to print again until it is fetched, since a return has no ack (#523).
        if (each.kind === "returned") {
          const shown = await this.#keepReturnShown(each.returned);
          if (shown.kind !== "kept") return this.#notKept(shown, "a return printed");
        }
      }
      const kept = await this.#keepCursor(cursorOf(each));
      if (kept.kind === "end") return kept;
    }
    const kept = await this.#keepCursor(next);
    if (kept.kind === "end") return kept;
    // The server answers at once a session it tells, so an answer that told
    // it is no sign of a busy host, mail or none.
    if (mail.length > 0 || result.charterChanged === true) {
      this.#failures = 0;
      return this.#once ? { kind: "end", exit: EXIT.ok } : AGAIN;
    }
    if (timing.ran >= HELD_MIN) {
      this.#failures = 0;
      return AGAIN;
    }
    return this.#backOff({
      code: "not_held",
      line: "the server answered at once with no mail, which a busy host does",
      timing,
      counter: "receive",
    });
  }

  /**
   * Prints again, once a run and before its first receive, each notice
   * through the cursor that this session has not acked, as the server lists them, and
   * each return printed and not yet fetched, but for those printed again
   * within {@link LISTENER_REARM_MS} (#523): a notice printed as a run
   * stopped, or lost behind a filter, reached nobody, and the cursor kept
   * past it meant no receive gave it again. Only a showing again starts the
   * window, so a notice printed just before its run stopped comes back at
   * once, and an agent that arms its listener after each `--once` is not shown
   * the same one at every arming. What was shown again is kept after its line
   * is written; one that cannot be kept costs only a line shown again sooner.
   * A server from before #523 has no route for the list, and nothing is
   * listed. A run made to end at its first line ends once this printed one.
   * A run that goes on catches up again once the earliest window that held a
   * line back has passed, at its next turn, and prints no line it printed
   * already; a catch-up that fails gives way to a receive and is tried again
   * after it.
   */
  async #catchUp(): Promise<Turn> {
    const { server, home } = this.#session;
    const limit = CALL_TIMEOUT_DEFAULT;
    const through = this.#state.cursor;
    const listed: Notice[] = [];
    // A server from before #523 lists nothing, which says nothing of what was acked.
    let listing: "listed" | "no_route" = "listed";
    for (let after = 0; after < through; ) {
      if (await this.#promise(limit)) return TAKEN_OVER;
      const started = this.#io.now();
      const result = await call({
        server,
        operation: "list_unacked",
        body: { topology: this.#state.topology, after, through },
        credential: { kind: "bearer", token: this.#state.mailboxToken.text },
        answer: listedUnackedAnswer,
        timeout: limit,
        signal: this.#io.interrupt,
      });
      const timing = this.#timing(started);
      const fresh = this.#fresh;
      this.#fresh = false;
      if (result.kind !== "ok") {
        if (result.kind === "refused" && result.code === "route_unknown") {
          listing = "no_route";
          break;
        }
        if (result.kind === "refused" && result.code === "mailbox_token_invalid" && !fresh) {
          this.#refused = true;
          return (await this.#answered()) ?? AGAIN;
        }
        // Shown, and a receive made before it is tried again, so a list that keeps failing holds back no new mail.
        this.#receiveBeforeCatchUp = true;
        return this.#failed(result, { timing, counter: "receive", limit });
      }
      if (await this.#takenOver()) return TAKEN_OVER;
      const answered = await this.#answered();
      if (answered !== undefined) return answered;
      if (result.drainTold === true) {
        const closed = await this.#drain(result.drainDeadline);
        if (closed !== undefined) return closed;
      }
      listed.push(...result.value.notices);
      if (!result.value.more) break;
      after = result.value.next;
    }
    const now = this.#io.now();
    // What is kept holds only the notices this list gave, so an acked one's time goes with it.
    const given = new Set(listed.map((notice) => notice.delivery));
    if (listing === "listed") {
      await changeShown({
        home,
        session: this.#state,
        change: (shown) => {
          const kept = Object.entries(shown.notices).filter(([delivery]) => given.has(delivery));
          return kept.length === Object.keys(shown.notices).length
            ? shown
            : { ...shown, notices: Object.fromEntries(kept) };
        },
      });
    }
    const before = await readShown(home, this.#state);
    // A clock gone back past a showing counts as the window passed, so it holds nothing back for ever.
    const due = (at: number | undefined): boolean => at === undefined || now < at || now - at >= LISTENER_REARM_MS;
    const notPrinted = (delivery: string): boolean => !this.#printed.has(delivery);
    const notices = listed.filter((notice) => notPrinted(notice.delivery));
    const returns = before.returns.filter((returned) => notPrinted(returned.delivery));
    // The earliest a line held back by its window may be printed, when the run catches up again.
    const heldUntil = [
      ...notices.map((notice) => before.notices[notice.delivery]),
      ...returns.map((returned) => returned.shownAgain),
    ]
      .filter((at): at is number => at !== undefined && !due(at))
      .map((at) => at + LISTENER_REARM_MS);
    this.#catchUpAgainAt = heldUntil.length === 0 ? undefined : Math.min(...heldUntil);
    const mail = mailInOrder(
      notices.filter((notice) => due(before.notices[notice.delivery])),
      returns
        .filter((returned) => due(returned.shownAgain))
        .map(({ delivery, message, cursor }): Returned => ({ delivery, message, cursor })),
    );
    for (const each of mail) {
      const printed = await this.#print(each);
      if (printed !== "written") return this.#unwritten(printed.unwritten);
      const delivery = deliveryOf(each);
      this.#printed = new Set([...this.#printed, delivery]);
      // Read again before each write, and only this line's entry changed, so a fetch-return meanwhile is not undone.
      await changeShown({
        home,
        session: this.#state,
        change: (shown) =>
          each.kind === "notice"
            ? { ...shown, notices: { ...shown.notices, [delivery]: now } }
            : {
                ...shown,
                returns: shown.returns.map((kept) =>
                  kept.delivery === delivery ? { ...kept, shownAgain: now } : kept,
                ),
              },
      });
    }
    this.#caughtUp = true;
    if (mail.length === 0) return AGAIN;
    this.#failures = 0;
    return this.#once ? { kind: "end", exit: EXIT.ok } : AGAIN;
  }

  // A return printed is kept until fetch-return fetches it, so the next run prints it again (#523).
  // One not kept ends the run before its cursor is, so the next receive gives it again.
  async #keepReturnShown(returned: Returned): Promise<StateKept> {
    const { delivery, message, cursor } = returned;
    return changeShown({
      home: this.#session.home,
      session: this.#state,
      change: (shown) => printedReturn(shown, { delivery, message, cursor }),
    });
  }

  // Says the position drains, once a run, from whichever answer tells it first, with the limit that answer gave.
  async #drain(limit: DrainDeadline | undefined): Promise<Turn | undefined> {
    if (this.#drainPrinted) return undefined;
    const line = this.#json
      ? visibleJson(
          limit === undefined
            ? { draining: true }
            : { draining: true, drainEndsBy: limit.endsBy, drainLeft: limit.left },
        )
      : drainingLine(limit);
    const printed = await this.#io.print(`${line}\n`);
    if (printed !== "written") return this.#unwritten(printed.unwritten);
    this.#drainPrinted = true;
    return undefined;
  }

  // The server told the session its charter changed, or an earlier run left
  // it due: fetch and keep the new one, as fetch-charter does, and print a
  // line that says so. A charter that was handed over is told even when it
  // could not be kept, since the server will not tell it again, and stays
  // due; one that could not be kept ends listen, and so does each later run,
  // after its line and before any receive, until it can be kept: mail waits,
  // as it does for a cursor that cannot be kept, which the same folder holds.
  // A failure backs off as a failed receive does and leaves the charter due,
  // to be asked for again before the next receive, or after it once the
  // backoff has reached its cap. It is no longer due only once its line is
  // written.
  async #charterChanged(): Promise<Turn> {
    const { home } = this.#session;
    const started = this.#io.now();
    const obtained = await obtainCharter(this.#io, {
      session: this.#session,
      json: this.#json,
      attempts: { kind: "single", signal: this.#io.interrupt },
      otherSession: "stop",
    });
    switch (obtained.kind) {
      case "failed":
        return this.#failed(obtained.failure, {
          timing: this.#timing(started),
          counter: "charter",
          // The fetch takes the client's own timeout, which obtainCharter leaves as it is.
          limit: CALL_TIMEOUT_DEFAULT,
        });
      case "obtained": {
        const answered = await this.#answered();
        if (answered !== undefined) return answered;
        // A drain the fetch's answer told is said before the charter's line, which may end the run: a charter
        // already due that cannot be kept ends every run here, before any receive could tell it. An output that
        // closed on the drain's line ends the run there, or the charter's line meets it and says it closed again.
        if (obtained.drainTold === true) {
          const closed = await this.#drain(obtained.drainDeadline);
          if (closed !== undefined) return closed;
        }
        const { version, printed } = obtained;
        const kept = obtained.exit === EXIT.ok;
        // A later charter standing is kept even when the state no longer reads, so the JSON says it is (#250),
        // which of the two the line is about, and whether the state still reads, without which listen ends.
        const line = this.#json
          ? visibleJson({
              charter: { changed: true, version, kept: kept || printed === "standing", printed, state: obtained.state },
            })
          : kept
            ? charterChangedLine(version)
            : printed === "standing"
              ? charterStandingLine(version, this.#io.cli)
              : obtained.state === "unread"
                ? charterUnreadLine(version, this.#io.cli)
                : charterNotKeptLine(version);
        const printedLine = await this.#io.print(`${line}\n`);
        if (printedLine !== "written") return this.#unwritten(printedLine.unwritten);
        if (!kept) return { kind: "end", exit: obtained.exit };
        await clearCharterDue(home, this.#state);
        this.#charterDue = false;
        this.#charterFailures = 0;
        this.#receiveOwed = false;
        this.#failures = 0;
        return AGAIN;
      }
      case "ended":
        return { kind: "end", exit: obtained.exit };
      default:
        return unreachable(obtained);
    }
  }

  // When a call that began at `started` ended, by this machine's clock, and how long it ran.
  #timing(started: number): CallTiming {
    const at = this.#io.now();
    return { at, ran: at - started };
  }

  // A return in JSON is under a key of its own, so a reader that takes each object for a notice is not misled.
  #print(mail: Mail): Promise<Printed> {
    if (mail.kind === "returned") {
      return this.#io.print(
        this.#json ? `${visibleJson({ returned: mail.returned })}\n` : `${returnedLine(mail.returned)}\n`,
      );
    }
    return this.#io.print(this.#json ? `${visibleJson(mail.notice)}\n` : `${noticeLine(mail.notice)}\n`);
  }

  // A line that did not leave the process may not have reached anyone: its cursor is not kept. The
  // reason is the system's, such as `EPIPE` for a reader gone or `ENOSPC` for a full disk.
  #unwritten(reason: string): Turn {
    this.#io.stderr(
      this.#json
        ? `${JSON.stringify({ error: { code: "output_closed", reason } })}\n`
        : `politburo: a line could not be written to standard output (${reason}); no cursor was kept for it. Run listen again.\n`,
    );
    return { kind: "end", exit: EXIT.fault };
  }

  async #keepCursor(cursor: number): Promise<Turn> {
    const kept = await keepCursor({ home: this.#session.home, state: this.#session.state, cursor });
    if (kept.kind !== "kept") return this.#notKept(kept, "the cursor");
    if (cursor > this.#state.cursor) this.#state = { ...this.#state, cursor };
    return AGAIN;
  }

  // A failure that ends listen, or one it waits out: a fault or a network
  // failure, after which asking again may find the server answering. One that
  // came from the interrupt ends it cleanly: the cursor was kept already.
  // A failure of a receive or a renewal waits by `#failures`, and one of a
  // charter's fetch by `#charterFailures`.
  async #failed(
    result: Exclude<CallResult<unknown>, { readonly kind: "ok" }>,
    how: {
      readonly timing: CallTiming;
      readonly counter: "receive" | "charter";
      // The longest the call may run: a receive's wait and the client's timeout, any other call the timeout alone.
      readonly limit: number;
    },
  ): Promise<Turn> {
    const { timing, counter, limit } = how;
    if (this.#io.interrupt.aborted) return { kind: "end", exit: EXIT.ok };
    switch (result.kind) {
      case "stop":
        await keepStopTold(this.#io, {
          home: this.#session.home,
          session: this.#session.state,
          code: result.code,
          json: this.#json,
        });
        return {
          kind: "end",
          exit: failCall(this.#io, { json: this.#json, failure: result, caller: "session", timing }),
        };
      case "refused":
        return {
          kind: "end",
          exit: failCall(this.#io, { json: this.#json, failure: result, caller: "session", timing }),
        };
      case "fault":
        this.#failedFor(timing, limit);
        return this.#backOff({
          code: "fault",
          line: `the server failed: ${result.reason}`,
          failure: result,
          timing,
          counter,
        });
      case "network":
        this.#failedFor(timing, limit);
        return this.#backOff({ code: "network", line: result.reason, failure: result, timing, counter });
      default:
        return unreachable(result);
    }
  }

  // Counts one more failure on the counter given and returns the wait it makes.
  // A charter's fetch whose wait has reached the cap owes a receive first.
  #counted(counter: "receive" | "charter"): number {
    switch (counter) {
      case "receive":
        this.#failures += 1;
        return backoff(this.#failures);
      case "charter": {
        this.#charterFailures += 1;
        const milliseconds = backoff(this.#charterFailures);
        this.#receiveOwed = milliseconds === BACKOFF_MAX;
        return milliseconds;
      }
      default:
        return unreachable(counter);
    }
  }

  async #backOff(why: {
    readonly code: "fault" | "network" | "not_held";
    readonly line: string;
    readonly failure?: CallFailure;
    readonly timing: CallTiming;
    readonly counter: "receive" | "charter";
  }): Promise<Turn> {
    const counted = this.#counted(why.counter);
    // An answer that did not hold is an answer, which ended any outage, so only a fault or a network failure finds one.
    const failing = this.#failingFor;
    if (failing !== undefined && !this.#failingTold && failing >= OUTAGE_AFTER_MS) {
      const line = this.#json
        ? visibleJson({ server: { failing: true, seconds: Math.trunc(failing / 1_000) } })
        : serverFailingLine({ afterMs: OUTAGE_AFTER_MS, everyMs: OUTAGE_ASK_EVERY_MS });
      const printed = await this.#io.print(`${line}\n`);
      if (printed !== "written") return this.#unwritten(printed.unwritten);
      this.#failingTold = true;
    }
    const milliseconds = failing !== undefined && this.#failingTold ? OUTAGE_ASK_EVERY_MS : counted;
    const failure = why.failure?.kind === "fault" ? { status: why.failure.status, reason: why.failure.reason } : {};
    const network = why.failure?.kind === "network" ? { reason: why.failure.reason } : {};
    this.#io.stderr(
      this.#json
        ? `${JSON.stringify({ ...timingFields(why.timing), waiting: { code: why.code, ...failure, ...network, milliseconds } })}\n`
        : `${lineStart(why.timing)}${why.line}; asking again in ${milliseconds / 1_000} s.\n`,
    );
    if (await this.#promise(milliseconds)) return TAKEN_OVER;
    await this.#io.sleep(milliseconds);
    if (this.#failingFor !== undefined) this.#failingFor += milliseconds;
    return AGAIN;
  }

  // Counts a failed call's time toward an outage: what it ran, never less
  // than nothing for a clock that went back, nor more than `limit`, the
  // longest that call may run, for a machine that slept during it.
  #failedFor(timing: CallTiming, limit: number): void {
    const ran = Math.min(Math.max(0, timing.ran), limit);
    this.#failingFor = (this.#failingFor ?? 0) + ran;
  }

  // The server answered a call: an outage, if one was running, is over, and
  // said to be once its line was printed. Returns the end of the run when
  // that line could not be written.
  async #answered(): Promise<Turn | undefined> {
    this.#failingFor = undefined;
    if (!this.#failingTold) return undefined;
    const line = this.#json ? visibleJson({ server: { answering: true } }) : SERVER_ANSWERING_LINE;
    const printed = await this.#io.print(`${line}\n`);
    if (printed !== "written") return this.#unwritten(printed.unwritten);
    this.#failingTold = false;
    return undefined;
  }

  #notKept(kept: Exclude<StateKept, { readonly kind: "kept" }>, what: string): Turn {
    switch (kept.kind) {
      case "replaced":
        // A later enrol of the position: this session must stop, as the server would say.
        return {
          kind: "end",
          exit: failCall(this.#io, {
            json: this.#json,
            failure: { kind: "stop", code: "session_replaced" },
            caller: "session",
          }),
        };
      case "not_kept":
        this.#io.stderr(
          this.#json
            ? `${JSON.stringify({ error: { code: "state_not_kept", reason: kept.reason } })}\n`
            : `politburo: ${what} could not be kept in the session's state (${kept.reason}). Run listen again, or ${reportInAgainAs(this.#io.cli)}.\n`,
        );
        return { kind: "end", exit: EXIT.fault };
      default:
        return unreachable(kept);
    }
  }
}
