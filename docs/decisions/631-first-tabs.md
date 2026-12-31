# Why name each new pre-session key separately? (#631)

Two tabs can both land before either cookie arrives, so a fixed name would overwrite one key. Give each key a random identifier and reuse an existing key whenever possible. After a burst retain four keys, expiring up to eight extras per preview to bound the response headers, and let unrefreshed keys expire in five minutes.

Decided by the builders for #631 part 2, 31 Dec 2026.
