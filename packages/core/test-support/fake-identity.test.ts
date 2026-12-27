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

// The same contract for a person the host gives a standing, as a host that
// holds the deployment's people does.
describeIdentityContract("fake identity with a standing", () => {
  const identity = new FakeIdentity();
  const standing = { startsTopology: "unknown", makesWorkspaces: "yes", raisesLimits: "yes" } as const;
  identity.signIn(OWNER_TOKEN, "owner");
  identity.standing(OWNER_TOKEN, standing);
  return {
    identity,
    signedIn: { request: () => requestWith(OWNER_TOKEN), personId: "owner", standing },
    refused: () => requestWith("not-the-owner-token"),
  };
});

describe("fake identity", () => {
  it("gives a person no standing until a test gives one, and the one given once it does", async () => {
    const identity = new FakeIdentity();
    identity.signIn(OWNER_TOKEN, "owner");
    const before = await identity.identify(requestWith(OWNER_TOKEN));

    identity.standing(OWNER_TOKEN, { startsTopology: "no", makesWorkspaces: "no", raisesLimits: "yes" });

    expect([before, await identity.identify(requestWith(OWNER_TOKEN))]).toEqual([
      { kind: "person", id: "owner" },
      { kind: "person", id: "owner", standing: { startsTopology: "no", makesWorkspaces: "no", raisesLimits: "yes" } },
    ]);
    expect(Object.hasOwn(before, "standing")).toBe(false);
  });

  it("gives no standing to a credential not signed in", () => {
    const identity = new FakeIdentity();

    expect(() =>
      identity.standing(OWNER_TOKEN, { startsTopology: "yes", makesWorkspaces: "no", raisesLimits: "yes" }),
    ).toThrow("A standing is given to a credential signed in");
  });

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
