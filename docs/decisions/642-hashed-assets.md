# How are the web view's assets named and kept? (#642)

Each is served at a path that names the first 16 hex digits of its content's SHA-256, such as `/assets/turbo-<hash>.js`, with `Cache-Control: public, max-age=31536000, immutable`. A request with `Authorization` gets `private, no-store` because the Worker may add headers for the owner alone. A changed asset then has a new path, so a browser may keep each for good, and the page, which is never cached, always names the current one.

Decided by builders-3 for [#642](https://github.com/politburo/politburo/issues/642), 31 Dec 2026.
