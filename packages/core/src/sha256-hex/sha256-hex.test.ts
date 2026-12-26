import { describe, expect, it } from "vitest";
import { sha256Hex } from "./sha256-hex.ts";

describe("sha256Hex", () => {
  // Values from FIPS 180-2's examples and the empty text's well-known digest, written out by hand.
  it.each([
    ["", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
    ["abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
    [
      "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    ],
  ])("gives the SHA-256 of %j in lowercase hex", async (text, hex) => {
    expect(await sha256Hex(text)).toBe(hex);
  });

  it("hashes a text's UTF-8, so a character beyond ASCII is its bytes", async () => {
    // "é" is C3 A9 in UTF-8.
    expect(await sha256Hex("é")).toBe(await sha256HexOfBytes(new Uint8Array([0xc3, 0xa9])));
  });

  it("keeps a byte's leading zero, so every digest is 64 digits", async () => {
    // The SHA-256 of "abc" ends ...20015ad: its byte 0x01 would be "1" without the padding.
    const hex = await sha256Hex("abc");
    expect(hex).toMatch(/^[0-9a-f]{64}$/u);
    expect(hex).toContain("20015ad");
  });
});

async function sha256HexOfBytes(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
