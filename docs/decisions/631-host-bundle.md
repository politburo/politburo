# What does browser sign-in add to the Worker? (#631)

Use Better Auth’s minimal entry point with the Kysely adapter supplied directly. Automatic database detection brings a dynamic Node SQLite import into the Worker. For the single-file package, select the portable worker and browser exports. Wrangler’s default source build can also select workerd exports that reference Node built-ins. Both builds issued a link, redeemed it and read the resulting session in local Workers with the same compatibility date and no extra flags.

The [trial](../../trials/passkey/README.md) used the host configuration with Wrangler’s local dry run, then repeated it with `--minify`. Both columns below are gzip sizes in KiB. The trial included passkeys. This step leaves them out.

| Source build | Default | Minified |
| --- | ---: | ---: |
| Trial #569 | 710 | 489 |
| Host at e2da297 | 377.36 | 284.32 |
| Host with browser records | 680.20 | 476.08 |
| Host with sign-in pages (part 2, no further runtime dependencies) | 689.04 | 483.21 |

Each new direct runtime dependency is pinned. Wrangler’s metafile attributes the following bytes to its inputs before gzip. The numbers exclude shared code and transitive dependencies. Compression works across the bundle, so the gzip totals above include those effects.

| Package | Version | Default bytes | Minified bytes |
| --- | --- | ---: | ---: |
| `better-auth` | 1.7.32 | 392,574 | 191,381 |
| `@better-auth/kysely-adapter` | 1.7.32 | 36,853 | 16,594 |
| `kysely` | 0.29.10 | 609,359 | 187,743 |

The build test uses `es-module-lexer` 2.3.2 only in development. It reads imports before dead code can disappear and ignores SQL and comments. The package permits only `cloudflare:workers` and still rejects `require`.

Decided for the first part of #631, 31 Dec 2026.
