# Where are the web view's headers set? (#642)

In the web package, which sets the content security policy of [Browser boundaries](../design/web-view.md#browser-boundaries), `Cache-Control: private, no-store`, `Referrer-Policy: strict-origin`, `X-Content-Type-Options: nosniff` and `X-Frame-Options: DENY` on every answer it renders. The rules belong with the pages they protect, so another host gets them without copying them, and the host sets only an asset's own headers.

Decided by builders-3 for [#642](https://github.com/politburo/politburo/issues/642), 31 Dec 2026.
