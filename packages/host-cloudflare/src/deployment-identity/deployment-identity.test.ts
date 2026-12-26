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

// Stubs made in turn, one for each try, the last made again once they run out.
function stubsInTurn(stubs: readonly PeopleDirectory[]): { readonly make: () => PeopleDirectory; made: number } {
  const counted = {
    made: 0,
    make: (): PeopleDirectory => {
      const stub = stubs[Math.min(counted.made, stubs.length - 1)];
      counted.made += 1;
      if (stub === undefined) throw new Error("The test gives a stub");
      return stub;
    },
  };
  return counted;
}

// Records each first error identity tells before it asks the directory once more.
function identityMaking(make: () => PeopleDirectory, told: unknown[]): DeploymentIdentity {
  return new DeploymentIdentity({
    owner: new OwnerIdentity({ token: new Secret(OWNER_TOKEN), personId: "owner" }),
    ownerPersonId: "owner",
    deploymentSecret: SECRET,
    directory: make,
    askingAgain: (first) => told.push(first),
  });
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
  const { directory, deploymentSecret } = given;
  return new DeploymentIdentity({
    owner: new OwnerIdentity({ token: new Secret(OWNER_TOKEN), personId: "owner" }),
    ownerPersonId: "owner",
    deploymentSecret,
    directory: directory === undefined ? undefined : () => directory,
    askingAgain: () => undefined,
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

  it("asks a new stub once more after a reset, telling the reset first, and gives the person it answers", async () => {
    const reset = stubError("Durable Object reset because its code was updated.", { retryable: true });
    const stubs = stubsInTurn([failingWith(reset), directoryOf({ [ALICE]: { generation: 1, removed: false } })]);
    const told: unknown[] = [];

    expect(await identityMaking(stubs.make, told).identify(requestWith(`Person ${aliceToken}`))).toEqual(ALICE_CALLER);
    expect(stubs.made).toBe(2);
    expect(told).toEqual([reset]);
    expect(told[0]).toBe(reset);
  });

  it("throws DirectoryUnavailable, carrying the cause, when a second stub cannot answer either", async () => {
    const stubs = stubsInTurn([DOWN]);
    const told: unknown[] = [];
    const met = await identityMaking(stubs.make, told)
      .identify(requestWith(`Person ${aliceToken}`))
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(met).toBeInstanceOf(DirectoryUnavailable);
    expect(met instanceof DirectoryUnavailable && String(met.cause)).toContain("reset");
    expect(stubs.made).toBe(2);
    expect(told).toHaveLength(1);
  });

  it("throws the second try's own error, a fault, when that one is marked neither way", async () => {
    const fault = stubError("The directory's schema step 1 differs from the step recorded", {});
    const told: unknown[] = [];
    const met = await identityMaking(stubsInTurn([DOWN, failingWith(fault)]).make, told)
      .identify(requestWith(`Person ${aliceToken}`))
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(met).toBe(fault);
    // The first try's reset is told, though the fault line shows only the second's error.
    expect(told).toHaveLength(1);
  });

  it("throws DirectoryUnavailable for an error the platform marks overloaded, asking no second stub", async () => {
    const stubs = stubsInTurn([
      failingWith(stubError("Durable Object is overloaded.", { retryable: true, overloaded: true })),
      directoryOf({ [ALICE]: { generation: 1, removed: false } }),
    ]);
    const told: unknown[] = [];
    const met = await identityMaking(stubs.make, told)
      .identify(requestWith(`Person ${aliceToken}`))
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(met).toBeInstanceOf(DirectoryUnavailable);
    expect(stubs.made).toBe(1);
    expect(told).toEqual([]);
  });

  it("throws the directory's own error, a fault, for one the platform marks neither retryable nor overloaded", async () => {
    const fault = stubError("The directory's schema step 1 differs from the step recorded", {});
    const stubs = stubsInTurn([failingWith(fault)]);
    const told: unknown[] = [];
    const met = await identityMaking(stubs.make, told)
      .identify(requestWith(`Person ${aliceToken}`))
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(met).toBe(fault);
    expect(stubs.made).toBe(1);
    expect(told).toEqual([]);
  });

  it("checks a person token when the owner set-up cannot be used, and keeps the owner's fault for Owner", async () => {
    const identity = new DeploymentIdentity({
      owner: new OwnerIdentity({ token: new Secret("too-short"), personId: "owner" }),
      ownerPersonId: "owner",
      deploymentSecret: SECRET,
      directory: () => directoryOf({ [ALICE]: { generation: 1, removed: false } }),
      askingAgain: () => undefined,
    });

    expect(await identity.identify(requestWith(`Person ${aliceToken}`))).toEqual(ALICE_CALLER);
    await expect(identity.identify(requestWith("Owner too-short"))).rejects.toThrow("OWNER_TOKEN is shorter");
  });

  it("gives nobody for a person token whose person is the owner's id, though the directory holds that id", async () => {
    const directory = directoryOf({
      owner: { generation: 1, removed: false },
      [ALICE]: { generation: 1, removed: false },
    });
    const identity = identityWith(directory);

    expect(await identity.identify(requestWith(`Person ${await tokenOf("owner", 1)}`))).toEqual(NOBODY);
    expect(directory.asked).toEqual([]);
    expect(await identity.identify(requestWith(`Person ${aliceToken}`))).toEqual(ALICE_CALLER);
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
