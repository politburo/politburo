import { describe, expect, test } from "vitest";
import { API_CALL_MS, type ApiFetch, cloudflareWorkers } from "./cloudflare-api.ts";

// The platform's API with a fetch of the test's own, whose answers are in the
// shape the pinned Wrangler reads (`success`, `result`, `errors`). No answer
// here was copied from the platform, which no run has reached yet; the words
// the code reads are those three keys, each Worker's `id` and the status.

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const TOKEN = "token-of-the-suite-account";

function answering(status: number, body: unknown) {
  const asked: { readonly url: string; readonly method: string; readonly authorization: string | null }[] = [];
  const fetch: ApiFetch = async (url, { method, headers }) => {
    asked.push({ url, method, authorization: headers.get("authorization") });
    return new Response(JSON.stringify(body), { status });
  };
  return { workers: cloudflareWorkers({ fetch, account: ACCOUNT, token: TOKEN }), asked };
}

describe("the account's Workers through the platform's API", () => {
  test(
    `gives each call ${API_CALL_MS} ms, so one that hangs ends`,
    async () => {
      const signals: AbortSignal[] = [];
      const fetch: ApiFetch = async (_url, { signal }) => {
        signals.push(signal);
        return new Response(JSON.stringify({ success: true, errors: [], result: [] }), { status: 200 });
      };
      const started = Date.now();
      await cloudflareWorkers({ fetch, account: ACCOUNT, token: TOKEN }).workers();
      expect(signals).toHaveLength(1);
      expect(signals[0]?.aborted).toBe(false);
      // A timeout signal: it ends on its own, which a signal of no limit never does.
      await new Promise((done) => signals[0]?.addEventListener("abort", done));
      expect(Date.now() - started).toBeGreaterThanOrEqual(API_CALL_MS - 50);
      expect(Date.now() - started).toBeLessThan(API_CALL_MS + 2_000);
    },
    API_CALL_MS + 5_000,
  );

  test("lists them by name, with the token in the header alone", async () => {
    const { workers, asked } = answering(200, { success: true, errors: [], result: [{ id: "one" }, { id: "two" }] });
    expect(await workers.workers()).toEqual(["one", "two"]);
    expect(asked).toEqual([
      {
        url: `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts`,
        method: "GET",
        authorization: `Bearer ${TOKEN}`,
      },
    ]);
  });

  test("deletes one with force, as Wrangler's delete --force does", async () => {
    const { workers, asked } = answering(200, { success: true, errors: [], result: null });
    await workers.remove("politburo-release-suite-1-new");
    expect(asked).toEqual([
      {
        url: `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/services/politburo-release-suite-1-new?force=true`,
        method: "DELETE",
        authorization: `Bearer ${TOKEN}`,
      },
    ]);
  });

  test("takes a Worker that is not there as deleted", async () => {
    const { workers } = answering(404, { success: false, errors: [{ code: 10007 }], result: null });
    await expect(workers.remove("gone")).resolves.toBeUndefined();
  });

  test("reads the account's name, so the run can hide it", async () => {
    const { workers, asked } = answering(200, {
      success: true,
      errors: [],
      result: { id: ACCOUNT, name: "Suite's account" },
    });
    expect(await workers.accountName()).toBe("Suite's account");
    expect(asked).toEqual([
      {
        url: `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}`,
        method: "GET",
        authorization: `Bearer ${TOKEN}`,
      },
    ]);
  });

  test("takes a token refused the account's details as giving no name, and refuses any other failure", async () => {
    for (const status of [401, 403]) {
      const { workers } = answering(status, { success: false, errors: [{ code: 9109 }], result: null });
      expect(await workers.accountName()).toBeUndefined();
    }
    const { workers } = answering(500, { success: false, errors: [{ code: 10000 }], result: null });
    await expect(workers.accountName()).rejects.toThrow(
      "the platform answered the account's details with 500, codes 10000",
    );
  });

  test("refuses an answer that is not a success, naming its status and codes and never the token", async () => {
    for (const [status, body] of [
      [403, { success: false, errors: [{ code: 10000 }], result: null }],
      [200, { success: false, errors: [{ code: 7003 }], result: [] }],
      [500, "not JSON"],
    ] as const) {
      const { workers } = answering(status, body);
      const listed = await workers.workers().then(
        () => "",
        (error: unknown) => String(error),
      );
      expect(listed).toContain(`with ${status}`);
      expect(listed).not.toContain(TOKEN);
      expect(listed).not.toContain(ACCOUNT);
      const removed = await workers.remove("one").then(
        () => "",
        (error: unknown) => String(error),
      );
      expect(removed).toContain(`the deletion of one with ${status}`);
    }
    const { workers } = answering(403, { success: false, errors: [{ code: 10000 }], result: null });
    await expect(workers.workers()).rejects.toThrow("the list of Workers with 403, codes 10000");
  });

  test("refuses a list whose Worker has no name", async () => {
    const { workers } = answering(200, { success: true, errors: [], result: [{ id: 7 }] });
    await expect(workers.workers()).rejects.toThrow("a Worker with no name");
  });
});
