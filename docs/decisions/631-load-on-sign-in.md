# When does the directory load Better Auth? (#631)

Load the sign-in module on the first browser call. Import it before the storage transaction so the transaction only covers the work on the records. The schema stays available on every open. The package still bundles the module into its one Worker file.

Importing Better Auth when the Worker started pushed unrelated first requests over their existing five-second test limit. These are single local observations of the same two Vitest files with one worker, in milliseconds. They include test module loading and do not predict production latency.

| First request in its file | Base 9eedb11 | Eager import cf866cd | On demand |
| --- | ---: | ---: | ---: |
| Public page | 433 | Timed out at 5,085 | 200 |
| Oversized body | 808 | Timed out at 5,013 | 1,075 |

A local Worker probe ran the public page and a sign-in in both orders. The packaged Worker and the Wrangler source build each issued a link, redeemed it and identified the viewer on the first call. Keep the checks and timeouts unchanged. The [bundle comparison](631-host-bundle.md) includes the cost of loading on demand.

Decided for the first part of #631, 31 Dec 2026.
