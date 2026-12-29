import { randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { Told } from "./platform-run.ts";

// One ask of a server the platform run waits on (#545). The Worker answers
// its root itself, so an answer there says nothing of a workspace's object,
// and a new address was seen to answer the suite's calls to one with the
// platform's own 404 and with `500 fault` after its root had told the
// version. So each ask also calls a workspace's object as a stranger: an
// object answers a stranger's call to a workspace never opened `404
// route_unknown`, in every release, and writes nothing for it. Each ask calls
// a workspace of its own, so each starts an object that was not running, as
// each of the suite's checks does for the workspace it makes; one workspace
// for every ask would meet an object the first had started. Each call is on a
// new connection, as each of the suite's checks makes its own.

/** A path to a workspace no check uses and no ask before, on a route the host does not have. */
export function probePath(): string {
  return `/w/settle-probe-${randomUUID()}/v1/settle_probe`;
}
/** The most of an answer's body read, more than the host's refusal holds. */
const BODY_MAX = 4_096;

type Answer = { readonly status: number; readonly version: string | undefined; readonly body: string };

/** One GET on a connection of its own, or nothing where it fails or has no whole answer by `limitMs`. */
function askOnce(url: URL, headers: Readonly<Record<string, string>>, limitMs: number): Promise<Answer | undefined> {
  const client = url.protocol === "https:" ? https : http;
  return new Promise((settled) => {
    const request = client.get(url, { agent: false, headers, signal: AbortSignal.timeout(limitMs) }, (response) => {
      const chunks: Buffer[] = [];
      let length = 0;
      response.on("data", (chunk: Buffer) => {
        length += chunk.length;
        if (length <= BODY_MAX) chunks.push(chunk);
      });
      response.on("end", () => {
        const version = response.headers["politburo-host-version"];
        settled({
          status: response.statusCode ?? 0,
          version: typeof version === "string" ? version : undefined,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
      response.on("error", () => settled(undefined));
    });
    request.on("error", () => settled(undefined));
  });
}

/** Whether an answer is the host's own `404 route_unknown`, not the platform's 404 or a fault. */
function routeUnknown(answer: Answer | undefined): boolean {
  if (answer?.status !== 404) return false;
  try {
    const body: unknown = JSON.parse(answer.body);
    const error: unknown = Reflect.get(Object(body), "error");
    return Reflect.get(Object(error), "code") === "route_unknown";
  } catch {
    return false;
  }
}

/** The version the root tells the owner, where a workspace's object answers as the host does too. */
export const told: Told = async ({ baseUrl, ownerToken, limitMs }) => {
  const [root, object] = await Promise.all([
    askOnce(new URL(`${baseUrl}/`), { authorization: `Owner ${ownerToken}` }, limitMs),
    askOnce(new URL(`${baseUrl}${probePath()}`), {}, limitMs),
  ]);
  // Only the host tells its version, so the root's answer needs no more check.
  return routeUnknown(object) ? root?.version : undefined;
};
