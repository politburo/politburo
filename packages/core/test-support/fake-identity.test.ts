import { describe, expect, it } from "vitest";
import { FakeIdentity, requestWith } from "./fake-identity.ts";
import { describeIdentityContract } from "./identity-contract.ts";

const OWNER_TOKEN = "owner-token-7c1e";

describeIdentityContract("fake identity", () => {
  const identity = new FakeIdentity();
  identity.signIn(OWNER_TOKEN, "owner");
  return {
    identity,
    signedIn: { request: () => requestWith(OWNER_TOKEN), credential: OWNER_TOKEN, personId: "owner" },
    refused: () => requestWith("not-the-owner-token"),
  };
});

describe("fake identity", () => {
  it("gives none for a credential once it is signed out", async () => {
    const identity = new FakeIdentity();
    identity.signIn(OWNER_TOKEN, "owner");

    identity.signOut(OWNER_TOKEN);

    expect(await identity.identify(requestWith(OWNER_TOKEN))).toEqual({ kind: "none" });
  });

  it("tells two people apart by their credentials", async () => {
    const identity = new FakeIdentity();
    identity.signIn("tok-a", "ada");
    identity.signIn("tok-b", "bea");

    const callers = await Promise.all([
      identity.identify(requestWith("tok-a")),
      identity.identify(requestWith("tok-b")),
    ]);

    expect(callers).toEqual([
      { kind: "person", id: "ada" },
      { kind: "person", id: "bea" },
    ]);
  });

  it("reads only a bearer credential", async () => {
    const identity = new FakeIdentity();
    identity.signIn(OWNER_TOKEN, "owner");
    const basic = new Request("https://workspace.invalid/", { headers: { authorization: `Basic ${OWNER_TOKEN}` } });

    expect(await identity.identify(basic)).toEqual({ kind: "none" });
  });
});
