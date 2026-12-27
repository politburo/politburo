import { Secret, silentTellPeople } from "@politburo/core";
import { describeTellPeopleContract, sampleTelling } from "@politburo/core/contract/tell-people";
import { describe, expect, it } from "vitest";
import { type WorkspaceId, workspaceId } from "../workspace-id/workspace-id.ts";
import {
  tellPeopleFor,
  WEBHOOK_TIMEOUT_MS,
  type WebhookFetch,
  WebhookRefused,
  WebhookTellPeople,
} from "./webhook-tell-people.ts";

// No test reaches a webhook: each gives the telling a fetch of its own, which
// records what it was asked and answers as the test says.

const ADDRESS = "https://chat.example/hooks/secret-path-0123456789abcdef";

// When the sample telling's oldest unread message arrived, as `sampleTelling` gives it.
const SAMPLE_UNREAD_SINCE = 10_000;

type Sent = { readonly input: string; readonly init: RequestInit };

function workspace(): WorkspaceId {
  const id = workspaceId("acme");
  if (!id.ok) throw new Error("A test workspace id does not parse");
  return id.value;
}

function answering(answer: () => Response | Promise<Response>): {
  readonly fetch: WebhookFetch;
  readonly sent: Sent[];
} {
  const sent: Sent[] = [];
  return {
    sent,
    fetch: async (input, init) => {
      sent.push({ input, init });
      return answer();
    },
  };
}

// A webhook for the workspace `acme` at ADDRESS, but for what a test names.
function webhook(given: {
  readonly fetch: WebhookFetch;
  readonly address?: string;
  readonly timeoutMs?: number;
  readonly named?: "named" | "unnamed";
}): WebhookTellPeople {
  return new WebhookTellPeople({
    address: new Secret(given.address ?? ADDRESS),
    workspace: given.named === "unnamed" ? undefined : workspace(),
    fetch: given.fetch,
    clock: () => SAMPLE_UNREAD_SINCE + 35 * 60_000,
    ...(given.timeoutMs === undefined ? {} : { timeoutMs: given.timeoutMs }),
  });
}

async function refusal(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error("The telling was refused with something not an Error");
  }
  throw new Error("The telling was taken");
}

describeTellPeopleContract("the webhook", () =>
  webhook({ fetch: answering(() => new Response(null, { status: 200 })).fetch }),
);

describe("the webhook's telling", () => {
  it("posts JSON whose one key is text, the telling as a chat shows it, ending with the workspace", async () => {
    const { fetch, sent } = answering(() => new Response(null, { status: 204 }));
    const telling = sampleTelling("build");

    await webhook({ fetch }).tell(telling);

    expect(sent).toHaveLength(1);
    const [only] = sent;
    expect(only?.input).toBe(ADDRESS);
    expect(only?.init.method).toBe("POST");
    expect(new Headers(only?.init.headers).get("content-type")).toBe("application/json");
    expect(only?.init.redirect).toBe("manual");
    expect(only?.init.body).toBe(
      JSON.stringify({
        text: [
          "📬 *1 position has mail nobody is reading*",
          "• *payments/lead*: 2 unread, the oldest for 35 min. Not heard from yet; it may be waiting for you",
          "`acme / build`",
        ].join("\n"),
      }),
    );
    expect(Object.keys(JSON.parse(String(only?.init.body)))).toEqual(["text"]);
    expect(String(only?.init.body)).not.toContain(telling.text);
  });

  it("leaves the workspace out of the text where the host could not read its name", async () => {
    const { fetch, sent } = answering(() => new Response(null, { status: 200 }));

    await webhook({ fetch, named: "unnamed" }).tell(sampleTelling("build"));

    expect(sent.map((one) => JSON.parse(String(one.init.body)))).toEqual([
      {
        text: [
          "📬 *1 position has mail nobody is reading*",
          "• *payments/lead*: 2 unread, the oldest for 35 min. Not heard from yet; it may be waiting for you",
          "`build`",
        ].join("\n"),
      },
    ]);
  });

  it("takes any answer from 200 to 299", async () => {
    for (const status of [200, 202, 299]) {
      await expect(
        webhook({ fetch: answering(() => new Response(null, { status })).fetch }).tell(sampleTelling("build")),
      ).resolves.toBeUndefined();
    }
  });

  it("refuses an answer outside 200 to 299, a redirect included, naming only its status", async () => {
    for (const status of [300, 302, 400, 404, 429, 500, 503]) {
      const refused = await refusal(
        webhook({ fetch: answering(() => new Response(null, { status })).fetch }).tell(sampleTelling("build")),
      );

      expect(refused.message).toBe(`The webhook answered ${status}`);

      expect(refused).toBeInstanceOf(WebhookRefused);
    }
  });

  it("cancels the answer's body, which it never reads", async () => {
    let cancelled = false;
    const body = new ReadableStream({
      cancel() {
        cancelled = true;
      },
    });

    await webhook({ fetch: answering(() => new Response(body, { status: 200 })).fetch }).tell(sampleTelling("build"));

    expect(cancelled).toBe(true);
  });

  it("lets a body whose stream failed go, so the status alone decides and the platform's error goes nowhere", async () => {
    const failed = () =>
      new ReadableStream({
        start(controller) {
          controller.error(new TypeError(`the stream from ${ADDRESS} failed`));
        },
      });

    await webhook({ fetch: answering(() => new Response(failed(), { status: 200 })).fetch }).tell(
      sampleTelling("build"),
    );
    const refused = await refusal(
      webhook({ fetch: answering(() => new Response(failed(), { status: 503 })).fetch }).tell(sampleTelling("build")),
    );

    expect(refused).toBeInstanceOf(WebhookRefused);
    expect(refused.message).toBe("The webhook answered 503");
    expect(refused.cause).toBeUndefined();
  });

  it("refuses when the webhook cannot be reached, with neither the address nor the platform's error", async () => {
    const refused = await refusal(
      webhook({
        fetch: async () => {
          throw new TypeError(`fetch failed: could not connect to ${ADDRESS}`);
        },
      }).tell(sampleTelling("build")),
    );

    expect(refused.message).toBe("The webhook could not be reached (TypeError)");

    expect(refused).toBeInstanceOf(WebhookRefused);
    expect(refused.cause).toBeUndefined();
    expect(`${refused.message} ${refused.stack ?? ""}`).not.toContain("secret-path");
  });

  it("refuses once the webhook has not answered within its time, and gives the fetch a signal that says so", async () => {
    const started = Date.now();
    const refused = await refusal(
      webhook({
        fetch: (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          }),
        timeoutMs: 200,
      }).tell(sampleTelling("build")),
    );

    expect(refused.message).toBe("The webhook could not be reached (TimeoutError)");

    expect(refused).toBeInstanceOf(WebhookRefused);
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
  });

  it("waits ten seconds by default", () => {
    expect(WEBHOOK_TIMEOUT_MS).toBe(10_000);
  });

  it("refuses an address that is not an https URL, asking nothing and naming nothing of it", async () => {
    for (const address of [
      "http://chat.example/hooks/secret-path",
      "secret-path",
      "ftp://chat.example/secret-path",
      "",
    ]) {
      const { fetch, sent } = answering(() => new Response(null, { status: 200 }));

      const refused = await refusal(webhook({ fetch, address }).tell(sampleTelling("build")));

      expect(refused.message).toBe("The webhook address is not an https URL");

      expect(refused).toBeInstanceOf(WebhookRefused);
      expect(sent).toEqual([]);
    }
  });
});

describe("the deployment's way to tell a person", () => {
  it("is the silent default when no address is set", () => {
    expect(tellPeopleFor({ address: undefined, workspace: workspace() })).toBe(silentTellPeople);
  });

  it("is the silent default when the address set is empty", () => {
    expect(tellPeopleFor({ address: new Secret(""), workspace: workspace() })).toBe(silentTellPeople);
  });

  it("is the webhook when an address is set", () => {
    expect(tellPeopleFor({ address: new Secret(ADDRESS), workspace: workspace() })).toBeInstanceOf(WebhookTellPeople);
  });
});
