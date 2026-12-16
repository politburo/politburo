import { describe, expect, it } from "vitest";
import { FakeIdentity, requestWith } from "./fake-identity.ts";
import { describeIdentityContract } from "./identity-contract.ts";

const OWNER_TOKEN = "owner-token-7c1e";

describeIdentityContract("fake identity", () => {
  const identity = new FakeIdentity();
  identity.signIn(OWNER_TOKEN, "owner");
  return {
    identity,
    signedIn: { request: () => requestWith(OWNER_TOKEN), personId: "owner" },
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

  it("gives the new person for one request once its credential is signed in as someone else", async () => {
    const identity = new FakeIdentity();
    identity.signIn(OWNER_TOKEN, "owner");
    const request = requestWith(OWNER_TOKEN);
    const before = await identity.identify(request);

    identity.signIn(OWNER_TOKEN, "successor");

    expect([before, await identity.identify(request)]).toEqual([
      { kind: "person", id: "owner" },
      { kind: "person", id: "successor" },
    ]);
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

  it("reads only a credential under the Person scheme", async () => {
    const identity = new FakeIdentity();
    identity.signIn(OWNER_TOKEN, "owner");
    for (const scheme of ["Basic", "Bearer"]) {
      const other = new Request("https://workspace.invalid/", {
        headers: { authorization: `${scheme} ${OWNER_TOKEN}` },
      });

      expect(await identity.identify(other)).toEqual({ kind: "none" });
    }
  });
});
