import { CREDENTIAL_KEY_NAME, type Result, Secret } from "@politburo/core";
import { describeSecretsContract } from "@politburo/core/contract/secrets";
import { describe, expect, it } from "vitest";
import { type WorkspaceId, workspaceId } from "../workspace-id/workspace-id.ts";
import { DEPLOYMENT_SECRET_MIN_BYTES, WorkspaceSecrets } from "./workspace-secrets.ts";

// Throwing here is a test's shortcut to a valid value; domain code checks `ok`.
function made<T>(result: Result<T, { readonly code: string }>): T {
  if (!result.ok) throw new Error(`Expected a value, got ${result.error.code}`);
  return result.value;
}

const DEPLOYMENT_SECRET = "a-deployment-secret-of-36-bytes-ok!!";
const ALPHA = made(workspaceId("alpha"));
const BETA = made(workspaceId("beta"));

// With no second argument, the test's deployment secret; a set-up names `undefined` itself.
function secretsOf(workspace: WorkspaceId, ...set: [deploymentSecret?: string | undefined]): WorkspaceSecrets {
  const deploymentSecret = set.length === 0 ? DEPLOYMENT_SECRET : set[0];
  return new WorkspaceSecrets({
    workspace,
    deploymentSecret: deploymentSecret === undefined ? undefined : new Secret(deploymentSecret),
  });
}

// Computed here on its own, from the decision's words: HMAC-SHA-256 of the
// workspace id under the deployment secret, in lowercase hex.
async function expectedKey(workspace: string, deploymentSecret: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(deploymentSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const code = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(workspace)));
  return [...code].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function keyOf(secrets: WorkspaceSecrets): Promise<string> {
  const result = await secrets.get(CREDENTIAL_KEY_NAME);
  if (!result.ok) throw new Error(`Expected the key, got ${result.error.code}`);
  return result.value.reveal();
}

const ALPHA_KEY = await expectedKey("alpha", DEPLOYMENT_SECRET);

describeSecretsContract("a workspace's derived secrets", () => ({
  secrets: secretsOf(ALPHA),
  held: { name: CREDENTIAL_KEY_NAME, value: ALPHA_KEY },
  absent: "encryption_key",
}));

describe("a workspace's credential key", () => {
  it("is HMAC-SHA-256 of the workspace id under the deployment secret, as 64 lowercase hex digits", async () => {
    const key = await keyOf(secretsOf(ALPHA));

    expect(key).toBe(ALPHA_KEY);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
  });

  it("differs between two workspaces of one deployment", async () => {
    const keys = await Promise.all([keyOf(secretsOf(ALPHA)), keyOf(secretsOf(BETA))]);

    expect(keys).toEqual([ALPHA_KEY, await expectedKey("beta", DEPLOYMENT_SECRET)]);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("differs between two deployments for one workspace", async () => {
    const other = "another-deployment-secret-36-bytes!!";

    expect(await keyOf(secretsOf(ALPHA, other))).toBe(await expectedKey("alpha", other));
    expect(await keyOf(secretsOf(ALPHA, other))).not.toBe(ALPHA_KEY);
  });

  it(`is derived from a deployment secret of exactly ${DEPLOYMENT_SECRET_MIN_BYTES} bytes`, async () => {
    const secret = "a".repeat(DEPLOYMENT_SECRET_MIN_BYTES);

    expect(await keyOf(secretsOf(ALPHA, secret))).toBe(await expectedKey("alpha", secret));
  });

  it(`is a fault from a deployment secret of ${DEPLOYMENT_SECRET_MIN_BYTES - 1} bytes`, async () => {
    const asked = secretsOf(ALPHA, "a".repeat(DEPLOYMENT_SECRET_MIN_BYTES - 1)).get(CREDENTIAL_KEY_NAME);

    await expect(asked).rejects.toThrow(`DEPLOYMENT_SECRET is ${DEPLOYMENT_SECRET_MIN_BYTES - 1} bytes`);
  });

  it("counts the deployment secret's bytes as UTF-8, not its characters", async () => {
    // 16 characters, 31 bytes; and 16 characters, 32 bytes.
    const short = `${"é".repeat(15)}a`;
    const enough = "é".repeat(16);

    await expect(secretsOf(ALPHA, short).get(CREDENTIAL_KEY_NAME)).rejects.toThrow("is 31 bytes");
    expect(await keyOf(secretsOf(ALPHA, enough))).toBe(await expectedKey("alpha", enough));
  });

  it("is a fault when the deployment has no deployment secret", async () => {
    await expect(secretsOf(ALPHA, undefined).get(CREDENTIAL_KEY_NAME)).rejects.toThrow("no DEPLOYMENT_SECRET");
  });

  it("names no other secret, whether or not the deployment secret is set", async () => {
    const answers = await Promise.all([
      secretsOf(ALPHA).get("deployment_secret"),
      secretsOf(ALPHA, undefined).get("x"),
    ]);

    expect(answers).toEqual([
      { ok: false, error: { code: "secret_absent", name: "deployment_secret" } },
      { ok: false, error: { code: "secret_absent", name: "x" } },
    ]);
  });
});
