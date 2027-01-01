# Where should the browser sign in (#692)?

Give the web view an optional origin of its own so clearing browser storage affects only that site and a deployment can choose a lasting passkey host before registration. Keep link issuance at the API address and redirect only page reads to the configured origin, so existing CLIs still work and a form never follows a redirect to another site.

Decided by the maintainer, 31 Dec 2026.
