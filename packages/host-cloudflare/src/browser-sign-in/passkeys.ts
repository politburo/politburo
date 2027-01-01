import { passkey } from "@better-auth/passkey";
import { REQUEST_BODY_MAX_BYTES, Secret } from "@politburo/core";
import { betterAuth } from "better-auth/minimal";
import { readBody } from "../request-body/request-body.ts";
import { type Binding, type BrowserStore, browserOptions, digest } from "./browser-sign-in.ts";
import { boundSession, type Directory } from "./directory-sign-in.ts";

type Registration = { readonly name: string; readonly response: object };
type Access = Binding & { readonly records: BrowserStore; readonly binding: string; readonly headers: Headers };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read before opening the directory transaction. Never pass through plugin flags such as createSession. */
export async function passkeyBody(request: Request): Promise<
  | {
      readonly name: unknown;
      readonly response: object;
      readonly data: Record<string, unknown>;
      readonly id: string;
    }
  | undefined
> {
  const bytes = await readBody(request);
  if (!bytes || bytes.length > REQUEST_BODY_MAX_BYTES) return undefined;
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  if (!record(body) || !record(body.response)) return undefined;
  const response = body.response;
  if (
    response.type !== "public-key" ||
    typeof response.id !== "string" ||
    response.id !== response.rawId ||
    !record(response.response) ||
    typeof response.response.clientDataJSON !== "string"
  )
    return undefined;
  return { name: body.name, response, data: response.response, id: response.id };
}

export async function registrationBody(request: Request): Promise<Registration | undefined> {
  const body = await passkeyBody(request);
  if (
    !body ||
    typeof body.name !== "string" ||
    !body.name.trim() ||
    body.name.length > 64 ||
    typeof body.data.attestationObject !== "string"
  )
    return undefined;
  return { name: body.name.trim(), response: body.response };
}

async function access(directory: Directory, request: Request): Promise<Access | undefined> {
  if (request.method !== "POST") return undefined;
  const session = await boundSession(directory, request);
  if (!session || request.headers.get("origin") !== session.records.origin) return undefined;
  const { records, subject, fingerprint } = session;
  const binding = await digest(new Secret(JSON.stringify([session.id, subject, fingerprint, records.origin])));
  const headers = new Headers({ cookie: request.headers.get("cookie") ?? "", origin: records.origin });
  return { records, subject, fingerprint, binding, headers };
}

export function privateField(value: string): {
  type: "string";
  input: false;
  returned: false;
  defaultValue: () => string;
} {
  return { type: "string", input: false, returned: false, defaultValue: () => value } as const;
}

function client(current: Access) {
  const { records, subject, fingerprint, binding } = current;
  const origin = records.origin;
  const rpID = new URL(origin).hostname;
  const plugin = passkey({
    rpID,
    rpName: "Politburo",
    origin,
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
    schema: { passkey: { modelName: "browser_passkey" } },
    registration: {
      afterVerification: async ({ context, user }) => {
        // The plugin returns the context of the consumed challenge, even
        // when another session of the same person supplies its signed cookie.
        if (context !== binding || user.id !== subject) throw new Error("Registration binding changed");
      },
    },
  });
  const model = plugin.schema.passkey;
  return betterAuth({
    ...browserOptions(records, () => current),
    verification: {
      modelName: "browser_challenge",
      additionalFields: {
        subject: privateField(subject),
        fingerprint: privateField(fingerprint),
        ceremony: privateField("registration"),
        binding: privateField(binding),
        origin: privateField(origin),
        rpId: privateField(rpID),
      },
    },
    plugins: [
      {
        ...plugin,
        schema: { passkey: { ...model, fields: { ...model.fields, fingerprint: privateField(fingerprint) } } },
      },
    ],
  }).api;
}

export async function registrationOptions(directory: Directory, request: Request): Promise<Response> {
  const current = await access(directory, request);
  if (!current) return new Response(null, { status: 401 });
  // Do not let stale credentials exclude a device from registering again.
  directory.sql.exec(
    "DELETE FROM browser_passkey WHERE userId = ? AND fingerprint <> ?",
    current.subject,
    current.fingerprint,
  );
  const response = await client(current).generatePasskeyRegistrationOptions({
    query: { context: current.binding },
    headers: current.headers,
    asResponse: true,
  });
  return challengeResponse(response);
}

export function challengeResponse(response: Response): Response {
  const cookie = response.headers.get("set-cookie");
  if (!response.ok || !cookie) return new Response(null, { status: 400 });
  return new Response(response.body, {
    headers: { "set-cookie": cookie, "content-type": "application/json", "cache-control": "private, no-store" },
  });
}

export async function registerPasskey(
  directory: Directory,
  given: { readonly request: Request; readonly body: Registration },
): Promise<Response> {
  const current = await access(directory, given.request);
  if (!current) return new Response(null, { status: 401 });
  const result = await client(current).verifyPasskeyRegistration({
    body: given.body,
    headers: current.headers,
    asResponse: true,
  });
  return new Response(null, { status: result.ok ? 204 : 400 });
}

export async function listPasskeys(
  directory: Directory,
  request: Request,
): Promise<readonly { readonly id: string; readonly name: string }[] | undefined> {
  const session = await boundSession(directory, request);
  if (!session) return undefined;
  return directory.sql
    .exec<{ id: string; name: string }>(
      `SELECT p.id, coalesce(p.name, '') AS name FROM browser_passkey p
     WHERE p.userId = ? AND p.fingerprint = ? ORDER BY p.createdAt, p.id`,
      session.subject,
      session.fingerprint,
    )
    .toArray();
}

export async function removePasskey(
  directory: Directory,
  given: { readonly request: Request; readonly id: string },
): Promise<boolean> {
  const current = await access(directory, given.request);
  if (!current) return false;
  return (
    directory.sql
      .exec(
        "DELETE FROM browser_passkey WHERE id = ? AND userId = ? AND fingerprint = ? RETURNING id",
        given.id,
        current.subject,
        current.fingerprint,
      )
      .toArray().length === 1
  );
}
