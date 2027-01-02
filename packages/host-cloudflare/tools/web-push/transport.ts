import { Secret } from "@politburo/core";
import { expect, it } from "vitest";
import { recordKeys, type SigningPair, signingInput } from "../../src/web-push/crypto.ts";
import { type PushAttempt, pushEndpointAllowed, sendPush } from "../../src/web-push/transport.ts";
import { workspaceId } from "../../src/workspace-id/workspace-id.ts";

const services = { hosts: ["push.example.invalid"], subdomainsOf: ["service.example.invalid"] };
const destination = "https://push.example.invalid/delivery/device";

async function fixture(): Promise<PushAttempt & { device: SigningPair }> {
  const workspace = workspaceId("shop");
  if (!workspace.ok) throw new Error("Invalid sample workspace");
  const signer = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const device = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  if (!("privateKey" in signer) || !("publicKey" in device)) throw new Error("Missing sample pair");
  const point = await crypto.subtle.exportKey("raw", device.publicKey);
  if (!(point instanceof ArrayBuffer)) throw new Error("Expected raw point");
  return {
    device,
    endpoint: new Secret(destination),
    services,
    workspace: workspace.value,
    signer: new Secret(signer),
    contact: "https://site.example.invalid/contact",
    receiver: new Uint8Array(point),
    auth: new Secret(crypto.getRandomValues(new Uint8Array(16))),
    nowSeconds: 1700000000,
    ttl: 120,
    signal: new AbortController().signal,
  };
}

export function checkTransport(): void {
  it("delivers a verifiable request and only the workspace notice, freshly encrypted each time", async () => {
    const { device, ...input } = await fixture();
    const captured: Request[] = [];
    for (let n = 0; n < 2; n++) {
      expect(
        await sendPush(input, async (request) => {
          captured.push(request);
          return new Response(null, { status: 201 });
        }),
      ).toBe("accepted");
    }
    expect(captured.length).toBe(2);
    let previous: Uint8Array | undefined;
    for (const request of captured) {
      expect(request.method).toBe("POST");
      expect(request.url === destination).toBe(true);
      expect(request.headers.get("TTL")).toBe("120");
      expect(request.headers.get("Content-Encoding")).toBe("aes128gcm");
      expect(request.headers.get("Content-Type")).toBe("application/octet-stream");
      const fields = /^vapid t=([\w-]+\.[\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(
        request.headers.get("Authorization") ?? "",
      );
      if (!fields?.[1] || !fields[2] || !fields[3]) throw new Error("Missing signed authorization");
      const message = signingInput({ aud: "https://push.example.invalid", exp: 1700003600, sub: input.contact });
      expect(fields[1] === new TextDecoder().decode(message)).toBe(true);
      const signature = Uint8Array.from(atob(fields[2].replaceAll("-", "+").replaceAll("_", "/")), (c) =>
        c.charCodeAt(0),
      );
      expect(
        await crypto.subtle.verify(
          { name: "ECDSA", hash: "SHA-256" },
          input.signer.reveal().publicKey,
          signature,
          message,
        ),
      ).toBe(true);
      const body = new Uint8Array(await request.arrayBuffer());
      expect([...body.slice(16, 21)]).toEqual([0, 0, 16, 0, 65]);
      const salt = body.slice(0, 16);
      const sender = body.slice(21, 86);
      if (previous) {
        expect(salt).not.toEqual(previous.slice(0, 16));
        expect(sender).not.toEqual(previous.slice(21, 86));
      }
      previous = body;
      const { key, algorithm } = await recordKeys(
        device.privateKey,
        sender,
        input.receiver,
        sender,
        input.auth.reveal(),
        salt,
      );
      const opened = await crypto.subtle.decrypt(algorithm, key, body.slice(86));
      expect(new TextDecoder().decode(opened)).toBe("New message in shop\u0002");
    }
  });

  it("checks the parsed endpoint before registration and again before any request", async () => {
    const input = await fixture();
    for (const candidate of [
      "http://push.example.invalid/device",
      "https://user:pass@push.example.invalid",
      "https://push.example.invalid@elsewhere.invalid",
      "https://push.example.invalid:8443",
      "https://badpush.example.invalid",
      "https://x.push.example.invalid",
      "https://push.example.invalid.evil.invalid",
      "https://notservice.example.invalid",
      "https://service.example.invalid",
      "https://service.example.invalid.evil.invalid",
      "https://.service.example.invalid",
      "https://push.example.invalid/#fragment",
      "/device",
    ]) {
      const endpoint = new Secret(candidate);
      expect(pushEndpointAllowed(endpoint, services)).toBe(false);
      let called = false;
      expect(
        await sendPush({ ...input, endpoint }, async () => {
          called = true;
          return new Response(null, { status: 201 });
        }),
      ).toBe("permanent");
      expect(called).toBe(false);
    }
    expect(pushEndpointAllowed(new Secret("https://PUSH.example.invalid:443/device"), services)).toBe(true);
    expect(pushEndpointAllowed(new Secret("https://x.y.service.example.invalid/path"), services)).toBe(true);
    expect(pushEndpointAllowed(input.endpoint, { hosts: [], subdomainsOf: [] })).toBe(false);
  });

  it("classifies a single fake response and never follows a redirect", async () => {
    const input = await fixture();
    for (const [status, answer] of [
      [201, "accepted"],
      [404, "gone"],
      [410, "gone"],
      [400, "permanent"],
      [403, "permanent"],
      [307, "permanent"],
      [408, "temporary"],
      [429, "temporary"],
      [503, "temporary"],
    ] as const) {
      let calls = 0;
      let manual = false;
      const result = await sendPush(input, async (request) => {
        calls++;
        manual = request.redirect === "manual";
        return new Response(null, { status, headers: { Location: "https://elsewhere.invalid" } });
      });
      expect([result, calls, manual]).toEqual([answer, 1, true]);
    }
    expect(
      await sendPush(input, async () => {
        throw new Error("offline");
      }),
    ).toBe("temporary");
  });

  it("never submits an invalid subscription or an already cancelled attempt", async () => {
    const input = await fixture();
    let calls = 0;
    const service = async () => {
      calls++;
      return new Response(null, { status: 201 });
    };
    expect(await sendPush({ ...input, auth: new Secret(new Uint8Array(15)) }, service)).toBe("permanent");
    expect(await sendPush({ ...input, receiver: new Uint8Array(65) }, service)).toBe("permanent");
    expect(await sendPush({ ...input, contact: "http://site.example.invalid/" }, service)).toBe("permanent");
    for (const ttl of [-1, 301, 1.5]) expect(await sendPush({ ...input, ttl }, service)).toBe("permanent");
    const stop = new AbortController();
    stop.abort();
    expect(await sendPush({ ...input, signal: stop.signal }, service)).toBe("temporary");
    expect(calls).toBe(0);
  });
}
