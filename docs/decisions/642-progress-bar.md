# How does Turbo show progress under the page policy? (#642)

Turbo tries to install an inline stylesheet on startup, which `style-src 'self'` refuses. The bundled stylesheet supplies the progress bar rule using `--accent`, keeping Turbo's source and the policy unchanged.

Decided by the lead for [#642](https://github.com/politburo/politburo/issues/642), 31 Dec 2026.
