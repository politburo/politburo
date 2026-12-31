# Which of the web view's layer checks come with its first page? (#630)

The rules for what the first page holds: enola keeps the host out of the web package and the web package out of the core, and keeps routes and presenters out of the design system, while Biome bans type assertions and platform imports in `.tsx` and refuses raw tags outside `design-system/`, async components, `dangerouslySetInnerHTML` and Hono's ways to write markup from a string; and a test refuses a route or presenter named with another ending, which the rules would not see. The rules for operations, the inbox reader, the web domain and Stimulus wait for those layers, since a rule over nothing proves nothing. Each breach stays in `tools/check/web-layers.test.ts`, as the owners wished, so an upgrade that silently stops a rule fails the tests.

Decided by builders-3 for [#630](https://github.com/politburo/politburo/issues/630), 30 Dec 2026, on the split the owners agreed.
