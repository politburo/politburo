import { type Secret, silentTellPeople, type Telling, type TellPeople } from "@politburo/core";
import { chatText } from "../chat-text/chat-text.ts";
import type { WorkspaceId } from "../workspace-id/workspace-id.ts";

/** How long a telling waits for the webhook to answer before it is refused and tried again a retry later. */
export const WEBHOOK_TIMEOUT_MS = 10_000;

/** The fetch a webhook telling makes, the platform's own unless a test gives another. */
export type WebhookFetch = (input: string, init: RequestInit) => Promise<Response>;

/**
 * What a webhook telling throws when the webhook did not take it, so the
 * alarm's run logs it as a refused telling of its own and not as a fault: its
 * message names only the status or the kind of error, never the address.
 */
export class WebhookRefused extends Error {
  override readonly name: string = "WebhookRefused";
}

/**
 * Tells a person through a webhook: a `POST` to the deployment's address
 * whose body is the JSON `{"text": "..."}` and nothing else, since the chat
 * services the owners use take that key and have been tried with no other
 * (the owners' word on #14, step 2, change 5). The text is the telling as a
 * chat channel shows it, written by {@link chatText} from the telling's own
 * facts at the host's clock, and ends with the workspace and the topology,
 * since the core does not know its workspace's name; the topology alone where
 * the host could not read the name, as an alarm the platform runs may not
 * give it. The core's one line of plain text is not sent (#448).
 *
 * Any answer from 200 to 299 is the telling taken; anything else, a redirect
 * included, which is not followed, refuses it, and so does no answer within
 * {@link WEBHOOK_TIMEOUT_MS}, so the core tries it again a retry later. The
 * address is a credential, since whoever holds it can post to the channel:
 * no refusal names it, nor carries the platform's error, which might, since
 * the alarm's run logs what a refusal holds. An address that is not an
 * `https:` URL refuses every telling, without naming it.
 */
export class WebhookTellPeople implements TellPeople {
  readonly #address: Secret<string>;
  readonly #workspace: WorkspaceId | undefined;
  readonly #fetch: WebhookFetch;
  readonly #timeoutMs: number;
  readonly #clock: () => number;

  constructor(held: {
    readonly address: Secret<string>;
    readonly workspace: WorkspaceId | undefined;
    readonly fetch?: WebhookFetch;
    readonly timeoutMs?: number;
    /** The host's clock, in milliseconds since the epoch, for the times the text gives in words. */
    readonly clock?: () => number;
  }) {
    this.#address = held.address;
    this.#workspace = held.workspace;
    this.#fetch = held.fetch ?? ((input, init) => fetch(input, init));
    this.#timeoutMs = held.timeoutMs ?? WEBHOOK_TIMEOUT_MS;
    this.#clock = held.clock ?? (() => Date.now());
  }

  async tell(telling: Telling): Promise<void> {
    const address = this.#address.reveal();
    if (!isHttpsUrl(address)) throw new WebhookRefused("The webhook address is not an https URL");
    const body = JSON.stringify({ text: chatText(telling, { workspace: this.#workspace, now: this.#clock() }) });
    let response: Response;
    try {
      response = await this.#fetch(address, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (error) {
      // The platform's error may name the address, so only its kind goes on.
      const kind = error instanceof Error ? error.name : "unknown";
      throw new WebhookRefused(`The webhook could not be reached (${kind})`);
    }
    // The answer's body is not read. Cancelling a body whose stream already
    // failed rejects with the platform's error, which may name the address
    // and would refuse a telling the webhook took, so a failed cancel is let
    // go and the status alone decides.
    await response.body?.cancel().catch(() => undefined);
    if (response.status < 200 || response.status > 299) {
      throw new WebhookRefused(`The webhook answered ${response.status}`);
    }
  }
}

/**
 * The deployment's way to tell a person: its webhook where an address is
 * set, and otherwise the core's silent default, which tells no one. An empty
 * address counts as unset, since `wrangler secret put` stores one when its
 * prompt is answered with nothing, and a webhook with it would refuse every
 * telling and log a refused telling a minute for as long as a position stays lapsed.
 */
export function tellPeopleFor(held: {
  readonly address: Secret<string> | undefined;
  readonly workspace: WorkspaceId | undefined;
}): TellPeople {
  return held.address === undefined || held.address.reveal() === ""
    ? silentTellPeople
    : new WebhookTellPeople({ address: held.address, workspace: held.workspace });
}

function isHttpsUrl(text: string): boolean {
  if (!URL.canParse(text)) return false;
  return new URL(text).protocol === "https:";
}
