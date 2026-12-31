# How does CI check the web gallery in a real browser? (#643)

The required check waits for a separate [Playwright job](../../.github/workflows/check.yml) so contributors can run the rest of the checks without installing Chromium. The check package pins Playwright and the job installs its matching headless Chromium, visits the [local gallery](643-gallery.md) with and without script and keeps both themes at phone width for inspection. The journey checks the served policy and the exact hostile text because a policy can block a script while the browser still treats the message as markup.

Decided by builders-4 for [#643](https://github.com/politburo/politburo/issues/643), 31 Dec 2026.
