import { COLLECTION_BATCH, type Notify, type Served } from "@politburo/core";
import { logNotice } from "../host-answer/host-answer.ts";
import { PAGE_TAG } from "../page-sockets/page-sockets.ts";

/**
 * The most receives one workspace object holds at once: one listener for
 * every position a topology may have (the core's `POSITIONS_MAX`, which its
 * entry point does not export). A hold is one open WebSocket, so the cap
 * bounds what a flood of waiting receives can make the platform keep for the
 * object, not ordinary use. Past
 * it a receive that asked to wait is answered at once, empty, and its
 * listener asks again, as it would at the end of a hold.
 */
export const HOLDS_MAX = 1_000;

/**
 * The most receives one object holds at once for one position: its session
 * and its listener, each with room for one more while a client re-arms
 * before the platform has seen its earlier call go. So one position, whose
 * session or listener a bug sets asking in a loop, cannot take the holds
 * every other position needs. Past it, as past {@link HOLDS_MAX}, a receive
 * that asked to wait is answered at once.
 */
export const HOLDS_PER_POSITION_MAX = 4;

/**
 * The header by which the Worker marks a receive the object may hold over a
 * WebSocket (#472). The Worker sets it, with `Upgrade: websocket`,
 * only on the first ask of a receive and on the one it asks again after a
 * cut-off, and removes it from every request it takes, so no client can set
 * it. The core reads no header of that name.
 */
export const HOLD_HEADER = "politburo-hold";

/** Internal only. A hold's 101 carries its unused allowance back to the
 * Worker for the final ask. A cut-off without an answer spends the balance. */
export const COLLECTION_LEFT_HEADER = "politburo-collection-left";

export function collectionLeft(headers: Headers): number {
  const sent = headers.get(COLLECTION_LEFT_HEADER);
  if (sent === null) return COLLECTION_BATCH;
  const left = Number(sent);
  if (!Number.isSafeInteger(left) || left < 0 || left > COLLECTION_BATCH) throw new Error("Bad receive allowance");
  return left;
}

/** The value of {@link HOLD_HEADER} that marks a receive the object may hold. */
export const HOLD_OVER_SOCKET = "socket";

/**
 * The header of the object's 101 answer that names, in whole milliseconds,
 * how long the Worker holds the socket: the lesser of what is left of the
 * wait asked for and the host's limit. It never reaches a client: the Worker
 * answers the client with the object's next answer.
 */
export const HOLD_FOR_HEADER = "politburo-hold-for";

/**
 * The header that carries a marked receive's body, in base64. The platform
 * sends a request that asks for a WebSocket as a GET with no body, so the
 * Worker sends the receive's method as GET and its body here, and the object
 * makes the POST again before the core sees it ({@link heldRequestOf}).
 */
export const HOLD_BODY_HEADER = "politburo-hold-body";

/**
 * The longest body the Worker marks a receive with, in bytes. A receive's
 * body is a cursor and a wait, far shorter; a longer one is asked unmarked,
 * and so answered without a hold, which is a correct answer.
 */
export const HOLD_BODY_MAX = 8_192;

/**
 * Marks an ask as one the object may hold, setting `Upgrade: websocket`, the
 * mark and the body in base64 on `headers`, and says whether it did. A body
 * the Worker does not mark, none at all or one past {@link HOLD_BODY_MAX},
 * leaves `headers` as they were and gives false.
 */
export function markForHold(headers: Headers, body: Uint8Array | null): boolean {
  if (body === null || body.length > HOLD_BODY_MAX) return false;
  let binary = "";
  for (const byte of body) binary += String.fromCharCode(byte);
  headers.set(HOLD_HEADER, HOLD_OVER_SOCKET);
  headers.set(HOLD_BODY_HEADER, btoa(binary));
  headers.set("upgrade", "websocket");
  return true;
}

/**
 * The request the object serves, and whether it may hold it: a request the
 * Worker marked ({@link markForHold}) is made a POST again with the body it
 * carries, and the marks taken off, so the core sees the receive as it was
 * sent. Any other request is served as it came. A mark the Worker set badly
 * is a bug in the Worker, which alone sets it, and throws.
 */
export function heldRequestOf(request: Request): { readonly request: Request; readonly mayHold: boolean } {
  if (request.headers.get(HOLD_HEADER) !== HOLD_OVER_SOCKET) return { request, mayHold: false };
  const carried = request.headers.get(HOLD_BODY_HEADER);
  if (request.method !== "GET" || carried === null) {
    throw new Error("The Worker marked a receive to hold without its body, or as more than a GET");
  }
  const binary = atob(carried);
  const body = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) body[index] = binary.charCodeAt(index);
  const headers = new Headers(request.headers);
  headers.delete(HOLD_HEADER);
  headers.delete(HOLD_BODY_HEADER);
  headers.delete("upgrade");
  return {
    request: new Request(request.url, { method: "POST", headers, body, signal: request.signal }),
    mayHold: true,
  };
}

/** The one word the object sends on a held socket: mail may be waiting for its position. */
export const NOTICE_WORD = "notice";

/** What the holds need of the object's state: the platform's hibernatable WebSockets. */
export interface HeldSockets {
  acceptWebSocket(socket: WebSocket, tags: string[]): void;
  getWebSockets(tag?: string): WebSocket[];
  getTags(socket: WebSocket): string[];
}

/**
 * How long past its limit a hold's socket keeps its place when the object is
 * never told its Worker went away (#481). The Worker closes its end at the
 * limit, and the platform tells the object of a close or a break; a Worker
 * that ends with neither, such as one the platform stops, leaves an open
 * socket that would hold one of its position's places for ever. A minute
 * past the limit covers a Worker's final ask and a slow close, and is short
 * enough that a listener that lost all its places waits no longer for one.
 */
export const HOLD_DEADLINE_GRACE_MS = 60_000;

// The tag that keeps a hold's deadline with its socket, in milliseconds.
const UNTIL_TAG = "until:";

/**
 * The receives a workspace object holds, as hibernatable WebSockets tagged
 * with the position each waits for, and the object's notify: a notice for a
 * position sends {@link NOTICE_WORD} on each of its open sockets. The
 * platform keeps the sockets and their tags, so the object keeps nothing in
 * memory for a hold, and may sleep, or be evicted and made again, while one
 * is open.
 */
export class SocketHolds implements Notify {
  readonly #sockets: HeldSockets;
  readonly #now: () => number;

  /** `now` is the object's clock, in milliseconds, read against each socket's deadline. */
  constructor(sockets: HeldSockets, now: () => number) {
    this.#sockets = sockets;
    this.#now = now;
  }

  /**
   * Sends the notice on each open socket of `position`. A socket whose send
   * throws is closed, so its Worker asks again at once, and the throw is
   * logged as a notice and goes no further: a notice is sent after the
   * command that called for it is stored, so a throw here would answer a
   * stored send with a fault, and whoever ran the send again would store it
   * twice (#481).
   */
  mailWaiting(position: string): Promise<void> {
    for (const socket of this.#open(position)) {
      try {
        socket.send(NOTICE_WORD);
      } catch (error) {
        logNotice({
          where: "the workspace object",
          what: "a held receive's socket refused its notice, so it was closed",
          error,
          ending: "plain",
        });
        try {
          socket.close(1011, "the notice could not be sent");
        } catch (closing) {
          // A socket whose send threw may refuse its close too; the Worker's
          // hold then ends at its limit, and the final ask finds the mail.
          logNotice({
            where: "the workspace object",
            what: "a held receive's socket refused its close after its notice",
            error: closing,
            ending: "plain",
          });
        }
      }
    }
    return Promise.resolve();
  }

  /**
   * How many holds are open, in all or for one position. A socket counts
   * only while it is open here: once the object has seen its close, which
   * the object answers at once, it holds no place. Nor does one past its
   * deadline, which is closed when it is found (#481).
   */
  open(position?: string): number {
    return this.#open(position).length;
  }

  /**
   * Takes a hold for `position` on the object's end of a new socket, which
   * keeps its place until `until`, in milliseconds on the object's clock.
   */
  accept(socket: WebSocket, hold: { readonly position: string; readonly until: number }): void {
    this.#sockets.acceptWebSocket(socket, [hold.position, `${UNTIL_TAG}${hold.until}`]);
  }

  #open(position: string | undefined): readonly WebSocket[] {
    const sockets = position === undefined ? this.#sockets.getWebSockets() : this.#sockets.getWebSockets(position);
    const now = this.#now();
    return sockets.filter((socket) => {
      if (socket.readyState !== WebSocket.OPEN) return false;
      if (position === undefined && this.#sockets.getTags(socket).includes(PAGE_TAG)) return false;
      if (now < this.#until(socket)) return true;
      try {
        socket.close(1001, "the hold outlived its deadline");
      } catch (error) {
        // A close that throws here would end every send to the position
        // and every hold of any position that meets this socket, so it is
        // logged and the socket still holds no place (#481).
        logNotice({
          where: "the workspace object",
          what: "a held receive's socket past its deadline refused its close",
          error,
          ending: "plain",
        });
      }
      return false;
    });
  }

  // A socket accepted without a deadline, by code from before #481, has
  // none: closing it would cut a hold that is working at every deploy of
  // this change, and its Worker closes it at its limit as before.
  #until(socket: WebSocket): number {
    const tag = this.#sockets.getTags(socket).find((each) => each.startsWith(UNTIL_TAG));
    return tag === undefined ? Number.POSITIVE_INFINITY : Number(tag.slice(UNTIL_TAG.length));
  }
}

/**
 * Serves one request, holding it over a WebSocket while the core asks for a
 * wait and the Worker marked it as one that may be held (`mayHold`). `ask`
 * serves the request once, as a new call with a new context; it is called
 * at most twice here, and the Worker asks the last time.
 *
 * The order is the core's: serve; if the answer carries a wait, take the
 * hold, accepting the object's end of a new socket tagged with the wait's
 * position, then serve again in the same request, so mail sent between the
 * first look and the accept is found, and a notice after the accept is sent
 * on the socket; if that answer still carries a wait, answer 101 with the
 * Worker's end of the socket, and {@link HOLD_FOR_HEADER} naming how long to
 * hold, and do nothing more. Otherwise both ends of the socket are closed
 * and that answer sent. The hold lasts no longer than what is left of the wait asked for,
 * once `spent` and the time both asks took are taken from it, or the host's
 * limit, whichever is shorter; with nothing left after the second ask, both
 * ends are closed and its answer sent, and with nothing left before it, the
 * first answer is sent at once, as for a receive that
 * asked for no wait, and so is a receive past {@link HOLDS_MAX} open holds,
 * or {@link HOLDS_PER_POSITION_MAX} for the position, or one the Worker did
 * not mark. A throw from the second ask closes the socket, both its ends.
 */
export async function holdReceive(held: {
  readonly ask: () => Promise<Served>;
  readonly receiveBudget?: { readonly remaining: number };
  readonly holds: SocketHolds;
  /** The host's limit on a hold, read only when the core asks for a wait. */
  readonly limit: () => number;
  /**
   * How much of the wait asked for has gone already, in milliseconds: 0 for
   * a request asked once, and the time since the Worker first took the call
   * when it asks again after a cut-off (see `WAIT_SPENT_HEADER`).
   */
  readonly spent: number;
  /**
   * The object's clock, in milliseconds, read before the first ask and after
   * the second, so the time both asks took comes off the hold too (#480).
   */
  readonly now: () => number;
  /** Whether the Worker marked the request as one that may be held ({@link HOLD_HEADER}). */
  readonly mayHold: boolean;
  /** Aborts when the caller goes away. */
  readonly signal: AbortSignal;
}): Promise<Response> {
  const { ask, holds, signal, now } = held;
  const started = now();
  const first = await ask();
  if (!held.mayHold || first.wait === undefined || signal.aborted) return first.response;
  const { longest, position } = first.wait;
  // A clock that went back counts as nothing gone, never as time added.
  const left = (): number => longest - held.spent - Math.max(0, now() - started);
  if (left() <= 0) return first.response;
  if (holds.open() >= HOLDS_MAX || holds.open(position) >= HOLDS_PER_POSITION_MAX) return first.response;
  // Read before the socket is made, so a mistyped setting throws as a fault
  // with no hold left open behind it, every time it is asked (#480).
  const hostLimit = held.limit();
  const [worker, object] = pairOf();
  holds.accept(object, { position, until: now() + hostLimit + HOLD_DEADLINE_GRACE_MS });
  let again: Served;
  try {
    again = await ask();
  } catch (error) {
    closeBoth(worker, object, { code: 1011, reason: "the hold's second ask threw" });
    throw error;
  }
  // What is left is read once the second ask is answered, since the Worker
  // starts its timer only when it has the 101: a slow second ask comes off
  // the hold rather than being added to the wait the client asked for.
  const remaining = again.wait === undefined || signal.aborted ? 0 : left();
  if (remaining > 0) {
    const limit = Math.min(remaining, hostLimit);
    const headers = new Headers({ [HOLD_FOR_HEADER]: String(limit) });
    const allowance = held.receiveBudget?.remaining;
    if (allowance !== undefined && allowance < COLLECTION_BATCH) headers.set(COLLECTION_LEFT_HEADER, String(allowance));
    return new Response(null, { status: 101, webSocket: worker, headers });
  }
  closeBoth(worker, object, { code: 1000, reason: "answered without a hold" });
  return again.response;
}

// A socket the Worker is not given has no one at its far end, so the object
// closes both ends: closing its own alone leaves the socket closing, never
// closed, and listed in the object's state.
function closeBoth(
  worker: WebSocket,
  object: WebSocket,
  why: { readonly code: number; readonly reason: string },
): void {
  object.close(why.code, why.reason);
  worker.accept();
  worker.close(why.code, why.reason);
}

function pairOf(): readonly [WebSocket, WebSocket] {
  const pair = new WebSocketPair();
  return [pair[0], pair[1]];
}

/**
 * Reads how long to hold from the object's 101 answer. Anything but whole
 * milliseconds in decimal digits is a bug in the object, which alone sets
 * it, and throws.
 */
export function holdFor(headers: Headers): number {
  const value = headers.get(HOLD_FOR_HEADER);
  if (value === null || !/^[0-9]{1,15}$/.test(value)) {
    throw new Error(`The workspace object set ${HOLD_FOR_HEADER} to no whole milliseconds`);
  }
  return Number(value);
}

/**
 * What ended a hold the Worker kept on a socket: the object's notice, the
 * time named, the caller going away, the socket closed or broken from the
 * object's side, as a reset does, or closed from there as overloaded.
 */
export type HoldEnd = "notice" | "limit" | "abandoned" | "cut_off" | "overloaded";

/**
 * The close code that says the far end is overloaded: 1013, "try again
 * later", as RFC 6455's registry has it. The platform documents no code of
 * its own for a socket it closes for an overloaded object, so a close with
 * this code is taken as the `overloaded` mark on a throw is, and a close
 * with any other as a cut-off (#481).
 */
export const OVERLOADED_CLOSE = 1013;

/**
 * The Worker's side of a hold: accepts its end of the socket and waits for
 * the first of the notice, `limit` milliseconds, `signal` aborting, or the
 * socket closing from the object's side, `overloaded` when its close code is
 * {@link OVERLOADED_CLOSE}. It closes the socket itself for any end but a
 * close from the far side, and leaves no timer and no listener on the signal.
 */
export async function waitOnSocket(
  socket: WebSocket,
  ends: { readonly limit: number; readonly signal: AbortSignal },
): Promise<HoldEnd> {
  const { limit, signal } = ends;
  socket.accept();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abandon: (() => void) | undefined;
  try {
    const end = await new Promise<HoldEnd>((resolve) => {
      socket.addEventListener("message", () => resolve("notice"));
      socket.addEventListener("close", ({ code }) => resolve(code === OVERLOADED_CLOSE ? "overloaded" : "cut_off"));
      socket.addEventListener("error", () => resolve("cut_off"));
      timer = setTimeout(() => resolve("limit"), limit);
      abandon = () => resolve("abandoned");
      if (signal.aborted) abandon();
      else signal.addEventListener("abort", abandon);
    });
    if (end !== "cut_off" && end !== "overloaded") socket.close(1000, end);
    return end;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (abandon !== undefined) signal.removeEventListener("abort", abandon);
  }
}
