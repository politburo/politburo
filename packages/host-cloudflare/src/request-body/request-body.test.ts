import { env, exports } from "cloudflare:workers";
import { REQUEST_BODY_MAX_BYTES } from "@politburo/core";
import { describe, expect, it } from "vitest";
import { readBody } from "./request-body.ts";

const ORIGIN = "https://politburo.invalid";

function bodyOf(bytes: number): Request {
  return new Request(`${ORIGIN}/v1/receive`, { method: "POST", body: new Uint8Array(bytes).fill(7) });
}

/** A body that never ends, counting the bytes pulled from it and whether it was cancelled. */
function endless(chunk: Uint8Array) {
  const seen = { pulled: 0, cancelled: false };
  const request = new Request(`${ORIGIN}/v1/receive`, {
    method: "POST",
    body: new ReadableStream<Uint8Array>({
      pull(controller) {
        seen.pulled += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel() {
        seen.cancelled = true;
      },
    }),
  });
  return { request, seen };
}

describe("reading a request's body once", () => {
  it("gives null for a request with no body", async () => {
    expect(await readBody(new Request(`${ORIGIN}/v1/receive`))).toBeNull();
  });

  it("reads a body of the core's bound whole, and one a byte past it whole", async () => {
    const atTheBound = await readBody(bodyOf(REQUEST_BODY_MAX_BYTES));
    const pastTheBound = await readBody(bodyOf(REQUEST_BODY_MAX_BYTES + 1));

    expect([atTheBound?.byteLength, pastTheBound?.byteLength]).toEqual([
      REQUEST_BODY_MAX_BYTES,
      REQUEST_BODY_MAX_BYTES + 1,
    ]);
    expect(atTheBound?.every((byte) => byte === 7)).toBe(true);
  });

  it("stops a byte past the bound, and cancels the rest", async () => {
    const chunk = new Uint8Array(64 * 1024).fill(1);
    const { request, seen } = endless(chunk);

    const read = await readBody(request);

    expect(read?.byteLength).toBe(REQUEST_BODY_MAX_BYTES + 1);
    expect(seen.cancelled).toBe(true);
    // The stream may run a pull or two ahead of the reader, never far past the bound.
    expect(seen.pulled).toBeLessThanOrEqual(REQUEST_BODY_MAX_BYTES + 3 * chunk.byteLength);
  });

  it("leaves a body past the bound for the core to refuse, through the Worker", async () => {
    const workspace = "body-alpha";
    const owner = { authorization: `Owner ${env.OWNER_TOKEN ?? ""}`, "content-type": "application/json" };
    await exports.default.fetch(
      new Request(`${ORIGIN}/w/${workspace}/v1/no_such_operation`, { method: "POST", headers: owner, body: "{}" }),
    );
    const { request, seen } = endless(new Uint8Array(64 * 1024).fill(32));

    const response = await exports.default.fetch(
      new Request(`${ORIGIN}/w/${workspace}/v1/apply_topology`, {
        method: "POST",
        headers: owner,
        body: request.body,
      }),
    );

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 413,
      body: { error: { code: "request_body_too_large" } },
    });
    expect(seen.cancelled).toBe(true);
  });

  it("leaves a body past the bound with its Content-Length for the core to refuse, through the Worker", async () => {
    const workspace = "body-beta";
    const owner = { authorization: `Owner ${env.OWNER_TOKEN ?? ""}`, "content-type": "application/json" };
    await exports.default.fetch(
      new Request(`${ORIGIN}/w/${workspace}/v1/no_such_operation`, { method: "POST", headers: owner, body: "{}" }),
    );
    const size = REQUEST_BODY_MAX_BYTES + 5_000;

    const response = await exports.default.fetch(
      new Request(`${ORIGIN}/w/${workspace}/v1/apply_topology`, {
        method: "POST",
        headers: { ...owner, "content-length": String(size) },
        body: new Uint8Array(size).fill(32),
      }),
    );

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 413,
      body: { error: { code: "request_body_too_large" } },
    });
  });
});
