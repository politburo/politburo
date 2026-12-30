# What renders the web view? (#601)

[Hono renders JSX on the server](../design/web-view.md#from-request-to-page), Turbo updates the page and Stimulus adds small interactions. One plain stylesheet uses variables and Better Auth handles sign-in. This keeps ordinary links and forms working without a browser React runtime or Tailwind.

Decided by the maintainer, 30 Dec 2026.
