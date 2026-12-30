import { passkey } from "@better-auth/passkey";
import { betterAuth } from "better-auth";
import { magicLink } from "better-auth/plugins";
import { SqliteDialect } from "kysely";
import { objectDatabase } from "./store.ts";

/** How long a sign-in link works, in seconds: Better Auth counts in seconds. */
export const LINK_SECONDS = 300;

/**
 * Better Auth keys a user by email, and a person in the directory has none:
 * each person gets an address in the reserved `.invalid` domain, which no
 * mail can reach, so no link is ever sent anywhere.
 */
export function personEmail(personId: string): string {
  return `${personId}@people.invalid`;
}

/**
 * The deployment owner's address, in a domain of its own, so no person's id
 * can share it.
 */
export const OWNER_EMAIL = "owner@owner.invalid";

/** The link Better Auth made, handed back to the caller instead of mailed. */
export type LinkSink = { url?: string };

export type AuthSettings = {
  readonly sql: SqlStorage;
  readonly baseURL: string;
  readonly secret: string;
  readonly sink: LinkSink;
};

/**
 * One Better Auth for one request, over the object's SQLite. Nothing of it
 * lives between calls: its state is the tables.
 */
export function makeAuth(settings: AuthSettings) {
  const origin = new URL(settings.baseURL).origin;
  return betterAuth({
    baseURL: settings.baseURL,
    basePath: "/api/auth",
    secret: settings.secret,
    database: {
      dialect: new SqliteDialect({ database: objectDatabase(settings.sql) }),
      type: "sqlite",
      transaction: false,
    },
    telemetry: { enabled: false },
    emailAndPassword: { enabled: false },
    // Every request reads the session row, so deleting the rows ends the
    // sessions at once; a cookie cache would let one outlive its row.
    session: { cookieCache: { enabled: false } },
    trustedOrigins: [origin],
    plugins: [
      magicLink({
        expiresIn: LINK_SECONDS,
        disableSignUp: true,
        storeToken: "hashed",
        sendMagicLink: async ({ url }) => {
          settings.sink.url = url;
        },
      }),
      passkey({ rpID: new URL(settings.baseURL).hostname, rpName: "Politburo trial", origin }),
    ],
  });
}

export type Auth = ReturnType<typeof makeAuth>;
