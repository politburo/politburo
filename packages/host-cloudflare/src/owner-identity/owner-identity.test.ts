import { type Caller, PERSON_ID_MAX_LENGTH, Secret } from "@politburo/core";
import { describeIdentityContract } from "@politburo/core/contract/identity";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OWNER_TOKEN_MIN_BYTES, OwnerIdentity } from "./owner-identity.ts";

const TOKEN = "an-owner-token-of-thirty-six-bytes!!";
const NOBODY: Caller = { kind: "none" };
const OWNER: Caller = { kind: "person", verifiedWith: "token", id: "owner" };

// Absent arguments are the test's owner; a set-up names `undefined` itself.
function ownerIdentity(...set: [token?: string | undefined, personId?: string | undefined]): OwnerIdentity {
  const [token, personId] = set.length === 0 ? [TOKEN, "owner"] : set.length === 1 ? [set[0], "owner"] : set;
  return new OwnerIdentity({ token: token === undefined ? undefined : new Secret(token), personId });
}

function requestWith(authorization?: string): Request {
  return new Request("https://workspace.invalid/v1/apply_topology", {
    headers: authorization === undefined ? {} : { authorization },
  });
}

afterEach(() => vi.restoreAllMocks());

describeIdentityContract("the owner token", () => ({
  identity: ownerIdentity(),
  signedIn: { verifiedWith: "token", request: () => requestWith(`Owner ${TOKEN}`), personId: "owner" },
  refused: () => requestWith(`Owner ${TOKEN.slice(0, -1)}?`),
}));

describe("the owner token", () => {
  it("identifies the owner whatever the case of the scheme, and with more than one space after it", async () => {
    const identity = ownerIdentity();

    const callers = await Promise.all(
      [`Owner ${TOKEN}`, `owner ${TOKEN}`, `OWNER ${TOKEN}`, `Owner   ${TOKEN}`].map((header) =>
        identity.identify(requestWith(header)),
      ),
    );

    expect(callers).toEqual([OWNER, OWNER, OWNER, OWNER]);
  });

  it("gives nobody for a token that is not the owner's: a prefix, one longer, another case, or empty", async () => {
    const identity = ownerIdentity();

    const callers = await Promise.all(
      [TOKEN.slice(0, -1), `${TOKEN}x`, TOKEN.toUpperCase(), `${TOKEN} extra`].map((token) =>
        identity.identify(requestWith(`Owner ${token}`)),
      ),
    );
    const empty = await identity.identify(requestWith("Owner "));

    expect([...callers, empty]).toEqual([NOBODY, NOBODY, NOBODY, NOBODY, NOBODY]);
  });

  it("identifies the owner by the owner token under the Person scheme, in any case, since a person token's scheme is what the CLI sends for a token that begins as one does", async () => {
    const identity = ownerIdentity();

    const callers = await Promise.all(
      [`Person ${TOKEN}`, `person ${TOKEN}`, `PERSON   ${TOKEN}`].map((header) =>
        identity.identify(requestWith(header)),
      ),
    );
    const another = await identity.identify(requestWith(`Person ${TOKEN.slice(0, -1)}?`));

    expect([...callers, another]).toEqual([OWNER, OWNER, OWNER, NOBODY]);
  });

  it("says every id signs in, since it holds no people beyond the owner", async () => {
    const identity = new OwnerIdentity({ token: undefined, personId: undefined });

    expect([await identity.canSignIn("owner"), await identity.canSignIn("p-never")]).toEqual(["signs_in", "signs_in"]);
  });

  it("gives nobody for the owner token under another scheme", async () => {
    const identity = ownerIdentity();

    const callers = await Promise.all(
      [`Bearer ${TOKEN}`, `Persons ${TOKEN}`, TOKEN, `Owner${TOKEN}`, `Person${TOKEN}`].map((header) =>
        identity.identify(requestWith(header)),
      ),
    );

    expect(callers).toEqual([NOBODY, NOBODY, NOBODY, NOBODY, NOBODY]);
  });

  it("gives nobody when the deployment has no owner token, whatever the request carries", async () => {
    const identity = ownerIdentity(undefined, undefined);

    const callers = await Promise.all([
      identity.identify(requestWith(`Owner ${TOKEN}`)),
      identity.identify(requestWith()),
    ]);

    expect(callers).toEqual([NOBODY, NOBODY]);
  });

  it("compares by SHA-256 digests in constant time, through the platform's timingSafeEqual", async () => {
    const compared = vi.spyOn(crypto.subtle, "timingSafeEqual");

    await ownerIdentity().identify(requestWith(`Owner ${TOKEN}`));
    await ownerIdentity().identify(requestWith("Owner short"));

    expect(compared).toHaveBeenCalledTimes(2);
    expect(compared.mock.calls.map(([left, right]) => [byteLength(left), byteLength(right)])).toEqual([
      [32, 32],
      [32, 32],
    ]);
  });
});

describe("an owner token the deployment cannot use", () => {
  it(`identifies the owner with a token of exactly ${OWNER_TOKEN_MIN_BYTES} bytes`, async () => {
    const token = "t".repeat(OWNER_TOKEN_MIN_BYTES);

    expect(await ownerIdentity(token).identify(requestWith(`Owner ${token}`))).toEqual(OWNER);
  });

  it(`is a fault at ${OWNER_TOKEN_MIN_BYTES - 1} bytes, for any request presenting an owner credential`, async () => {
    const token = "t".repeat(OWNER_TOKEN_MIN_BYTES - 1);
    const identity = ownerIdentity(token);

    await expect(identity.identify(requestWith(`Owner ${token}`))).rejects.toThrow("OWNER_TOKEN is shorter");
    await expect(identity.identify(requestWith("Owner a-wrong-token"))).rejects.toThrow("OWNER_TOKEN is shorter");
    expect(await identity.identify(requestWith())).toEqual(NOBODY);
    // Under `Person` it is nobody, so a person's token goes on to be checked as one.
    expect(await identity.identify(requestWith(`Person ${token}`))).toEqual(NOBODY);
    expect(await identity.identify(requestWith(`person ${token}`))).toEqual(NOBODY);
  });

  it("is a fault when it holds whitespace, such as a newline left by pasting it, which no presented token can", async () => {
    const asked = [`${TOKEN}\n`, `${TOKEN.slice(0, 10)} ${TOKEN.slice(10)}`].map((token) =>
      ownerIdentity(token).identify(requestWith(`Owner ${TOKEN}`)),
    );

    for (const identified of asked) await expect(identified).rejects.toThrow("OWNER_TOKEN holds whitespace");
  });

  it("is a fault when the owner's person id is absent or not one the core accepts", async () => {
    const asked = [undefined, "", "a".repeat(PERSON_ID_MAX_LENGTH + 1)].map((personId) =>
      ownerIdentity(TOKEN, personId).identify(requestWith(`Owner ${TOKEN}`)),
    );

    for (const identified of asked) await expect(identified).rejects.toThrow("OWNER_PERSON_ID");
  });
});

function byteLength(value: unknown): number | undefined {
  return value instanceof ArrayBuffer || ArrayBuffer.isView(value) ? value.byteLength : undefined;
}
