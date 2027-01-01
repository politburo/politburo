import { passkey } from "@better-auth/passkey";
import { Secret } from "@politburo/core";
import { betterAuth } from "better-auth/minimal";
import { webOrigin } from "../web-origin/web-origin.ts";
import { type Binding, browserOptions, digest, sessionCookie, sessionId } from "./browser-sign-in.ts";
import { admitted, type Directory, store } from "./directory-sign-in.ts";
import { challengeResponse, passkeyBody, privateField } from "./passkeys.ts";

type Assertion = {
  readonly id: string;
  readonly rawId: string;
  readonly type: "public-key";
  readonly clientExtensionResults: Record<string, never>;
  readonly response: {
    readonly clientDataJSON: string;
    readonly authenticatorData: string;
    readonly signature: string;
  };
};

export async function authenticationBody(request: Request): Promise<Assertion | undefined> {
  const body = await passkeyBody(request);
  if (!body || typeof body.data.authenticatorData !== "string" || typeof body.data.signature !== "string")
    return undefined;
  const { clientDataJSON, authenticatorData, signature } = body.data;
  if (typeof clientDataJSON !== "string") return undefined;
  return {
    id: body.id,
    rawId: body.id,
    type: "public-key" as const,
    clientExtensionResults: {},
    response: { clientDataJSON, authenticatorData, signature },
  };
}

// Both calls run inside a directory transaction. A deletion or renewal that
// wins before completion is visible even if the browser already signed.
async function client(directory: Directory, request: Request, assertion?: Assertion) {
  const url = new URL(request.url);
  if (
    request.method !== "POST" ||
    request.headers.get("origin") !== url.origin ||
    webOrigin(directory.env, url) !== url.origin
  )
    return undefined;
  const records = await store(directory, request);
  const { origin, sql } = records;
  const rpID = url.hostname;
  const cookie = request.headers.get("cookie") ?? "";
  const previous = cookie ? await sessionId(records, new Secret(cookie)) : undefined;
  const binding = await digest(new Secret(JSON.stringify(["authentication", origin, rpID, previous ?? null])));
  let verified: Binding | undefined;
  const plugin = passkey({
    origin,
    rpID,
    rpName: "Politburo",
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
    schema: { passkey: { modelName: "browser_passkey" } },
    authentication: {
      afterVerification: async () => {
        if (!assertion) throw new Error("Expected a verified assertion");
        const row = sql
          .exec<Binding>(
            "SELECT userId AS subject, fingerprint FROM browser_passkey WHERE credentialID = ?",
            assertion.id,
          )
          .toArray()[0];
        if (!row || !(await admitted(directory, row))) throw new Error("Passkey no longer current");
        verified = row;
      },
    },
  });
  const api = betterAuth({
    ...browserOptions(records, () => {
      if (!verified) throw new Error("Expected a current passkey");
      return verified;
    }),
    verification: {
      modelName: "browser_challenge",
      // The plugin verifies the signed cookie. Scope its one-use lookup
      // to the issuing origin and the session being replaced as well.
      storeIdentifier: { hash: (identifier) => digest(new Secret(JSON.stringify([binding, identifier]))) },
      additionalFields: {
        ceremony: privateField("authentication"),
        binding: privateField(binding),
        origin: privateField(origin),
        rpId: privateField(rpID),
      },
    },
    plugins: [
      {
        ...plugin,
        schema: {
          passkey: {
            ...plugin.schema.passkey,
            fields: { ...plugin.schema.passkey.fields, fingerprint: { type: "string", input: false, returned: false } },
          },
        },
      },
    ],
  }).api;
  return { api, previous, headers: new Headers({ origin, cookie }) };
}

export async function authenticationOptions(directory: Directory, request: Request): Promise<Response> {
  const current = await client(directory, request);
  if (!current) return new Response(null, { status: 401 });
  // Omit the session cookie so the plugin never enumerates the current
  // user's keys or restricts account switching to that person.
  const result = await current.api.generatePasskeyAuthenticationOptions({ headers: new Headers(), asResponse: true });
  return challengeResponse(result);
}

export async function authenticate(
  directory: Directory,
  given: { readonly request: Request; readonly body: Assertion },
): Promise<Response> {
  const current = await client(directory, given.request, given.body);
  if (!current) return new Response(null, { status: 401 });
  const result = await current.api.verifyPasskeyAuthentication({
    body: { response: given.body },
    headers: current.headers,
    asResponse: true,
  });
  if (!result.ok) return new Response(null, { status: 401 });
  const cookie = sessionCookie(result);
  if (current.previous) directory.sql.exec("DELETE FROM browser_session WHERE id = ?", current.previous);
  return new Response(null, {
    status: 204,
    headers: { "set-cookie": cookie.reveal(), "cache-control": "private, no-store" },
  });
}
