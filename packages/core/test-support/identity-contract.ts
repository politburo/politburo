import { describe, expect, it } from "vitest";
import { type Caller, type Identity, isPersonId } from "../src/identity/identity.ts";
import { parsePlainJsonObject } from "../src/json/plain-json.ts";

/**
 * An identity under test, set up by the host's own means. How a request
 * carries a credential is the host's business, so the set-up supplies the
 * requests: one signed in as a person, and one carrying a credential the
 * host does not accept.
 */
export type IdentityUnderTest = {
  readonly identity: Identity;
  /** A request signed in as `personId`. */
  readonly signedIn: { readonly request: () => Request; readonly personId: string };
  /** A request carrying a credential the host does not accept. */
  readonly refused: () => Request;
};

/** Tests any implementation of `Identity`. */
export function describeIdentityContract(name: string, open: () => IdentityUnderTest): void {
  describe(`${name}: identity contract`, () => {
    it("gives the person a signed-in request comes from", async () => {
      const { identity, signedIn } = open();

      const caller = await identity.identify(signedIn.request());

      expect(caller).toEqual({ kind: "person", id: signedIn.personId } satisfies Caller);
    });

    it("gives none for a request with no credential", async () => {
      const { identity } = open();

      const caller = await identity.identify(new Request("https://workspace.invalid/"));

      expect(caller).toEqual({ kind: "none" } satisfies Caller);
    });

    it("gives none for a request with a credential it does not accept", async () => {
      const { identity, refused } = open();

      const caller = await identity.identify(refused());

      expect(caller).toEqual({ kind: "none" } satisfies Caller);
    });

    it("gives the same caller when asked twice about one request, with nothing changed at the host", async () => {
      const { identity, signedIn } = open();
      const request = signedIn.request();

      const first = await identity.identify(request);
      const second = await identity.identify(request);

      expect(second).toEqual(first);
    });

    it("gives a person whose id is a person's id the core accepts", async () => {
      const { identity, signedIn } = open();

      const caller = await identity.identify(signedIn.request());

      expect(caller.kind === "person" && isPersonId(caller.id)).toBe(true);
    });

    // Exactly the documented shape, so no field can carry the credential.
    it("gives a caller that is plain JSON with no field beyond its kind and id", async () => {
      const { identity, signedIn } = open();

      const caller = await identity.identify(signedIn.request());

      expect(parsePlainJsonObject(caller)).toEqual({ ok: true, value: caller });
      expect(Object.keys(caller).sort()).toEqual(["id", "kind"]);
    });
  });
}
