import type { Secret } from "@politburo/core";
import type { WorkspaceId } from "../workspace-id/workspace-id.ts";
import { authorization, encryptNotice, type SigningPair } from "./crypto.ts";

/** Only the caller supplies policy. A parent does not admit itself. */
export type PushServices = { readonly hosts: readonly string[]; readonly subdomainsOf: readonly string[] };
export type PushAttempt = {
  readonly services: PushServices;
  readonly endpoint: Secret<string>;
  readonly receiver: Uint8Array<ArrayBuffer>;
  readonly auth: Secret<Uint8Array<ArrayBuffer>>;
  readonly signer: Secret<SigningPair>;
  readonly contact: string;
  readonly workspace: WorkspaceId;
  readonly nowSeconds: number;
  /** Seconds remaining in this batch. */
  readonly ttl: number;
  readonly signal: AbortSignal;
};
export type PushOutcome = "accepted" | "gone" | "temporary" | "permanent";

function https(value: string): URL | undefined {
  if (!/^https:\/\/[^/?#@]+(?:[/?]|$)/i.test(value) || /[\\#\s]/.test(value)) return;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return;
    return url;
  } catch {
    return;
  }
}

function destination(endpoint: Secret<string>, services: PushServices): URL | undefined {
  const url = https(endpoint.reveal());
  if (!url) return;
  const host = url.hostname;
  if (!host.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return;
  if (services.hosts.includes(host) || services.subdomainsOf.some((parent) => host.endsWith(`.${parent}`))) return url;
  return undefined;
}

/** Check before accepting a subscription. The stored value never grants permission to send. */
export function pushEndpointAllowed(endpoint: Secret<string>, services: PushServices): boolean {
  return destination(endpoint, services) !== undefined;
}

/** One attempt only. The caller owns cancellation, retries and subscription removal. */
export async function sendPush(
  input: PushAttempt,
  submit: (request: Request) => Promise<Response>,
): Promise<PushOutcome> {
  const url = destination(input.endpoint, input.services);
  const contact = https(input.contact);
  if (
    !url ||
    !contact ||
    !Number.isSafeInteger(input.ttl) ||
    input.ttl < 0 ||
    input.ttl > 300 ||
    input.nowSeconds < 0 ||
    !Number.isSafeInteger(input.nowSeconds + 3600)
  )
    return "permanent";
  if (input.signal.aborted) return "temporary";
  let request: Request;
  try {
    const body = await encryptNotice(input.receiver, input.auth.reveal(), `New message in ${input.workspace}`);
    const signed = await authorization(input.signer.reveal(), {
      aud: url.origin,
      sub: contact.href,
      exp: input.nowSeconds + 3600,
    });
    request = new Request(url.href, {
      method: "POST",
      redirect: "manual",
      signal: input.signal,
      body,
      headers: {
        Authorization: signed.reveal(),
        TTL: String(input.ttl),
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
      },
    });
  } catch {
    // Discard platform error details. They can include subscription data.
    return "permanent";
  }
  if (input.signal.aborted) return "temporary";
  try {
    const response = await submit(request);
    const status = response.status;
    if (response.body) void response.body.cancel().catch(() => {});
    if (response.redirected) return "permanent";
    if (response.ok) return "accepted";
    if (status === 404 || status === 410) return "gone";
    if (status === 408 || status === 429 || status >= 500) return "temporary";
    return "permanent";
  } catch {
    return "temporary";
  }
}
