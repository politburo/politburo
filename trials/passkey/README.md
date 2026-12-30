# Passkey sign-in trial (#569)

A trial of [Better Auth](https://better-auth.com) 1.7.32 with its passkey and magic-link plugins, as the web view's browser sign-in. It is a Worker of its own, with one Durable Object standing in for the deployment's directory: the people, each with a token, and Better Auth's tables beside them in the object's SQLite. Nothing here is part of the host, and nothing is deployed. The answer is in [docs/decisions/569-browser-sign-in-better-auth.md](../../docs/decisions/569-browser-sign-in-better-auth.md).

## How it runs

- **The tests** run in the Workers pool, as the host's do, as part of `pnpm check`. They cover the one-use link, renewal and removal.
- **The browser run** needs Playwright's Chromium on the machine. From this folder, start the Worker with `npx wrangler dev --port 8787 --ip 127.0.0.1`, then run `node browser/passkey-run.mjs http://localhost:8787`. It prints a line for each step and stops at the first that fails.

## What it showed

- **The store.** Better Auth reaches the object's SQLite through Kysely, by a small dialect in `src/store.ts` over `ctx.storage.sql`, with its transactions off, since a Durable Object already runs each request on its own. Its migrations make five tables (`user`, `session`, `account`, `verification`, `passkey`) at the object's start. In the host these would go in the existing directory object, with no new Durable Object class and so no new migration tag for a first deploy. The core sees none of it.
- **The link.** `POST /trial/people/:id/link` with the person's token gives a link that works once, for 300 seconds. A test shows it signs that person in, is refused at its second use, works at its limit and is refused 1 ms past it, is never made for a token the directory does not hold, and never makes a user: a link for an address with no user is refused.
- **Better Auth's own link route takes any address,** so `/api/auth/sign-in/magic-link` is closed (404). The trial makes the link itself, through the plugin's own call, only after checking the token.
- **A person has no email,** so each gets an address in the reserved `.invalid` domain, which no mail reaches. Adding a person to the directory is the one place a user is made.
- **The passkey,** with a virtual authenticator over the DevTools protocol in real Chromium, passed all 12 steps. A person signed in by a link registers a passkey, sees it listed, signs out, and signs in with it and no link. They then delete it, and the deleted passkey is refused (401). A second passkey also signs them in. When the owner removes the person, the browser session ends and the removed person's passkey is refused.
- **Renewing a person's token ends their sessions** (Better Auth's `deleteUserSessions`), and their passkeys stay theirs.
- **Removing a person must delete Better Auth's user** (`deleteUser`), which takes their sessions and passkeys with it. The first version ended the sessions alone, and the browser run caught the removed person's passkey signing them in again; a test now covers it, and fails when the deletion is taken out.
- **Every request reads the session row:** the cookie cache is off, so deleting the rows ends a session at once.

## What it costs

- **Bundle,** from `wrangler deploy --dry-run`: the host today is 1517 KiB (279 KiB gzip); the trial Worker is 2621 KiB (471 KiB gzip). The largest parts are Kysely (680 KiB before minifying), Zod (458 KiB, the version the core already uses), `better-auth` (417 KiB), `@better-auth/core` (302 KiB) and `@simplewebauthn/server` (170 KiB).
- **Dependencies,** pinned exactly in `package.json`: `better-auth`, `@better-auth/passkey`, `kysely` and `@simplewebauthn/browser`. They bring in about forty packages: `@better-auth/core`, `utils`, `telemetry` and its five adapters (drizzle, kysely, memory, mongo, prisma), `@better-fetch/fetch`, `better-call`, `@simplewebauthn/server`, `@hexagon/base64`, `@levischuck/tiny-cbor`, `@noble/ciphers`, `@noble/hashes`, `@peculiar/x509` with eleven `@peculiar/asn1-*` packages and `@peculiar/utils`, `asn1js`, `pvtsutils`, `pvutils`, `jose`, `defu`, `nanostores`, `rou3`, `set-cookie-parser`, `@standard-schema/spec`, `reflect-metadata`, `tsyringe` and `tslib`. None has an install script.
- **Types.** Better Auth's published types name `bun:sqlite`, `node:sqlite`, `node:async_hooks` and the DOM's `AuthenticatorSelectionCriteria`, which a Worker's types do not declare, so they check only with `skipLibCheck`. The type of a Better Auth instance cannot be written out, so a function that returns one cannot be exported under `isolatedDeclarations`. The host would keep Better Auth inside one module behind its identity interface, and need both settings relaxed there.

## The other way

The same sign-in without Better Auth would use `@simplewebauthn/server` (13.3.3) for the WebAuthn ceremonies: 687 KiB (124 KiB gzip) bundled alone, and about fifteen of the packages above. The host would then write the rest itself:

- **Four tables in the directory object:** one-use links (a hash, the person, an expiry and a used mark), sessions (a hash of the cookie, the person and an expiry), challenges (one per ceremony, short-lived) and passkeys (the credential id, public key, counter, transports and a name).
- **About six routes:** open a link, register a passkey (options, then verify), sign in with one (options, then verify), list, delete and sign out.
- **The cookie:** a random value, `HttpOnly`, `Secure` and `SameSite=Lax`, checked against its hash on each request.
- **Removal and renewal:** removing a person deletes their rows in all four tables, and renewing deletes their sessions and links.

The person tokens' HMAC and the directory already hold most of what the link needs. What it takes on is getting the WebAuthn checks (origin, relying party, challenge, counter) and the cookie handling right without a library that has already had them reviewed.
