import { isDeepStrictEqual } from "node:util";
import type { z } from "zod";
import type { StoredEvent } from "../../src/event/event.ts";
import type { CallContext } from "../../src/handler/call-context.ts";
import type { Host } from "../../src/host/host.ts";
import type { RefusalCode, Served } from "../../src/http-boundary/http-boundary.ts";
import type { DrainingSessionCall } from "../../src/http-caller/http-caller.ts";
import {
  ackedAnswer,
  appliedTopologyAnswer,
  drainEndedAnswer,
  fetchedAnswer,
  fetchedCharterAnswer,
  fetchedReturnAnswer,
  handedOverAnswer,
  heartbeatAnswer,
  issuedEnrolmentCodeAnswer,
  issuedMailboxTokenAnswer,
  issuedRoleInviteAnswer,
  listedPositionsAnswer,
  listedReturnsAnswer,
  listedSentAnswer,
  type OperationName,
  receivedAnswer,
  reportedInAnswer,
  roleBindingAnswer,
  sentAnswer,
  topologyPlanAnswer,
} from "../../src/http-operations/http-operations.ts";
import type { Route } from "../../src/http-route/http-route.ts";
import type { Caller } from "../../src/identity/identity.ts";
import type { DomainError } from "../../src/result/result.ts";
import type { SqlValue } from "../../src/storage/storage.ts";
import { instant } from "../../src/time/time.ts";
import { KEY } from "../enrolment-code/enrolment-code-world.ts";
import type { FakeHostParts } from "../fake-host.ts";
import { FakeIdentity, personAuthorization } from "../fake-identity.ts";
import { FakeSecrets } from "../fake-secrets.ts";
import { createHarness } from "../harness.ts";
import { GIVEN_AT, made } from "../topology/topology-world.ts";
import { holdReceive } from "../waiting-receive.ts";

// Requests over HTTP to one workspace, each answered by its own call through
// the harness, so the core is loaded afresh for every request and finds only
// what earlier requests committed. The host holds a credential key, and a test
// signs people in through `host.identity`.

export type Core = typeof import("../../src/index.ts");
type Boundary = typeof import("../../src/http-boundary/http-boundary.ts");

/**
 * An answer as a client reads it: the status, the parsed body and the
 * headers; and, as the host sees it beside the response, the wait to hold
 * first, when there is one.
 */
export type Answer = {
  readonly status: number;
  readonly body: unknown;
  readonly headers: Headers;
  readonly wait?: { readonly position: string; readonly longest: number };
};

/** The fake identity, counting the requests it was asked about. */
export class CountingIdentity extends FakeIdentity {
  asked = 0;

  override identify(request: Request): Promise<Caller> {
    this.asked += 1;
    return super.identify(request);
  }
}

export interface HttpWorld {
  /** The host's parts other than storage, to sign people in and read what was asked. */
  readonly host: FakeHostParts & { readonly identity: CountingIdentity };
  /** POSTs `body`, as JSON, to `/v1/<operation>`. */
  post(operation: string, body: unknown, options?: PostOptions): Promise<Answer>;
  /**
   * POSTs a receive and holds it as the fake host does (see `holdReceive`):
   * each ask is a request of its own through `serveHttp`, and `answered` is
   * told when each has answered, so a test acts only between calls.
   */
  receiveHeld(
    body: unknown,
    held: PostOptions & {
      readonly limit: (longest: number) => Promise<void>;
      readonly answered?: (ask: number) => void;
    },
  ): Promise<Answer>;
  /** Sends the request `make` builds, made inside the call, at `now`, 10 000 when absent. */
  send(make: () => Request, now?: number): Promise<Answer>;
  /**
   * Serves a request through a table of routes of the test's own, with what
   * each does with a draining session's token, which `table` builds from
   * freshly loaded modules.
   */
  serveRoutes(
    table: (loaded: RouteModules) => {
      readonly routes: { readonly [operation: string]: Route<DomainError & { readonly code: RefusalCode }> };
      readonly drainingSession: { readonly [operation: string]: DrainingSessionCall };
    },
    make: () => Request,
  ): Promise<Answer>;
  /** Runs `run` with the core's own modules and the host, in a call of its own at `now`, 10 000 when absent: for what no route does. */
  core<T>(run: (loaded: Core, host: Host, context: CallContext) => Promise<T>, now?: number): Promise<T>;
  /** The whole log, in log order. */
  log(): Promise<readonly StoredEvent[]>;
  /** The command ids of every stored outcome. */
  outcomeIds(): Promise<readonly SqlValue[]>;
  /** Every value in every table of the workspace's database, as a copy of it would hold them. */
  everyValue(): Promise<readonly SqlValue[]>;
  dispose(): void;
}

/** The modules a test's own routes are built from, loaded for one call. */
export type RouteModules = {
  readonly route: typeof import("../../src/http-route/http-route.ts");
  readonly caller: typeof import("../../src/http-caller/http-caller.ts");
  readonly result: typeof import("../../src/result/result.ts");
};

export type PostOptions = {
  /** The whole `Authorization` header. */
  readonly authorization?: string;
  /** A person's credential, sent the way the fake identity reads it. */
  readonly person?: string;
  readonly method?: string;
  /** The call's time; 10 000 when absent. */
  readonly now?: number;
  /** More request headers, such as one that says the client reads the charter header. */
  readonly headers?: Readonly<Record<string, string>>;
};

/** Where requests are sent. The host routes by workspace, so the core reads only the path. */
export const ORIGIN = "https://workspace.example.org";

export function httpWorld(): HttpWorld {
  const identity = new CountingIdentity();
  const harness = createHarness({ secrets: new FakeSecrets(new Map([["credential_key", KEY]])), identity });
  const core = (): Promise<Core> => import("../../src/index.ts");

  function call<M, T>(
    load: () => Promise<M>,
    run: (loaded: M, host: Parameters<Core["serveHttp"]>[0]["host"]) => Promise<T>,
  ): Promise<T> {
    return harness.call(
      async () => ({ core: await core(), module: await load() }),
      async ({ core: loaded, module }, host) => {
        await loaded.openWorkspace(host.storage, { at: GIVEN_AT });
        return run(module, host);
      },
    );
  }

  async function read(served: Served): Promise<Answer> {
    const { response, wait } = served;
    const answer = { status: response.status, body: await response.json(), headers: response.headers };
    return wait === undefined ? answer : { ...answer, wait: { position: wait.position, longest: wait.longest } };
  }

  // New ids are `id-1`, `id-2` and so on across the whole world, so no two calls make the same one.
  let issued = 0;
  function at(milliseconds: number): CallContext {
    return {
      now: made(instant(milliseconds)),
      newId: () => {
        issued += 1;
        return `id-${issued}`;
      },
    };
  }

  function send(make: () => Request, now = 10_000): Promise<Answer> {
    return call(core, async (loaded, host) =>
      read(await loaded.serveHttp({ request: make(), host, context: at(now) })),
    );
  }

  function query(sql: string): Promise<readonly Record<string, SqlValue>[]> {
    return call(core, (_loaded, { storage }) => storage.transaction((tx) => tx.query(sql, [])));
  }

  async function post(operation: string, body: unknown, options: PostOptions = {}): Promise<Answer> {
    const headers: Record<string, string> = { ...options.headers, "content-type": "application/json" };
    if (options.authorization !== undefined) headers.authorization = options.authorization;
    if (options.person !== undefined) headers.authorization = personAuthorization(options.person);
    const answer = await send(
      () =>
        new Request(`${ORIGIN}/v1/${operation}`, {
          method: options.method ?? "POST",
          headers,
          ...(options.method === "GET" || options.method === "HEAD" ? {} : { body: JSON.stringify(body) }),
        }),
      options.now,
    );
    readsWhole(operation, answer);
    return answer;
  }

  return {
    host: { ...harness.host, identity },
    post,
    receiveHeld: (body, { limit, answered, ...options }) => {
      let asks = 0;
      return holdReceive(harness.host.notify, {
        serve: async () => {
          asks += 1;
          const answer = await post("receive", body, options);
          answered?.(asks);
          return answer.wait === undefined ? { answer } : { answer, wait: answer.wait };
        },
        limit,
      });
    },
    send,
    core: (run, now = 10_000) => call(core, (loaded, host) => run(loaded, host, at(now))),
    serveRoutes: (table, make) =>
      call(
        async () => ({
          boundary: await import("../../src/http-boundary/http-boundary.ts"),
          modules: {
            route: await import("../../src/http-route/http-route.ts"),
            caller: await import("../../src/http-caller/http-caller.ts"),
            result: await import("../../src/result/result.ts"),
          },
        }),
        async ({ boundary, modules }: { boundary: Boundary; modules: RouteModules }, host) =>
          read(await boundary.serveRoutes(table(modules), { request: make(), host, context: at(10_000) })),
      ),
    log: () =>
      call(core, (loaded, { storage }) =>
        storage.transaction(async (tx) => {
          const all: StoredEvent[] = [];
          for (;;) {
            const page = await loaded.readLog(tx, { after: all.at(-1)?.sequence ?? 0, limit: 100 });
            if (page.length === 0) return all;
            all.push(...page);
          }
        }),
      ),
    outcomeIds: async () =>
      (await query("SELECT command_id FROM command_outcomes")).map((row) => row.command_id ?? null),
    everyValue: () =>
      call(core, (_loaded, { storage }) =>
        storage.transaction(async (tx) => {
          const tables = await tx.query("SELECT name FROM sqlite_schema WHERE type = 'table'", []);
          const values: SqlValue[] = [];
          for (const { name } of tables) {
            if (typeof name !== "string") throw new Error("A table without a name");
            for (const row of await tx.query(`SELECT * FROM "${name.replaceAll('"', '""')}"`, [])) {
              values.push(...Object.values(row));
            }
          }
          return values;
        }),
      ),
    dispose: () => harness.dispose(),
  };
}

// The schema each route's answer is read by. They pass over a key they do not
// know, so a published CLI meets a key a later server adds as nothing, which
// would also let a key a route leaks by mistake through a test that parses
// the answer: every answer the world gives is checked to hold no key its
// schema does not read.
const ANSWERS: { readonly [Name in OperationName]: z.ZodType } = {
  apply_topology: appliedTopologyAnswer,
  plan_topology: topologyPlanAnswer,
  issue_enrolment_code: issuedEnrolmentCodeAnswer,
  issue_role_invite: issuedRoleInviteAnswer,
  report_in: reportedInAnswer,
  bind_role: roleBindingAnswer,
  unbind_role: roleBindingAnswer,
  send: sentAnswer,
  receive: receivedAnswer,
  fetch: fetchedAnswer,
  fetch_return: fetchedReturnAnswer,
  list_returns: listedReturnsAnswer,
  list_sent: listedSentAnswer,
  ack_receipt: ackedAnswer,
  ack_processing: ackedAnswer,
  issue_mailbox_token: issuedMailboxTokenAnswer,
  heartbeat: heartbeatAnswer,
  fetch_charter: fetchedCharterAnswer,
  list_positions: listedPositionsAnswer,
  hand_over: handedOverAnswer,
  end_drain: drainEndedAnswer,
};

/** Throws when a route's result holds what its answer's schema passes over. */
export function readsWhole(operation: string, answer: Answer): void {
  if (!isOperation(operation) || answer.status !== 200) return;
  const body = answer.body;
  if (typeof body !== "object" || body === null || !("result" in body)) return;
  const read = ANSWERS[operation].safeParse(body.result);
  // A result its schema refuses is the test's to see; only what it would drop is a leak.
  if (read.success && !isDeepStrictEqual(read.data, body.result)) {
    throw new Error(`The answer to ${operation} holds what its schema does not read: ${JSON.stringify(body.result)}`);
  }
}

function isOperation(name: string): name is OperationName {
  return Object.hasOwn(ANSWERS, name);
}

/** A topology document with one team, `payments`, holding one lead. */
export const DOCUMENT = { topology: "build", teams: { payments: { lead: { role: "lead" } } } };

/** Reads an answer's `result`, failing the test when it is a refusal. */
export function resultOf(answer: Answer): unknown {
  const body = answer.body;
  if (answer.status !== 200 || typeof body !== "object" || body === null || !("result" in body)) {
    throw new Error(`Expected a result, got ${answer.status} ${JSON.stringify(body)}`);
  }
  return body.result;
}
