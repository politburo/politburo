import type { PageHint, PageHints } from "@politburo/core";
import { webOrigin } from "../web-origin/web-origin.ts";

/** Disjoint from position ids, which cannot contain a colon. */
export const PAGE_TAG = "page:";
export const PAGE_CAP = 10;
export type PageReader = { readonly id: string; readonly person: string; readonly expiry: number };
type Access = {
  readonly start: (request: Request) => Promise<PageReader | undefined>;
  readonly current: (id: string) => Promise<PageReader | undefined>;
  readonly admits: (person: string) => Promise<boolean>;
};
export class PageSockets implements PageHints {
  readonly #state: DurableObjectState;
  readonly #access: Access;
  constructor(state: DurableObjectState, access: Access) {
    this.#state = state;
    this.#access = access;
  }
  listening(): boolean {
    return this.open().length > 0;
  }
  open(): WebSocket[] {
    return this.#state.getWebSockets(PAGE_TAG).filter((socket) => socket.readyState === WebSocket.OPEN);
  }
  async subscribe(request: Request, env: Cloudflare.Env): Promise<Response> {
    const url = new URL(request.url);
    if (
      request.method !== "GET" ||
      request.headers.get("upgrade")?.toLowerCase() !== "websocket" ||
      url.search ||
      url.origin !== webOrigin(env, url) ||
      request.headers.get("origin") !== url.origin
    )
      return new Response(null, { status: 403 });
    const reader = await this.#access.start(request);
    if (!reader || !(await this.#access.admits(reader.person)) || reader.expiry <= Date.now())
      return new Response(null, { status: 403 });
    const reportsCapacity = request.headers.get("Sec-WebSocket-Protocol") === "inbox-live";
    const open = this.open();
    if (open.length >= PAGE_CAP) {
      for (const socket of open) {
        const attached: PageReader = socket.deserializeAttachment();
        if (attached.expiry <= Date.now()) socket.close(1008);
      }
    }
    if (open.length >= PAGE_CAP && this.open().length >= PAGE_CAP) {
      const headers = new Headers();
      if (reportsCapacity) headers.set("Page-Capacity", "full");
      return new Response(null, { status: 429, headers });
    }
    const pair = new WebSocketPair();
    this.#state.acceptWebSocket(pair[1], [PAGE_TAG]);
    pair[1].serializeAttachment(reader);
    const headers = new Headers();
    if (reportsCapacity) headers.set("Sec-WebSocket-Protocol", "inbox-live");
    return new Response(null, { status: 101, webSocket: pair[0], headers });
  }
  changed({ person }: PageHint): Promise<void> {
    const job = this.#route(person);
    this.#state.waitUntil(job);
    return job;
  }
  async #route(person: string): Promise<void> {
    // Tabs of one session share a single authority check for this hint.
    const checks = new Map<string, Promise<PageReader | undefined>>();
    await Promise.all(
      this.open().map(async (socket) => {
        try {
          const attached: PageReader = socket.deserializeAttachment();
          if (attached.expiry <= Date.now()) {
            socket.close(1008);
            return;
          }
          if (attached.person !== person) return;
          let check = checks.get(attached.id);
          if (!check) {
            check = this.#access
              .current(attached.id)
              .then(async (current) =>
                current?.person === person && (await this.#access.admits(person)) ? current : undefined,
              );
            checks.set(attached.id, check);
          }
          const current = await check;
          if (socket.readyState !== WebSocket.OPEN) return;
          if (!current || Math.min(current.expiry, attached.expiry) <= Date.now()) {
            socket.close(1008);
            return;
          }
          socket.send("changed");
        } catch {
          if (socket.readyState === WebSocket.OPEN) socket.close(1011);
        }
      }),
    );
  }
}
