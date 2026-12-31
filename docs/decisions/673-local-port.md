# When may a local server start again? (#673)

Allow up to three [local starts](../design/runtime-and-deployment.md#deploying-the-cloudflare-host) before clients connect, only when Wrangler reports the chosen socket already in use. Another process can take the port after the probe closes. A failed part still fails the check job even when checkout never ran and the timing script is absent.

Decided by the lead, 31 Dec 2026.
