# Which server does web open? (#631)

A person signs in before discovering their workspaces, so use the configured server origin and an existing owner or person token without requiring a workspace. Send one empty POST, refuse redirects and accept only the expected one-use path on that origin. Keep the link and server errors out of terminal output.

Decided by the builders for #631 part 3, 31 Dec 2026.
