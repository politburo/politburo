# What ends a browser sign-in? (#631)

Keep the subject and a SHA-256 fingerprint of the issuing token on every link. Copy both from the verified link to the session. The directory can reproduce a person's current token from their id and generation. For the owner it checks the configured token and id. Check again on every use so a write that finishes after cleanup still carries the old fingerprint.

[Renewal and removal](../design/mcp-tool-surface.md#peoples-mailboxes) delete the affected records. The directory keeps a removed person's id and raises their generation. Adding the same display name gets a new id. The owner has no directory row, so rotating the owner token invalidates records at use. Never restore a leaked token.

The [host bundle](631-host-bundle.md) uses the [trial's](../../trials/passkey/README.md) magic link plugin privately. Give it a reserved address for an existing user, disable sign-up and store only a hash of the link token. Only the signed, secure, HTTP-only session cookie leaves the redemption call. Each lookup reads the session table. Derive the signing key separately from the deployment secret. The library has no public handler here.

Decided for the first part of #631, 31 Dec 2026.
