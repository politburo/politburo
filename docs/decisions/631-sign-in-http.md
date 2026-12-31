# How does a one-use link reach the browser? (#631)

Send an empty POST to `/sign-in/link` with an existing Owner or Person authorization header from the CLI. No browser origin or cookie grants issuance. Resolve the JSON answer’s relative `path` against the same origin. Only the five-minute value goes to the browser.

A GET of `/sign-in?token=…` reads no directory state. Even without script the browser can submit the hidden value to `/sign-in`. Require the exact Origin on the form POST. Keep the referrer at the origin and forbid caching. Redirect successful requests with 303 to `/workspaces`. Do not expose the library’s routes.

**Rollout gate.** A request reaches infrastructure before the Worker can remove its query. Exclude this route or redact it at every logging layer [before deployment](../your-own.md#1-deploy-the-server). The Worker passes only the origin and required headers into the directory. It drops error detail at the HTTP boundary. The browser checks use local synthetic data and keep sign-in pages out of screenshots and traces.

The source bundle measured 687.56 KiB gzip and 482.00 KiB minified gzip in local Wrangler dry runs, below the [trial](631-host-bundle.md). No new runtime dependencies.

Decided for #631 part 2, 31 Dec 2026.
