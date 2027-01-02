import type { Secret, Storage } from "@politburo/core";

/** Directory step 10. No key or subscription is created on upgrade. */
export const PUSH_TABLES: readonly string[] = [
  `CREATE TABLE push_signing (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    public_key BLOB NOT NULL CHECK (length(public_key) = 65),
    private_key BLOB NOT NULL CHECK (length(private_key) > 0)
  ) STRICT`,
  `CREATE TABLE push_device (
    device_hash TEXT PRIMARY KEY CHECK (device_hash <> ''),
    subscription TEXT NOT NULL UNIQUE CHECK (subscription <> ''),
    subject TEXT NOT NULL REFERENCES browser_user(id) ON DELETE CASCADE,
    fingerprint TEXT NOT NULL CHECK (fingerprint <> ''),
    signing INTEGER NOT NULL DEFAULT 1 REFERENCES push_signing(singleton) ON DELETE CASCADE,
    endpoint TEXT NOT NULL UNIQUE CHECK (endpoint <> ''),
    receiver BLOB NOT NULL CHECK (length(receiver) = 65),
    auth BLOB NOT NULL CHECK (length(auth) = 16),
    label TEXT NOT NULL CHECK (label <> ''),
    registered_at INTEGER NOT NULL CHECK (registered_at >= 0)
  ) STRICT`,
  "CREATE INDEX push_by_subject ON push_device (subject, fingerprint)",
];

type SigningMaterial = Secret<{ readonly publicKey: Uint8Array; readonly privateKey: Uint8Array }>;

// The directory serializes storage transactions, including the first creation.
// Registration will supply the generator. No key crosses the object boundary.
export async function ensurePushSigning(storage: Storage, create: () => Promise<SigningMaterial>): Promise<void> {
  await storage.transaction(async (tx) => {
    if ((await tx.query("SELECT singleton FROM push_signing WHERE singleton = 1", [])).length) return;
    const pair = await create();
    await tx.exec("INSERT INTO push_signing (singleton, public_key, private_key) VALUES (1, ?, ?)", [
      pair.reveal().publicKey,
      pair.reveal().privateKey,
    ]);
  });
}
