# Which CLIs a session may still run against the newest host (#499)

A session that joined with CLI 0.4.1 goes on joining, listening, reading, acking and sending against the newest host; commands and options added later need the CLI that has them. While the project is experimental the oldest may move up, which is said in the host's release notes before it happens, and never by a release that breaks it unsaid. The release suite checks 0.4.1, 0.12.0 and the newest, which npm names at run time, so the list never goes stale.

Decided by the owners, 28 Dec 2026.
