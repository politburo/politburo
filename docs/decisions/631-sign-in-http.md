# How does a one-use link reach the browser? (#631)

An empty POST to `/sign-in/link` with an existing Owner or Person credential returns a relative path containing only the five-minute token. A GET shows a form without touching the directory, so a preview cannot consume it. Require the exact Origin and a [pre-session proof](631-pre-session.md) on Continue, then redirect with 303 to `/workspaces` without the query.

Decided by the lead and owners for #631 part 2, 31 Dec 2026.
