import { type Caller, Secret } from "@politburo/core";
import { describeIdentityContract } from "@politburo/core/contract/identity";
import { describe, expect, it } from "vitest";
import type { DirectoryPerson } from "../directory-object/directory-object.ts";
import { OwnerIdentity } from "../owner-identity/owner-identity.ts";
import { PersonTokenKey } from "../person-token/person-token.ts";
import { DeploymentIdentity, DirectoryUnavailable, type PeopleDirectory } from "./deployment-identity.ts";

const OWNER_TOKEN = "an-owner-token-of-thirty-six-bytes!!";
const SECRET = new Secret("a-deployment-secret-of-forty-bytes-long!");
const ALICE = "p-0b6d3c1e-7a2f-4e9b-8c5d-1f2e3a4b5c6d";
const NOBODY: Caller = { kind: "none" };
const OWNER: Caller = { kind: "person", id: "owner", standing: { startsTopology: "yes", makesWorkspaces: "yes" } };
const ALICE_CALLER: Caller = { kind: "person", id: ALICE, standing: { startsTopology: "no", makesWorkspaces: "no" } };

// A directory of the test's own, which counts what it is asked.
function directoryOf(
  people: Readonly<Record<string, DirectoryPerson>>,
): PeopleDirectory & { readonly asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    async person(id) {
      asked.push(id);
      return Object.hasOwn(people, id) ? people[id] : undefined;
    },
  };
}

// An error as the platform's stub throws it, with its marks.
function stubError(message: string, marks: { readonly retryable?: true; readonly overloaded?: true }): Error {
  return Object.assign(new Error(message), marks);
}

function failingWith(error: Error): PeopleDirectory {
  return { person: () => Promise.reject(error) };
}

const DOWN = failingWith(stubError("Durable Object reset because its code was updated.", { retryable: true }));

// No default for the secret: a default applies to an explicit `undefined` too.
function identityWith(directory: PeopleDirectory | undefined): DeploymentIdentity {
  return identityOf({ directory, deploymentSecret: SECRET });
}

function identityOf(given: {
  readonly directory: PeopleDirectory | undefined;
  readonly deploymentSecret: Secret<string> | undefined;
}): DeploymentIdentity {
  return new DeploymentIdentity({
    owner: new OwnerIdentity({ token: new Secret(OWNER_TOKEN), personId: "owner" }),
    ...given,
  });
}

function requestWith(authorization?: string): Request {
  return new Request("https://workspace.invalid/v1/send", {
    headers: authorization === undefined ? {} : { authorization },
  });
}

async function tokenOf(person: string, generation: number): Promise<string> {
  return (await (await PersonTokenKey.derive(SECRET)).sign({ person, generation })).reveal();
}

const aliceToken = await tokenOf(ALICE, 1);

describeIdentityContract("the deployment's people", () => ({
  identity: identityWith(directoryOf({ [ALICE]: { generation: 1, removed: false } })),
  signedIn: {
    request: () => requestWith(`Person ${aliceToken}`),
    personId: ALICE,
    standing: { startsTopology: "no", makesWorkspaces: "no" },
  },
  refused: () => requestWith(`Person ${aliceToken.slice(0, -1)}${aliceToken.endsWith("0") ? "1" : "0"}`),
}));

describeIdentityContract("the deployment's owner", () => ({
  identity: identityWith(directoryOf({})),
  signedIn: {
    request: () => requestWith(`Owner ${OWNER_TOKEN}`),
    personId: "owner",
    standing: { startsTopology: "yes", makesWorkspaces: "yes" },
  },
  refused: () => requestWith(`Owner ${OWNER_TOKEN.slice(0, -1)}?`),
}));

describe("the deployment's identity", () => {
  it("gives the owner, under Owner or Person, every standing, without asking the directory", async () => {
    const directory = directoryOf({});
    const identity = identityWith(directory);

    const callers = [
      await identity.identify(requestWith(`Owner ${OWNER_TOKEN}`)),
      await identity.identify(requestWith(`Person ${OWNER_TOKEN}`)),
    ];

    expect(callers).toEqual([OWNER, OWNER]);
    expect(directory.asked).toEqual([]);
  });

  it("gives a person the directory holds at the token's generation, standing neither to start a topology nor to make a workspace", async () => {
    const directory = directoryOf({ [ALICE]: { generation: 2, removed: false } });

    const caller = await identityWith(directory).identify(requestWith(`Person ${await tokenOf(ALICE, 2)}`));

    expect(caller).toEqual(ALICE_CALLER);
    expect(directory.asked).toEqual([ALICE]);
  });

  it("reads the scheme in any case, as the owner's is read", async () => {
    const identity = identityWith(directoryOf({ [ALICE]: { generation: 1, removed: false } }));

    const callers = await Promise.all(
      [`person ${aliceToken}`, `PERSON   ${aliceToken}`].map((header) => identity.identify(requestWith(header))),
    );

    expect(callers).toEqual([ALICE_CALLER, ALICE_CALLER]);
  });

  it("gives nobody for a token of an earlier generation, a later one, or a person removed", async () => {
    const identity = identityWith(
      directoryOf({ [ALICE]: { generation: 2, removed: false }, "p-gone": { generation: 1, removed: true } }),
    );

    const callers = [
      await identity.identify(requestWith(`Person ${await tokenOf(ALICE, 1)}`)),
      await identity.identify(requestWith(`Person ${await tokenOf(ALICE, 3)}`)),
      await identity.identify(requestWith(`Person ${await tokenOf("p-gone", 1)}`)),
    ];

    expect(callers).toEqual([NOBODY, NOBODY, NOBODY]);
  });

  it("gives nobody for a person the directory never held", async () => {
    const directory = directoryOf({});

    expect(await identityWith(directory).identify(requestWith(`Person ${aliceToken}`))).toEqual(NOBODY);
    expect(directory.asked).toEqual([ALICE]);
  });

  it("asks the directory nothing for a token nobody signed, a session's token, or no credential", async () => {
    const directory = directoryOf({ [ALICE]: { generation: 1, removed: false } });
    const identity = identityWith(directory);

    const callers = [
      await identity.identify(requestWith(`Person ${aliceToken.slice(0, -1)}${aliceToken.endsWith("0") ? "1" : "0"}`)),
      await identity.identify(requestWith(`Person ${OWNER_TOKEN}x`)),
      await identity.identify(requestWith(`Bearer ${aliceToken}`)),
      await identity.identify(requestWith(`Owner ${aliceToken}`)),
      await identity.identify(requestWith()),
    ];

    expect(callers).toEqual([NOBODY, NOBODY, NOBODY, NOBODY, NOBODY]);
    expect(directory.asked).toEqual([]);
  });

  it("gives nobody for every person token where the deployment has no directory, as before there was one", async () => {
    expect(await identityWith(undefined).identify(requestWith(`Person ${aliceToken}`))).toEqual(NOBODY);
    expect(await identityWith(undefined).identify(requestWith(`Owner ${OWNER_TOKEN}`))).toEqual(OWNER);
  });

  it("throws DirectoryUnavailable, carrying the cause, when the directory cannot answer a person token", async () => {
    const met = await identityWith(DOWN)
      .identify(requestWith(`Person ${aliceToken}`))
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(met).toBeInstanceOf(DirectoryUnavailable);
    expect(met instanceof DirectoryUnavailable && String(met.cause)).toContain("reset");
  });

  it("throws DirectoryUnavailable for an error the platform marks overloaded", async () => {
    const met = await identityWith(failingWith(stubError("Durable Object is overloaded.", { overloaded: true })))
      .identify(requestWith(`Person ${aliceToken}`))
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(met).toBeInstanceOf(DirectoryUnavailable);
  });

  it("throws the directory's own error, a fault, for one the platform marks neither retryable nor overloaded", async () => {
    const fault = stubError("The directory's schema step 1 differs from the step recorded", {});
    const met = await identityWith(failingWith(fault))
      .identify(requestWith(`Person ${aliceToken}`))
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(met).toBe(fault);
  });

  it("checks a person token when the owner set-up cannot be used, and keeps the owner's fault for Owner", async () => {
    const identity = new DeploymentIdentity({
      owner: new OwnerIdentity({ token: new Secret("too-short"), personId: "owner" }),
      deploymentSecret: SECRET,
      directory: directoryOf({ [ALICE]: { generation: 1, removed: false } }),
    });

    expect(await identity.identify(requestWith(`Person ${aliceToken}`))).toEqual(ALICE_CALLER);
    await expect(identity.identify(requestWith("Owner too-short"))).rejects.toThrow("OWNER_TOKEN is shorter");
  });

  it("does not wait on a directory that is down for the owner or for anyone it gives nobody without asking", async () => {
    const identity = identityWith(DOWN);

    expect(await identity.identify(requestWith(`Owner ${OWNER_TOKEN}`))).toEqual(OWNER);
    expect(await identity.identify(requestWith(`Bearer ${aliceToken}`))).toEqual(NOBODY);
  });

  it("is a fault when a person token comes to a deployment with a directory and no DEPLOYMENT_SECRET", async () => {
    await expect(
      identityOf({ directory: directoryOf({}), deploymentSecret: undefined }).identify(
        requestWith(`Person ${aliceToken}`),
      ),
    ).rejects.toThrow("DEPLOYMENT_SECRET");
  });
});
