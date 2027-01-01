# How does a registration stay with the session that requested it? (#632)

Use Better Auth’s signed challenge cookie and put a digest of the session ID, subject, token fingerprint and web origin in the stored challenge context. After verification the plugin returns that context to the host, which checks it and the subject before the insert, so another session of the same person cannot complete registration. The directory supplies the fingerprint from the verified session and scopes listing and removal to the same subject and fingerprint.

The [startup ruling](https://github.com/politburo/politburo/issues/632#issuecomment-8270202718) replaces the compressed-size threshold. Load the plugin on the first private passkey operation, as the directory already does for browser sign-in, to keep library initialisation off other calls.

### Startup and bundle

Wrangler 4.173.1 ran `check startup` on prebuilt default Workers, alternating base 6e7d1ba and the private operations five times on this machine. The window spans the whole local profile. Active time includes sampled work and garbage collection, excluding idle samples. These measurements cover startup, not the first registration or a deployed Worker.

| Local time in ms | Runs | Median | Change |
|---|---|---:|---:|
| Base window | 251.8, 629.7, 157.6, 159.9, 161.9 | 161.9 | |
| With registration | 200.9, 539.2, 186.7, 191.5, 192.4 | 192.4 | +30.5 |
| Base active | 232.9, 600.3, 146.6, 150.3, 147.5 | 150.3 | |
| With registration | 189.9, 490.3, 171.9, 180.2, 173.1 | 180.2 | +29.9 |

| Dry run in KiB | Base raw | Base gzip | Change raw | Change gzip |
|---|---:|---:|---:|---:|
| Default | 3860.21 | 696.47 | 4740.61 | 843.79 |
| Minified | 1934.47 | 488.97 | 2305.45 | 594.67 |

The three largest increases by default Wrangler metafile bytes in output were `asn1js` (136,900), `@simplewebauthn/server` (134,729) and `@peculiar/x509` (121,737). The pinned plugin brings `@simplewebauthn/browser` 13.3.0, unused by these operations and absent from the Worker. The plugin also supplies authentication endpoints that these calls never expose. No library was patched.

Decided by the lead with the owners’ approval, 1 Jan 2027 UTC.
