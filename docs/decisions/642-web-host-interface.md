# How does the host mount the web view? (#642)

Through `webApp(host)`, where a `WebHost` gives the paths of the assets the page names and the host's own answer to a path with no route, so the web package imports no platform code and a page answers an unknown path as the API does. The Worker keeps every path under `/w/` and `/d/` for the API, as before, and sends every other path to the web view.

Decided by builders-3 for [#642](https://github.com/politburo/politburo/issues/642), 31 Dec 2026.
