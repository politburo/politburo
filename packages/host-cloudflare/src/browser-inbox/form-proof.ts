import { Secret } from "@politburo/core";
import type { Session } from "./browser-inbox.ts";

const encoder = new TextEncoder();
// A fresh id for every displayed choice. Bind the exact form and both topologies
// to the sign-in. No authority or person id comes from the form.
export async function proof(session: Session, fields: readonly string[]): Promise<Secret<string>> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(session.id),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const bytes = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(JSON.stringify(["choose", session.person, ...fields])),
  );
  return new Secret(Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join(""));
}
