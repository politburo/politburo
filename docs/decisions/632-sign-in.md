# How does a passkey replace a browser session? (#632)

The directory asks Better Auth for discoverable sign-in options without sending the current session to the plugin. This keeps the list of registered keys private and lets the browser choose a different account. The host requires a POST at the web address with its exact Origin. The plugin checks the signed challenge cookie, expiry, exact origin, relying party ID (the hostname), user verification and signature. The lookup hashes the cookie identifier together with the ceremony, origin, relying party and previous session ID, or a signed-out marker. The signed cookie identifies the individual challenge even when signed out.

The directory serialises completion, deletion and renewal in storage transactions. After verification and before the counter update and session creation, the host reads the key again and checks the stored subject and fingerprint against the current person or owner. The new session inherits that binding. Only the signed session cookie leaves the directory. Success removes the previous session in the same transaction. Failure leaves it alone. A later renewal invalidates the new session too.

Follow the pinned library’s counter rule. A passkey that always reports zero works repeatedly. If either the stored or returned counter is positive the returned value must increase. A refused assertion consumes its challenge once the plugin has accepted the cookie and found the challenge. The CLI link remains available for recovery.

This adds no public routes, directory steps or token-only powers. The sign-in page will need its own form proof before requesting options.
