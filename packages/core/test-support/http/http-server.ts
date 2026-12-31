import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
// Default imports: the lint rule against type assertions reads `import { a as b }` as one.
import https from "node:https";
import type { AddressInfo } from "node:net";
import {
  CHARTER_HEADER,
  DRAIN_ENDS_BY_HEADER,
  DRAIN_HEADER,
  DRAIN_LEFT_HEADER,
} from "../../src/http-route/http-route.ts";
import { COLLECTION_BATCH } from "../../src/inbox/inbox.ts";
import { personAuthorization } from "../fake-identity.ts";
import { holdReceive } from "../waiting-receive.ts";
import { type Answer, type HostileAnswer, type HttpWorld, hostileAnswer, httpWorld, ORIGIN } from "./http-world.ts";

// A real HTTP server on the loopback in front of the HTTP world, for a client
// that is tested over the wire, as the CLI is. It takes the paths a deployed
// host takes, `/w/<workspace>/v1/<operation>`, and gives each workspace a
// world of its own, so the client talks to the real shape. Each request is
// one call through the harness: freshly loaded modules and a fresh storage
// connection, so nothing the core keeps in memory survives between requests.
// A waiting receive is answered at once, as a host that offers no hold may,
// unless the server is made with `hold`, when it is held as the fake host
// holds one (see `holdReceive`).

/** One request as the server read it, for a test to look at afterwards. */
export type SeenRequest = {
  readonly method: string;
  /** The whole path, `/w/<workspace>/v1/<operation>` when the client is right. */
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
};

/**
 * What the server does instead of serving a request: answer with a status
 * and a body of the test's own, raw text included; drop the connection
 * without serving, as a network failure on the way would; or serve the
 * request and then drop the connection instead of answering, as a failure on
 * the way back would, so the core has handled a call whose caller never
 * learns of it.
 */
export type Interception =
  | {
      readonly kind: "answer";
      readonly status: number;
      readonly body: string;
      readonly contentType?: string;
      /** More headers to answer with, such as a redirect's `location`. */
      readonly headers?: Readonly<Record<string, string>>;
    }
  | { readonly kind: "drop" }
  | { readonly kind: "lose" };

export type LoopbackServerOptions = {
  /** Serves HTTPS with this key and certificate, both PEM; HTTP when absent. */
  readonly tls?: { readonly key: string; readonly cert: string };
  /**
   * Asked before each request is served, with the request and its place
   * among all the server has seen, counting from 1. `undefined` serves it.
   */
  readonly intercept?: (seen: SeenRequest, count: number) => Interception | undefined;
  /**
   * Holds a receive that asked to wait and found nothing, as the fake host
   * does: until a notice for its position, then serves it again, or until the
   * promise `limit` makes from the longest wait settles, then serves it a
   * last time, so its answer says what holds when it is sent. Each ask is a
   * call of its own, and other requests are served between them, so a send that comes
   * over HTTP while a receive is held ends the hold. Absent, a waiting receive
   * is answered at once.
   */
  readonly hold?: {
    readonly limit: (longest: number) => Promise<void>;
    /**
     * Told each time a held receive has taken its hold: its notice is awaited
     * and the ask after it found nothing, so mail sent from now on ends the
     * hold. A test waits for it rather than for a pause. It is given the
     * request held, whose token says whose receive it is.
     */
    readonly held?: (request: SeenRequest) => void;
  };
  /** The time each call is served at, read as it is served; 10 000 when absent. */
  readonly now?: () => number;
  /**
   * Asked for the status and body each answer is written with, given the route's name
   * and the answer the core gave, after the core has stored what the call
   * did: a test that changes what a client reads, as `hostileAnswers` does.
   * Absent, the core's answer is written as it is.
   */
  readonly tamper?: (operation: string, answer: Tampered) => Tampered;
};

/** The status and body an answer is written with, which `tamper` may change. */
export type Tampered = { readonly status: number; readonly body: unknown };

/**
 * A `tamper` that adds `text` to every string an answer's schema still reads
 * with it, but those at the places `leave` names, as `hostileAnswer` reads
 * them, counting each string that took it.
 */
export function hostileAnswers(
  text: string,
  leave: readonly string[],
): {
  readonly tamper: (operation: string, answer: Tampered) => Tampered;
  /** How many strings took the text, in all the answers so far. */
  readonly tainted: () => number;
} {
  let tainted = 0;
  return {
    tamper: (operation, answer) => {
      const changed: HostileAnswer = hostileAnswer({
        operation,
        status: answer.status,
        body: answer.body,
        text,
        leave,
      });
      tainted += changed.tainted;
      return { status: answer.status, body: changed.body };
    },
    tainted: () => tainted,
  };
}

export interface LoopbackServer {
  /** The base a client is given: scheme, loopback address and port, no path. */
  readonly url: string;
  /** The workspace's world, made at first use, to sign people in and call routes directly. */
  world(workspace: string): HttpWorld;
  /** Every request the server read, in order. */
  readonly seen: readonly SeenRequest[];
  /** Stops the server and disposes of every world. */
  close(): Promise<void>;
}

// The Worker's own routing: the workspace, then the core's path from `/v1/`.
const PATH = /^\/w\/(?<workspace>[^/]+)(?<core>\/v1\/.*)$/;
const WORKSPACE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
// Headers a hop sets, which a `Request` must not be given again.
const HOP = new Set(["host", "connection", "content-length", "transfer-encoding", "keep-alive"]);

/** Starts a server on 127.0.0.1 at a port the system picks. */
export async function loopbackServer(options: LoopbackServerOptions = {}): Promise<LoopbackServer> {
  const worlds = new Map<string, HttpWorld>();
  const seen: SeenRequest[] = [];
  const world = (workspace: string): HttpWorld => {
    const found = worlds.get(workspace);
    if (found !== undefined) return found;
    const made = httpWorld();
    worlds.set(workspace, made);
    return made;
  };
  // One call at a time: two harness calls at once lock the SQLite file. A held
  // receive takes a turn for each ask, not for its whole hold.
  let queue: Promise<unknown> = Promise.resolve();
  function inTurn<T>(run: () => Promise<T>): Promise<T> {
    const turn = queue.then(run);
    queue = turn.catch(() => {});
    return turn;
  }

  async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const bytes = Buffer.concat(chunks);
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers)) {
      if (value !== undefined && !HOP.has(name)) headers[name] = Array.isArray(value) ? value.join(", ") : value;
    }
    const read: SeenRequest = {
      method: request.method ?? "GET",
      path: request.url ?? "/",
      headers,
      body: bytes.toString("utf8"),
    };
    seen.push(read);
    const interception = options.intercept?.(read, seen.length);
    if (interception?.kind === "drop") {
      request.socket.destroy();
      return;
    }
    if (interception?.kind === "answer") {
      response.writeHead(interception.status, {
        ...interception.headers,
        "content-type": interception.contentType ?? "application/json",
      });
      response.end(interception.body);
      return;
    }
    const routed = PATH.exec(new URL(read.path, ORIGIN).pathname)?.groups;
    if (routed?.workspace === undefined || routed.core === undefined || !WORKSPACE.test(routed.workspace)) {
      write(response, { status: 404, body: { error: { code: "route_unknown" } } });
      return;
    }
    const { workspace, core } = routed;
    const served = world(workspace);
    const passed = asPerson(headers);
    const budget = { remaining: COLLECTION_BATCH };
    const ask = (): Promise<Answer> =>
      inTurn(() =>
        served.send(
          () =>
            new Request(`${ORIGIN}${core}`, {
              method: read.method,
              headers: passed,
              ...(read.method === "GET" || read.method === "HEAD" ? {} : { body: bytes }),
            }),
          options.now?.(),
          budget,
        ),
      );
    let answer: Answer;
    try {
      answer =
        options.hold === undefined || core !== "/v1/receive"
          ? await ask()
          : await holdReceive(served.host.notify, {
              serve: async (which) => {
                const asked = await ask();
                if (asked.wait === undefined) return { answer: asked };
                // `holdReceive` awaits the notice before every ask after the
                // first, and the last ask holds nothing.
                if (which === "again") options.hold?.held?.(read);
                return { answer: asked, wait: asked.wait };
              },
              limit: options.hold.limit,
            });
    } catch {
      // A throw out of the core is a fault, answered as a host answers one.
      write(response, { status: 500, body: { error: { code: "fault" } } });
      return;
    }
    if (interception?.kind === "lose") {
      request.socket.destroy();
      return;
    }
    const operation = core.slice("/v1/".length);
    write(response, options.tamper === undefined ? answer : { ...answer, ...options.tamper(operation, answer) });
  }

  const handler = (request: IncomingMessage, response: ServerResponse): void => {
    serve(request, response).catch((error: unknown) => {
      response.destroy(error instanceof Error ? error : undefined);
    });
  };
  const server: Server =
    options.tls === undefined ? http.createServer(handler) : https.createServer(options.tls, handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The loopback server has no port");
  const { port } = address satisfies AddressInfo;

  return {
    url: `${options.tls === undefined ? "http" : "https"}://127.0.0.1:${port}`,
    world,
    seen,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      for (const made of worlds.values()) made.dispose();
    },
  };
}

// A deployed host takes a person's credential as `Owner <token>` (see the
// Cloudflare host's owner identity); the fake identity behind the world reads
// `Person <credential>`. The server passes the one on as the other, so a
// client sends what a deployed host takes, and a test signs the token in with
// `world(...).host.identity.signIn(token, person)`. What `seen` records is
// the header as the client sent it.
const OWNER = /^Owner +(\S+)$/i;

function asPerson(headers: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  const credential = OWNER.exec(headers.authorization ?? "")?.[1];
  return credential === undefined ? headers : { ...headers, authorization: personAuthorization(credential) };
}

// The core's own headers on an answer reach the client as a host passes
// them; the server's own, such as its length, are the server's to write.
function write(
  response: ServerResponse,
  answer: { readonly status: number; readonly body: unknown; readonly headers?: Headers },
): void {
  const passed = [CHARTER_HEADER, DRAIN_HEADER, DRAIN_ENDS_BY_HEADER, DRAIN_LEFT_HEADER].flatMap((name) => {
    const value = answer.headers?.get(name);
    return value === null || value === undefined ? [] : [[name, value] as const];
  });
  response.writeHead(answer.status, { "content-type": "application/json", ...Object.fromEntries(passed) });
  response.end(JSON.stringify(answer.body));
}
