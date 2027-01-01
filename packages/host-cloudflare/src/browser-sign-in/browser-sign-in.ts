import { kyselyAdapter } from "@better-auth/kysely-adapter";
import { Secret } from "@politburo/core";
import type { BetterAuthOptions } from "better-auth";
import { betterAuth } from "better-auth/minimal";
import { magicLink } from "better-auth/plugins/magic-link";
import { Kysely, SqliteDialect } from "kysely";
import { objectDatabase } from "./store.ts";

/** One directory call. The library never receives a public route or a caller's headers. */
export type BrowserStore = {
  readonly sql: SqlStorage;
  readonly origin: string;
  readonly secret: Secret<string>;
};

/** The same token binding goes on the link and the session made from it. */
export type Binding = {
  readonly subject: string;
  readonly fingerprint: string;
};

export async function digest(value: Secret<string>): Promise<string> {
  const bytes = new TextEncoder().encode(value.reveal());
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

// The link plugin prefixes the result of its custom hasher with "magic-link:".
// The directory reads the binding by this key before asking the plugin to
// consume it. A mismatch between the two keys therefore fails closed.
export async function linkKey(token: Secret<string>): Promise<string> {
  return `magic-link:${await digest(token)}`;
}

const sessionOptions = {
  modelName: "browser_session",
  cookieCache: { enabled: false },
  disableSessionRefresh: true,
};

/** Both private clients read the same signed session. Each owns a separate verification table. */
export function browserOptions(store: BrowserStore, required: () => Binding): BetterAuthOptions {
  const additionalFields = {
    subject: { type: "string", input: false, returned: false, defaultValue: () => required().subject },
    fingerprint: { type: "string", input: false, returned: false, defaultValue: () => required().fingerprint },
  } as const;
  return {
    baseURL: store.origin,
    secret: store.secret.reveal(),
    // Give the minimal entry point our dialect directly. Detecting a
    // database automatically would bundle a dynamic import of Node SQLite.
    database: kyselyAdapter(new Kysely({ dialect: new SqliteDialect({ database: objectDatabase(store.sql) }) }), {
      type: "sqlite",
      transaction: false,
    }),
    telemetry: { enabled: false },
    logger: { disabled: true },
    emailAndPassword: { enabled: false },
    advanced: { useSecureCookies: true },
    user: { modelName: "browser_user" },
    account: { modelName: "browser_account" },
    session: { ...sessionOptions, additionalFields },
    verification: { modelName: "browser_link", additionalFields },
    trustedOrigins: [store.origin],
  };
}

function auth(
  store: BrowserStore,
  write?: { readonly binding: Binding; readonly receive?: (token: Secret<string>) => void },
) {
  function required(): Binding {
    if (!write) throw new Error("A browser record needs its token binding");
    return write.binding;
  }
  return betterAuth({
    ...browserOptions(store, required),
    plugins: [
      magicLink({
        expiresIn: 300,
        disableSignUp: true,
        storeToken: { type: "custom-hasher", hash: (token) => digest(new Secret(token)) },
        sendMagicLink: async ({ token }) => {
          if (!write?.receive) throw new Error("Only a link request can issue a link");
          write.receive(new Secret(token));
        },
      }),
    ],
  });
}

/** The directory supplies the address of an existing user. Nothing is sent by email. */
export async function issueLink(
  store: BrowserStore,
  given: Binding & { readonly email: string },
): Promise<Secret<string>> {
  let issued: Secret<string> | undefined;
  const instance = auth(store, {
    binding: given,
    receive: (token) => {
      issued = token;
    },
  });
  await instance.api.signInMagicLink({ body: { email: given.email }, headers: new Headers() });
  if (!issued) throw new Error("Better Auth did not issue a link");
  return issued;
}

/** Only the signed cookie leaves the host. Discard the library's response body, including the raw session token. */
export async function redeemLink(
  store: BrowserStore,
  given: Binding & { readonly token: Secret<string> },
): Promise<Secret<string> | undefined> {
  const response = await auth(store, { binding: given }).api.magicLinkVerify({
    query: { token: given.token.reveal() },
    headers: new Headers(),
    asResponse: true,
  });
  if (!response.ok) return undefined;
  return sessionCookie(response);
}

export function sessionCookie(response: Response): Secret<string> {
  const cookie = response.headers
    .getSetCookie()
    .find((value) => value.startsWith("__Secure-better-auth.session_token="));
  if (!cookie) throw new Error("Better Auth did not set the session cookie");
  return new Secret(cookie);
}

/** Read the signed cookie through Better Auth on every call. */
export async function sessionId(store: BrowserStore, cookie: Secret<string>): Promise<string | undefined> {
  const session = await auth(store).api.getSession({ headers: new Headers({ cookie: cookie.reveal() }) });
  return session?.session.id;
}
