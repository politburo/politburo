# Can the directory keep passkeys separate from sign-in links? (#632)

Yes. [The ruling](https://github.com/politburo/politburo/issues/632#issuecomment-8269043140) splits the work into five changes. Step 8 adds two empty tables to the existing directory. No operation uses them yet. The first open that commits step 8 sets the rollback floor, even before anyone registers a passkey. Deploy it alone and fix forward. The upgrade test keeps a populated step 7 session and an unused link usable, then checks that a step 7 opener refuses the directory.

## What the local trial proved

Before fixing the tables, we ran Better Auth minimal, the unmodified `@better-auth/passkey` plugin and `@better-auth/kysely-adapter`, all 1.7.32, with Kysely 0.29.10 and the host's SQLite statement wrapper over in-memory Node 24.22.3 SQLite. Chromium 156.0.8078.79 used a fresh virtual authenticator with user verification on an intercepted test origin. The trial used a synthetic user, issued two links, redeemed one and left the other unused. It passed again with the exact step 8 SQL.

- Create a separate Better Auth instance per call. Link calls map verification to `browser_link`. Passkey calls map it to `browser_challenge`. At each options call there was one challenge. After verification there were none and the spare link remained. The plugin stores the expected challenge in its value. The host supplies the ceremony, exact origin, relying party ID and session or pre-session binding through verification additional fields. Only registration has a subject and fingerprint at that point.
- For registration, copy the verified session's subject and fingerprint to the challenge. Before verification capture that binding for this call. Extend the plugin's returned passkey schema in the host with a server-only fingerprint field whose default reads the captured value. Registration wrote the same fingerprint to the passkey. The plugin supplies the user ID. The host must check it matches the subject.
- Delete the first session and authenticate with the registered key. The plugin's authentication `afterVerification` callback runs before session creation. Look up the verified credential ID there and supply its user ID and fingerprint to the session field defaults. The new session carried the original fingerprint. This local proof exercised the library and storage mapping. It used a synthetic binding and did not test the deployed host, concurrent invalidation or browser request protections. The later operations must still check that the binding is current on every use, including after a late write, and enforce the session and origin checks.

The relying party ID is the exact hostname of the configured web origin. Changing that hostname leaves passkeys behind. Use a new CLI link and register again. Keep token-only actions closed to browser sessions. Follow the verifier's counter rule. Two zeroes are accepted for authenticators without a counter. If either value is positive, the new counter must exceed the stored one.

## Worker size

Wrangler local dry runs against 4e2b69b measured 695.93 KiB gzip by default and 488.51 KiB minified. With step 8 the figures were 696.16 and 488.80 KiB, increases of 0.23 and 0.29 KiB. This change adds no dependency, compatibility flag or Durable Object class.

Decided by the lead with the owners’ approval, 1 Jan 2027 UTC.
