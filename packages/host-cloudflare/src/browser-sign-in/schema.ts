/** Directory step 7. Better Auth 1.7.32 checks all four tables, even with password and provider sign-in closed. */
export const BROWSER_TABLES: readonly string[] = [
  `CREATE TABLE browser_user (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, emailVerified INTEGER NOT NULL,
    image TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE browser_account (
    id TEXT PRIMARY KEY, accountId TEXT NOT NULL, providerId TEXT NOT NULL,
    userId TEXT NOT NULL REFERENCES browser_user(id) ON DELETE CASCADE,
    accessToken TEXT, refreshToken TEXT, idToken TEXT, accessTokenExpiresAt TEXT,
    refreshTokenExpiresAt TEXT, scope TEXT, password TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE browser_link (
    id TEXT PRIMARY KEY, identifier TEXT NOT NULL UNIQUE, value TEXT NOT NULL, expiresAt TEXT NOT NULL,
    createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, subject TEXT NOT NULL, fingerprint TEXT NOT NULL
  ) STRICT`,
  "CREATE INDEX browser_link_subject ON browser_link (subject)",
  `CREATE TABLE browser_session (
    id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, userId TEXT NOT NULL REFERENCES browser_user(id) ON DELETE CASCADE,
    expiresAt TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, ipAddress TEXT, userAgent TEXT,
    subject TEXT NOT NULL CHECK (subject = userId), fingerprint TEXT NOT NULL
  ) STRICT`,
  "CREATE INDEX browser_session_user ON browser_session (userId)",
  `INSERT INTO browser_user (id, name, email, emailVerified, createdAt, updatedAt)
   SELECT id, id, id || '@people.invalid', 1, datetime('now'), datetime('now') FROM people WHERE removed = 0`,
];

/** Directory step 8. A signed-out authentication challenge has no subject until the credential is verified. */
export const PASSKEY_TABLES: readonly string[] = [
  `CREATE TABLE browser_passkey (
    id TEXT PRIMARY KEY, name TEXT, publicKey TEXT NOT NULL,
    userId TEXT NOT NULL REFERENCES browser_user(id) ON DELETE CASCADE,
    credentialID TEXT NOT NULL UNIQUE, counter INTEGER NOT NULL, deviceType TEXT NOT NULL,
    backedUp INTEGER NOT NULL, transports TEXT, createdAt TEXT, aaguid TEXT, fingerprint TEXT NOT NULL
  ) STRICT`,
  "CREATE INDEX browser_passkey_user ON browser_passkey (userId)",
  `CREATE TABLE browser_challenge (
    id TEXT PRIMARY KEY, identifier TEXT NOT NULL UNIQUE, value TEXT NOT NULL, expiresAt TEXT NOT NULL,
    createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, origin TEXT NOT NULL, rpId TEXT NOT NULL,
    ceremony TEXT NOT NULL, binding TEXT NOT NULL, subject TEXT, fingerprint TEXT,
    CHECK ((ceremony = 'registration' AND subject IS NOT NULL AND fingerprint IS NOT NULL)
        OR (ceremony = 'authentication' AND subject IS NULL AND fingerprint IS NULL))
  ) STRICT`,
  "CREATE INDEX browser_challenge_subject ON browser_challenge (subject)",
  "CREATE INDEX browser_challenge_expiry ON browser_challenge (expiresAt)",
];
