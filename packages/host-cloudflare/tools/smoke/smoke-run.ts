import {
  appliedTopologyAnswer,
  fetchedAnswer,
  issuedEnrolmentCodeAnswer,
  receivedAnswer,
  reportedInAnswer,
  sentAnswer,
} from "@politburo/core";

// The smoke run's steps, written with web-standard APIs alone, so the same
// run is made by `smoke.ts` from Node over real HTTP and by a test in the
// Workers runtime through the Worker's own `fetch`. See `smoke.ts` for what
// it checks and how to run it.

/**
 * How long the run waits for a hold to be taken, or for a hold that should be
 * gone to act, before its next request. A receive with no mail first asks to
 * wait twice this long, which shows the deployment holds at all and measures
 * the round trip; a round trip longer than half the pause fails the run, as
 * its pauses could not then be trusted to cover a request reaching its hold.
 */
const PAUSE_MS = 1_000;
/** The wait a listener asks for: longer than any pause, and capped by the deployment's own limit. */
const LISTEN_WAIT_MS = 30_000;

/** The header through which the Worker tells the owner its configuration has no directory, as `directory-told.ts` names it. */
export const DIRECTORY_HEADER_READ = "politburo-directory";

/**
 * What the run tells the owner of a deployment whose configuration has no
 * directory: that it is missing, and what to add. The same words will refuse
 * `person add` on such a deployment (the owners' ruling on #420, 26 Dec 2026).
 */
export const DIRECTORY_MISSING_NOTE =
  'This deployment\'s configuration has no directory of its people: the Worker was given no DIRECTORY binding. It works as before, but people other than the owner can be added only once it has one. Add the binding { "name": "DIRECTORY", "class_name": "DirectoryObject" } to durable_objects.bindings and the migration { "tag": "v2", "new_sqlite_classes": ["DirectoryObject"] } to migrations in the deployment\'s own Wrangler file, as wrangler.deploy.example.jsonc in packages/host-cloudflare shows, then deploy again.';

/** The one thing the run asks of its platform: `fetch`, or a stand-in with its shape. */
export type SmokeFetch = (url: string, init: RequestInit) => Promise<Response>;

export type SmokeSettings = {
  readonly fetch: SmokeFetch;
  /** The Worker's origin: requests go to `<origin>/w/<workspace>/v1/<operation>`, and any path it has is ignored. */
  readonly baseUrl: string;
  readonly workspace: string;
  readonly ownerToken: string;
  /** Prints one line of the record. */
  readonly print: (line: string) => void;
  /**
   * Prints a line for the owner alone, apart from the record: what the Worker
   * told only the owner, such as a missing directory. The record is for
   * pasting into a pull request, and the repository is public.
   */
  readonly tellOwner: (line: string) => void;
  /** The pause between requests that must not overlap, in milliseconds; {@link PAUSE_MS} when absent. Tests shorten it. */
  readonly pauseMs?: number;
  /**
   * The clock the run measures with, in milliseconds; `performance.now` when
   * absent. A test gives its own to set the round trip the bound is judged on.
   */
  readonly now?: () => number;
};

/** Whether every step passed. The record says which step failed and why. */
export type SmokeOutcome = "passed" | "failed";

/** How the record names a session, and how its command ids do. */
type Named = { readonly name: string; readonly key: string };

type Answer = { readonly status: number; readonly body: unknown };

/** A step's check failed: the reason says what was expected and what came, and holds no credential. */
class StepFailed extends Error {}

/** An answer that is not JSON, such as a platform's own error page. */
class NotJson extends StepFailed {
  readonly status: number;

  constructor(operation: string, status: number) {
    super(`the answer to ${operation} is not JSON (status ${status})`);
    this.status = status;
  }
}

/** Unwinds the run after a failed step's row and reason are printed. */
class RunStopped extends Error {}

/** A schema the route's answer parses by: the core's exported answer schemas have this shape. */
type AnswerSchema<T> = {
  readonly safeParse: (value: unknown) => { readonly success: true; readonly data: T } | { readonly success: false };
};

/**
 * Runs the minimum version end to end against the Worker at `baseUrl`, in
 * `workspace`, as its owner, printing a record of each step. Stops at the
 * first step that fails. Never prints a token, a code, the owner token or
 * the base URL.
 */
export async function runSmoke(settings: SmokeSettings): Promise<SmokeOutcome> {
  const { workspace, ownerToken, print, tellOwner } = settings;
  const pauseMs = settings.pauseMs ?? PAUSE_MS;
  const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, pauseMs));
  const now = settings.now ?? ((): number => performance.now());
  const base = new URL(settings.baseUrl);
  const baseUrl = base.origin;
  const run = `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
  const topology = `smoke-${run}`;
  const answers: string[] = [];
  let count = 0;
  let passed = 0;
  let reached = false;
  // Whether mail the lead sent may still wait unread: a deployment that tells a person of mail nobody
  // asked for tells of it a while after the run, so the record says so when the run stops with it left.
  // It is set before each send, since a send whose answer was lost may still have been stored, and
  // cleared by the receipt ack, after which the mail is no longer unread for the worker's session.
  let mailLeft = false;
  // Whether the Worker told the owner its configuration has no directory (#420): said once, in the footer,
  // whether the run passed or not, since such a deployment works as before and nothing else shows it.
  let directoryMissing = false;
  // The first listener's receive is still waiting if a step fails before its answer is read: ended then, so nothing is left open.
  const listening = new AbortController();

  /** Sends `body` to an operation of the workspace as JSON, and reads the answer, which must be JSON. */
  async function request(
    authorization: string | undefined,
    sent: { readonly operation: string; readonly body: unknown; readonly signal?: AbortSignal },
  ): Promise<Answer> {
    const response = await settings.fetch(`${baseUrl}/w/${workspace}/v1/${sent.operation}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(authorization === undefined ? {} : { authorization }) },
      body: JSON.stringify(sent.body),
      // The Worker never redirects, and following one would resend a code or a token elsewhere.
      redirect: "manual",
      ...(sent.signal === undefined ? {} : { signal: sent.signal }),
    });
    reached = true;
    if (response.headers.get(DIRECTORY_HEADER_READ) === "missing") directoryMissing = true;
    const text = await response.text();
    try {
      return { status: response.status, body: JSON.parse(text) };
    } catch {
      throw new NotJson(sent.operation, response.status);
    }
  }

  /** A request whose answer the current step's row names by its status and error code. */
  async function post(
    authorization: string | undefined,
    sent: { readonly operation: string; readonly body: unknown; readonly signal?: AbortSignal },
  ): Promise<Answer> {
    try {
      const answer = await request(authorization, sent);
      answers.push(describe(answer));
      return answer;
    } catch (error) {
      if (error instanceof NotJson) answers.push(`${error.status} (not JSON)`);
      throw error;
    }
  }

  /** Runs one step and prints its row; at a failure prints the reason and stops the run. */
  async function step<T>(name: string, work: () => Promise<T>): Promise<T> {
    count += 1;
    answers.length = 0;
    const started = now();
    const row = (result: string): string =>
      `| ${count} | ${name} | ${result} | ${Math.round(now() - started)} ms | ${answers.join(", ") || "none"} |`;
    try {
      const value = await work();
      passed += 1;
      print(row("pass"));
      return value;
    } catch (error) {
      print(row("FAIL"));
      print("");
      // A platform's error message can name the host, which names the deployment.
      const reason = [base.host, base.hostname].reduce(
        (text, host) => text.replaceAll(host, "<host>"),
        reasonOf(error),
      );
      print(`Failed at step ${count}, "${name}": ${reason}.`);
      throw new RunStopped();
    }
  }

  const owner = `Owner ${ownerToken}`;
  const bearer = (token: string): string => `Bearer ${token}`;

  print("## Smoke run");
  print("");
  print(`Run ${run}, started ${new Date().toISOString()}, in the workspace "${workspace}".`);
  print("");
  print("| # | Step | Result | Took | Answers |");
  print("| --- | --- | --- | --- | --- |");

  try {
    const [leadPosition, workerPosition] = await step(
      "The owner applies a topology: the request reaches its workspace's object",
      async () => {
        const applied = resultOf(
          await post(owner, {
            operation: "apply_topology",
            body: {
              commandId: `${run}-apply`,
              topology,
              baseVersion: 0,
              document: { topology, teams: { smoke: { lead: { role: "lead" }, worker: { role: "worker" } } } },
            },
          }),
          appliedTopologyAnswer,
        );
        const positionOf = (key: string): string => {
          const found = applied.positions.find((position) => position.key === key);
          if (found === undefined) throw new StepFailed(`the topology has no position ${key}`);
          return found.id;
        };
        return [positionOf("smoke/lead"), positionOf("smoke/worker")] as const;
      },
    );

    // `name` is how the record names the session, and `key` how its command ids do.
    const issue = (position: string, { name, key }: Named): Promise<string> =>
      step(`The owner issues an enrolment code for the ${name}`, async () => {
        const issued = resultOf(
          await post(owner, {
            operation: "issue_enrolment_code",
            body: { commandId: `${run}-issue-${key}`, topology, position },
          }),
          issuedEnrolmentCodeAnswer,
        );
        return issued.code;
      });
    const reportIn = ({
      code,
      as: { name, key },
      generation,
    }: {
      readonly code: string;
      readonly as: Named;
      readonly generation: number;
    }) =>
      step(`A session reports in as the ${name}, generation ${generation}`, async () => {
        const reported = resultOf(
          await post(undefined, { operation: "report_in", body: { commandId: `${run}-report-${key}`, code } }),
          reportedInAnswer,
        );
        check(reported.generation === generation, `expected generation ${generation}, got ${reported.generation}`);
        return reported;
      });
    const send = async ({ from, key, body }: { readonly from: string; readonly key: string; readonly body: string }) =>
      resultOf(
        await post(bearer(from), {
          operation: "send",
          body: {
            commandId: `${run}-${key}`,
            topology,
            to: { kind: "position", position: workerPosition },
            kind: "direct",
            body,
          },
        }),
        sentAnswer,
      );

    const asLead = { name: "lead", key: "lead" };
    const asWorker = { name: "worker", key: "worker" };
    const asLeadAgain = { name: "lead again", key: "lead-again" };
    const lead = await reportIn({ code: await issue(leadPosition, asLead), as: asLead, generation: 1 });
    const worker = await reportIn({ code: await issue(workerPosition, asWorker), as: asWorker, generation: 1 });
    const listener = bearer(worker.mailboxToken.text);

    await step("A receive with no mail is held for the wait it asked, then answered empty", async () => {
      const wait = 2 * pauseMs;
      const started = now();
      const got = resultOf(
        await post(listener, { operation: "receive", body: { topology, after: worker.mail.next, wait } }),
        receivedAnswer,
      );
      const took = now() - started;
      check(got.notices.length === 0, `expected no notice, got ${got.notices.length}`);
      check(took >= wait, `answered after ${Math.round(took)} ms, before the ${wait} ms it asked to wait`);
      const roundTrip = took - wait;
      answers.push(`held ${Math.round(took)} ms`);
      check(
        2 * roundTrip <= pauseMs,
        `the round trip, ${Math.round(roundTrip)} ms, is more than half the run's pause of ${pauseMs} ms`,
      );
    });

    // The worker's listener asks to wait. Its answer is read, and named in the
    // record, in a later step; it is settled at once, so a failure before then
    // is no unhandled rejection.
    const listenedAt = now();
    const heard = request(listener, {
      operation: "receive",
      body: { topology, after: worker.mail.next, wait: LISTEN_WAIT_MS },
      signal: listening.signal,
    }).then(
      (answer) => ({ answer, at: now() }),
      (error: unknown) => ({ error }),
    );
    await pause();

    const first = `Smoke run ${run}: the first message.`;
    // The receive may be answered before the send's own answer arrives, but never before the send goes.
    const sendingAt = now();
    mailLeft = true;
    const sent = await step("The lead sends to the worker while the worker's listener waits", async () => {
      const answer = await send({ from: lead.token, key: "send", body: first });
      check(answer.deliveries.length === 1, `expected one delivery, got ${answer.deliveries.length}`);
      return { message: answer.message, delivery: answer.deliveries[0] ?? "" };
    });

    const received = await step("The worker's waiting receive is answered by the send", async () => {
      const outcome = await heard;
      if ("error" in outcome) throw outcome.error;
      answers.push(describe(outcome.answer));
      const got = resultOf(outcome.answer, receivedAnswer);
      check(
        got.notices.length === 1 && got.notices[0]?.delivery === sent.delivery,
        `expected the one notice of the send, got ${got.notices.length} notices`,
      );
      check(outcome.at >= sendingAt, "the receive answered before the send");
      answers.push(`answered after ${Math.round(outcome.at - listenedAt)} ms`);
      return got;
    });

    await step("The worker fetches the message", async () => {
      const fetched = resultOf(
        await post(bearer(worker.token), { operation: "fetch", body: { topology, delivery: sent.delivery } }),
        fetchedAnswer,
      );
      check(fetched.body === first, "the fetched body is not the body sent");
      check(
        fetched.sender.kind === "position" &&
          fetched.sender.position === leadPosition &&
          fetched.sender.generation === 1,
        "the fetched message's sender is not the lead's first session",
      );
    });

    // The worker acks a message's receipt and then its processing, which leaves it unread no more.
    const ackBoth = async ({
      delivery,
      which,
      key,
    }: {
      readonly delivery: string;
      readonly which: string;
      readonly key: string;
    }) => {
      for (const [operation, name, extra] of [
        ["ack_receipt", "receipt", {}],
        // As `ack --done` sends it: `finished`, which a server from before #296
        // requires, so the run reaches such a server as the CLI does.
        ["ack_processing", "processing", { outcome: "finished" }],
      ] as const) {
        await step(`The worker acks the ${which} message's ${name}`, async () => {
          const answer = await post(bearer(worker.token), {
            operation,
            body: { commandId: `${run}-${operation}${key}`, topology, delivery, ...extra },
          });
          check(answer.status === 200, `expected 200, got ${describe(answer)}`);
        });
        if (operation === "ack_receipt") mailLeft = false;
      }
    };
    await ackBoth({ delivery: sent.delivery, which: "first", key: "" });

    const leadAgain = await reportIn({ code: await issue(leadPosition, asLeadAgain), as: asLeadAgain, generation: 2 });

    await step("The first lead session's next call is told it was replaced", async () => {
      const answer = await post(bearer(lead.token), { operation: "receive", body: { topology, after: 0 } });
      check(
        answer.status === 401 && errorCode(answer.body) === "session_replaced" && stopOf(answer.body) === true,
        `expected 401 session_replaced with stop, got ${describe(answer)}`,
      );
    });

    await step("The worker's listener asks to wait, then disconnects during the hold", async () => {
      const going = new AbortController();
      const left = post(listener, {
        operation: "receive",
        body: { topology, after: received.next, wait: LISTEN_WAIT_MS },
        signal: going.signal,
      }).then(
        () => "answered",
        (error: unknown) => (error instanceof Error && error.name === "AbortError" ? "aborted" : error),
      );
      await pause();
      going.abort();
      const ended = await left;
      if (ended !== "aborted" && ended !== "answered") throw ended;
      check(ended === "aborted", "the receive was answered before the client went away");
      answers.push("disconnected");
      // Time for the platform to see the client go and release the hold.
      await pause();
    });

    mailLeft = true;
    const second = await step("The lead sends a second message after the disconnect", async () => {
      const answer = await send({
        from: leadAgain.token,
        key: "send-second",
        body: `Smoke run ${run}: the second message.`,
      });
      check(answer.deliveries.length === 1, `expected one delivery, got ${answer.deliveries.length}`);
      return answer.deliveries[0] ?? "";
    });

    await step("No handover was recorded for the listener that went away", async () => {
      // A hold still alive would have been ended by the send and served by now.
      await pause();
      const answer = await post(bearer(worker.token), {
        operation: "ack_receipt",
        body: { commandId: `${run}-ack-early`, topology, delivery: second },
      });
      // An ack the server accepted (200) took the message out of unread, so no telling can come of it.
      if (answer.status === 200) mailLeft = false;
      check(
        answer.status === 409 && errorCode(answer.body) === "delivery_not_handed_over",
        `expected 409 delivery_not_handed_over, got ${describe(answer)}`,
      );
    });

    await step("A receive from the same cursor returns the second message once", async () => {
      const got = resultOf(
        await post(listener, { operation: "receive", body: { topology, after: received.next } }),
        receivedAnswer,
      );
      check(
        got.notices.length === 1 && got.notices[0]?.delivery === second,
        `expected the one notice of the second send, got ${got.notices.length} notices`,
      );
    });

    // Last, once the disconnect's checks have passed: an ack before them would change what they read.
    await ackBoth({ delivery: second, which: "second", key: "-second" });
  } catch (error) {
    listening.abort();
    if (!(error instanceof RunStopped)) throw error;
    footer();
    return "failed";
  }

  print("");
  print(`All ${count} steps passed.`);
  print("");
  print(
    "The worker acked both messages as done, so the run leaves no mail unread for a deployment to tell a person of.",
  );
  footer();
  return "passed";

  // The owner's first request creates the workspace, whatever its answer, so
  // once a step has passed it exists, and once the Worker answered it may.
  function footer(): void {
    if (mailLeft) {
      print("");
      print(
        `The run stopped with mail whose receipt its worker had not acked, so a deployment with a webhook for telling people may, a while from now, tell a person that a position of the topology ${topology} has mail nobody asked for: that telling comes from this run.`,
      );
    }
    if (passed > 0) {
      print("");
      print(
        `The workspace "${workspace}" now exists on this deployment and holds this run's test data (topology ${topology}).`,
      );
    } else if (reached) {
      print("");
      print(
        `The workspace "${workspace}" may now exist on this deployment, if the Worker took the request as the owner's.`,
      );
    }
    // After the record's last line, so a person selecting the record on a terminal, where both streams show, leaves it out.
    if (directoryMissing) tellOwner(DIRECTORY_MISSING_NOTE);
  }
}

function errorCode(body: unknown): string | undefined {
  const error = fieldOf(body, "error");
  const code = fieldOf(error, "code");
  return typeof code === "string" ? code : undefined;
}

function stopOf(body: unknown): unknown {
  return fieldOf(fieldOf(body, "error"), "stop");
}

function fieldOf(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined;
}

/** An answer as the record and a reason name it: its status, and its error code when it has one. */
function describe(answer: Answer): string {
  const code = errorCode(answer.body);
  return code === undefined ? `${answer.status}` : `${answer.status} ${code}`;
}

/** The answer's result, which must parse by the route's own answer schema; anything else fails the step. */
function resultOf<T>(answer: Answer, schema: AnswerSchema<T>): T {
  if (answer.status !== 200 || !Object.hasOwn(Object(answer.body), "result")) {
    throw new StepFailed(`expected 200 with a result, got ${describe(answer)}`);
  }
  const parsed = schema.safeParse(fieldOf(answer.body, "result"));
  if (!parsed.success) throw new StepFailed("the result does not have the route's shape");
  return parsed.data;
}

function check(condition: boolean, reason: string): void {
  if (!condition) throw new StepFailed(reason);
}

/**
 * Why a step failed, as the record says it: a check's own reason, or the
 * error's name and message and its cause's code. The cause's message is left
 * out: Node's `fetch` names the host and address there.
 */
function reasonOf(error: unknown): string {
  if (error instanceof StepFailed) return error.message;
  if (!(error instanceof Error)) return String(error);
  const code = error.cause instanceof Error ? fieldOf(error.cause, "code") : undefined;
  return `${error.name}: ${error.message}${typeof code === "string" ? ` (${code})` : ""}`;
}
