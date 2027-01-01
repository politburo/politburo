# How does a signed-in person manage passkeys? (#632)

Put the passkey list and removal confirmations on a separate page linked from Help so reading mail never starts a device prompt. Check the web origin and a proof tied to the current session before each change, then let the directory check who owns the passkey and whether the token is still current. Only adding a passkey needs JavaScript, so people can still see and remove their keys without it.

Decided by the lead with the owners’ approval, 1 Jan 2027 UTC.
