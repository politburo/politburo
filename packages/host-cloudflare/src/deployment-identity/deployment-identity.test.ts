import { type Caller, type OperationName, Secret } from "@politburo/core";
import { describeIdentityContract } from "@politburo/core/contract/identity";
import { describe, expect, it } from "vitest";
import type { DirectoryPerson, DirectoryWorkspace, NotedTopology } from "../directory-object/directory-object.ts";
import { OwnerIdentity } from "../owner-identity/owner-identity.ts";
import { PersonTokenKey } from "../person-token/person-token.ts";
import { DeploymentIdentity, DirectoryUnavailable, type PeopleDirectory } from "./deployment-identity.ts";

const OWNER_TOKEN = "an-owner-token-of-thirty-six-bytes!!";
const SECRET = new Secret("a-deployment-secret-of-forty-bytes-long!");
const ALICE = "p-0b6d3c1e-7a2f-4e9b-8c5d-1f2e3a4b5c6d";
const NOBODY: Caller = { kind: "none" };
const OWNER: Caller = {
  kind: "person",
  verifiedWith: "token",
  id: "owner",
  standing: { startsTopology: "yes", makesWorkspaces: "yes", raisesLimits: "yes" },
};
const ALICE_CALLER: Caller = {
  kind: "person",
  verifiedWith: "token",
  id: ALICE,
  standing: { startsTopology: "no", makesWorkspaces: "no", raisesLimits: "no" },
};

const WORKSPACE = "build-ws";

// What a person the owner added and allowed nothing holds: no workspaces to make, and no yes to raising the limits.
const NO_ALLOWANCE = { workspaces: 0, raisesLimits: "no" } as const;

// A directory of the test's own, which counts what it is asked and told: the
// people in `asked`, the workspaces in `askedWorkspaces`, and the workspaces
// noted in `noted`, and the claims asked in `claims`, each answered `claimed`.
function directoryOf(
  people: Readonly<Record<string, DirectoryPerson>>,
  workspaces: Readonly<Record<string, DirectoryWorkspace>> = {},
): PeopleDirectory & {
  readonly asked: string[];
  readonly askedWorkspaces: string[];
  readonly noted: string[];
  readonly claims: { readonly name: string; readonly person: string; readonly claimId: string; readonly now: number }[];
} {
  const asked: string[] = [];
  const askedWorkspaces: string[] = [];
  const noted: string[] = [];
  const claims: { readonly name: string; readonly person: string; readonly claimId: string; readonly now: number }[] =
    [];
  return {
    asked,
    askedWorkspaces,
    noted,
    claims,
    async noteWorkspace(name) {
      noted.push(name);
    },
    async claimWorkspace({ name, person, claimId, now }) {
      claims.push({ name, person, claimId, now });
      return { kind: "claimed" };
    },
    async person(id) {
      asked.push(id);
      return Object.hasOwn(people, id) ? people[id] : undefined;
    },
    async workspace(name) {
      askedWorkspaces.push(name);
      return Object.hasOwn(workspaces, name) ? workspaces[name] : undefined;
    },
  };
}

// An error as the platform's stub throws it, with its marks.
function stubError(message: string, marks: { readonly retryable?: true; readonly overloaded?: true }): Error {
  return Object.assign(new Error(message), marks);
}

function failingWith(error: Error): PeopleDirectory {
  return {
    person: () => Promise.reject(error),
    workspace: () => Promise.reject(error),
    noteWorkspace: () => Promise.reject(error),
    claimWorkspace: () => Promise.reject(error),
  };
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
    noteMissed: () => undefined,
    standingUnknown: () => undefined,
    workspace: WORKSPACE,
    topology: "none",
  });
}

const DOWN = failingWith(stubError("Durable Object reset because its code was updated.", { retryable: true }));

// No default for the secret: a default applies to an explicit `undefined` too.
function identityWith(directory: PeopleDirectory | undefined, topology: NotedTopology = "none"): DeploymentIdentity {
  return identityOf({ directory, deploymentSecret: SECRET, topology });
}

function identityOf(given: {
  readonly directory: PeopleDirectory | undefined;
  readonly deploymentSecret: Secret<string> | undefined;
  readonly topology?: NotedTopology;
}): DeploymentIdentity {
  const { directory, deploymentSecret, topology = "none" } = given;
  return new DeploymentIdentity({
    owner: new OwnerIdentity({ token: new Secret(OWNER_TOKEN), personId: "owner" }),
    ownerPersonId: "owner",
    deploymentSecret,
    directory: directory === undefined ? undefined : () => directory,
    askingAgain: () => undefined,
    noteMissed: () => undefined,
    standingUnknown: () => undefined,
    workspace: WORKSPACE,
    topology,
  });
}

function requestWith(authorization?: string, route = "send"): Request {
  return new Request(`https://workspace.invalid/v1/${route}`, {
    headers: authorization === undefined ? {} : { authorization },
  });
}

async function tokenOf(person: string, generation: number): Promise<string> {
  return (await (await PersonTokenKey.derive(SECRET)).sign({ person, generation })).reveal();
}

const aliceToken = await tokenOf(ALICE, 1);

describeIdentityContract("the deployment's people", () => ({
  identity: identityWith(directoryOf({ [ALICE]: { generation: 1, removed: false, ...NO_ALLOWANCE } })),
  signedIn: {
    verifiedWith: "token",
    request: () => requestWith(`Person ${aliceToken}`),
    personId: ALICE,
    standing: { startsTopology: "no", makesWorkspaces: "no", raisesLimits: "no" },
  },
  refused: () => requestWith(`Person ${aliceToken.slice(0, -1)}${aliceToken.endsWith("0") ? "1" : "0"}`),
}));

describeIdentityContract("the deployment's owner", () => ({
  identity: identityWith(directoryOf({})),
  signedIn: {
    verifiedWith: "token",
    request: () => requestWith(`Owner ${OWNER_TOKEN}`),
    personId: "owner",
    standing: { startsTopology: "yes", makesWorkspaces: "yes", raisesLimits: "yes" },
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
    const directory = directoryOf({ [ALICE]: { generation: 2, removed: false, ...NO_ALLOWANCE } });

    const caller = await identityWith(directory).identify(requestWith(`Person ${await tokenOf(ALICE, 2)}`));

    expect(caller).toEqual(ALICE_CALLER);
    expect(directory.asked).toEqual([ALICE]);
  });

  it("reads the scheme in any case, as the owner's is read", async () => {
    const identity = identityWith(directoryOf({ [ALICE]: { generation: 1, removed: false, ...NO_ALLOWANCE } }));

    const callers = await Promise.all(
      [`person ${aliceToken}`, `PERSON   ${aliceToken}`].map((header) => identity.identify(requestWith(header))),
    );

    expect(callers).toEqual([ALICE_CALLER, ALICE_CALLER]);
  });

  it("gives nobody for a token of an earlier generation, a later one, or a person removed", async () => {
    const identity = identityWith(
      directoryOf({
        [ALICE]: { generation: 2, removed: false, ...NO_ALLOWANCE },
        "p-gone": { generation: 1, removed: true, ...NO_ALLOWANCE },
      }),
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
    const directory = directoryOf({ [ALICE]: { generation: 1, removed: false, ...NO_ALLOWANCE } });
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
    const stubs = stubsInTurn([
      failingWith(reset),
      directoryOf({ [ALICE]: { generation: 1, removed: false, ...NO_ALLOWANCE } }),
    ]);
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
      directoryOf({ [ALICE]: { generation: 1, removed: false, ...NO_ALLOWANCE } }),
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
      directory: () => directoryOf({ [ALICE]: { generation: 1, removed: false, ...NO_ALLOWANCE } }),
      askingAgain: () => undefined,
      noteMissed: () => undefined,
      standingUnknown: () => undefined,
      workspace: WORKSPACE,
      topology: "none",
    });

    expect(await identity.identify(requestWith(`Person ${aliceToken}`))).toEqual(ALICE_CALLER);
    await expect(identity.identify(requestWith("Owner too-short"))).rejects.toThrow("OWNER_TOKEN is shorter");
  });

  it("gives nobody for a person token whose person is the owner's id, though the directory holds that id", async () => {
    const directory = directoryOf({
      owner: { generation: 1, removed: false, ...NO_ALLOWANCE },
      [ALICE]: { generation: 1, removed: false, ...NO_ALLOWANCE },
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

// Whether the owner's call on each route asks the directory: only the routes
// a role is bound or a topology started through (#420 part 3b). Typed over
// every route, so the compiler asks about a route added, and a route put in
// the noted set without changing this fails the test below.
describe("whether a person can still sign in (#462 part 4)", () => {
  it("says the owner signs in without asking, a person held signs in until removed, and an id never given is nobody's", async () => {
    const directory = directoryOf({
      [ALICE]: { generation: 2, removed: false, ...NO_ALLOWANCE },
      "p-gone": { generation: 1, removed: true, ...NO_ALLOWANCE },
    });
    const identity = identityWith(directory);

    const answers = [
      await identity.canSignIn("owner"),
      await identity.canSignIn(ALICE),
      await identity.canSignIn("p-gone"),
      await identity.canSignIn("p-never"),
    ];

    expect(answers).toEqual(["signs_in", "signs_in", "removed", "never_held"]);
    expect(directory.asked).toEqual([ALICE, "p-gone", "p-never"]);
  });

  it("says every id signs in where the deployment has no directory, as before there was one", async () => {
    expect(await identityWith(undefined).canSignIn("p-never")).toBe("signs_in");
  });

  it("throws DirectoryUnavailable while the directory cannot answer, and the directory's own fault as it is", async () => {
    const fault = new Error("A schema step differs");

    await expect(identityWith(DOWN).canSignIn(ALICE)).rejects.toBeInstanceOf(DirectoryUnavailable);
    await expect(identityWith(failingWith(fault)).canSignIn(ALICE)).rejects.toBe(fault);
  });
});

// What identity does on each route for the owner: ask the directory of the
// workspace and note it, ask only, as a plan does to judge the limits (#470),
// or neither.
const OWNER_ASKS: Readonly<Record<OperationName, "asks_and_notes" | "asks" | "asks_nothing">> = {
  apply_topology: "asks_and_notes",
  export_topology: "asks_nothing",
  plan_topology: "asks",
  issue_enrolment_code: "asks_nothing",
  issue_role_invite: "asks_nothing",
  issue_standing_invite: "asks_nothing",
  list_standing_invites: "asks_nothing",
  revoke_standing_invite: "asks_nothing",
  report_in: "asks_nothing",
  bind_role: "asks_and_notes",
  unbind_role: "asks_and_notes",
  send: "asks_nothing",
  reply: "asks_nothing",
  receive: "asks_nothing",
  fetch: "asks_nothing",
  fetch_return: "asks_nothing",
  list_returns: "asks_nothing",
  fetch_sent: "asks_nothing",
  list_sent: "asks_nothing",
  list_unacked: "asks_nothing",
  ack_receipt: "asks_nothing",
  ack_processing: "asks_nothing",
  issue_mailbox_token: "asks_nothing",
  heartbeat: "asks_nothing",
  fetch_charter: "asks_nothing",
  list_positions: "asks_nothing",
  hand_over: "asks_nothing",
  end_drain: "asks_nothing",
  end_session: "asks_nothing",
  close_workspace: "asks_nothing",
  open_workspace: "asks_nothing",
  workspace_positions: "asks_nothing",
};

const ROUTES = Object.keys(OWNER_ASKS);

describe("the deployment owner's standing from the directory (#420 part 3b)", () => {
  it("asks the directory, once, for the owner's call on the noted routes and a plan alone, and for a session's on none", async () => {
    for (const route of ROUTES) {
      const directory = directoryOf({});
      const identity = identityWith(directory);

      expect(await identity.identify(requestWith(`Owner ${OWNER_TOKEN}`, route))).toEqual(OWNER);
      expect(await identity.identify(requestWith(`Bearer ${aliceToken}`, route))).toEqual(NOBODY);

      const asks = Object.hasOwn(OWNER_ASKS, route) && Reflect.get(OWNER_ASKS, route) !== "asks_nothing";
      const expected = asks ? [WORKSPACE] : [];
      expect({ route, asked: directory.askedWorkspaces, people: directory.asked }).toEqual({
        route,
        asked: expected,
        people: [],
      });
    }
  });

  it("may start a topology in a workspace noted with no maker, or whose maker was removed or never held, and not in one a person made", async () => {
    const BEN = "p-1b6d3c1e-7a2f-4e9b-8c5d-1f2e3a4b5c6d";
    const standing = async (people: Readonly<Record<string, DirectoryPerson>>, made: DirectoryWorkspace) =>
      await identityWith(directoryOf(people, { [WORKSPACE]: made })).identify(
        requestWith(`Owner ${OWNER_TOKEN}`, "apply_topology"),
      );
    const starts = (startsTopology: "yes" | "no"): Caller => ({
      kind: "person",
      verifiedWith: "token",
      id: "owner",
      standing: { startsTopology, makesWorkspaces: "yes", raisesLimits: startsTopology },
    });

    expect(await standing({}, { opened: true })).toEqual(starts("yes"));
    expect(
      await standing({ [BEN]: { generation: 1, removed: false, ...NO_ALLOWANCE } }, { maker: BEN, opened: true }),
    ).toEqual(starts("no"));
    expect(
      await standing({ [BEN]: { generation: 2, removed: true, ...NO_ALLOWANCE } }, { maker: BEN, opened: true }),
    ).toEqual(starts("yes"));
    expect(await standing({}, { maker: BEN, opened: true })).toEqual(starts("yes"));
  });

  it("gives the owner's plan and apply an unknown standing while the directory is down, and makes a bind or unbind wait", async () => {
    const identity = identityWith(DOWN);
    const unknown: Caller = {
      kind: "person",
      verifiedWith: "token",
      id: "owner",
      standing: { startsTopology: "unknown", makesWorkspaces: "yes", raisesLimits: "unknown" },
    };

    expect(await identity.identify(requestWith(`Owner ${OWNER_TOKEN}`, "apply_topology"))).toEqual(unknown);
    expect(await identity.identify(requestWith(`Owner ${OWNER_TOKEN}`, "plan_topology"))).toEqual(unknown);
    await expect(identity.identify(requestWith(`Owner ${OWNER_TOKEN}`, "bind_role"))).rejects.toBeInstanceOf(
      DirectoryUnavailable,
    );
    await expect(identity.identify(requestWith(`Owner ${OWNER_TOKEN}`, "unbind_role"))).rejects.toBeInstanceOf(
      DirectoryUnavailable,
    );
    expect(await identity.identify(requestWith(`Owner ${OWNER_TOKEN}`, "list_positions"))).toEqual(OWNER);
  });

  it("tells why the owner's plan and apply go on with an unknown standing, and tells nothing for a bind's wait", async () => {
    const overloaded = stubError("Durable Object is overloaded.", { overloaded: true });
    const told: Told = { again: [], missed: [], unknown: [] };
    const identity = identityTelling(() => failingWith(overloaded), told);

    await expect(identity.identify(requestWith(`Owner ${OWNER_TOKEN}`, "bind_role"))).rejects.toBeInstanceOf(
      DirectoryUnavailable,
    );
    expect(told.unknown).toEqual([]);

    for (const route of ["plan_topology", "apply_topology"]) {
      expect(await identity.identify(requestWith(`Owner ${OWNER_TOKEN}`, route))).toMatchObject({
        standing: { raisesLimits: "unknown" },
      });
    }
    expect(told.unknown).toHaveLength(2);
    expect(told.unknown.every((error) => error instanceof DirectoryUnavailable)).toBe(true);
    // An overloaded directory is not asked once more, so nothing was told of asking again.
    expect(told.again).toEqual([]);
  });

  it("keeps the directory's own fault a fault for the owner's apply, not an unknown standing", async () => {
    const fault = new Error("The directory's schema step 2 differs from the step recorded");

    await expect(
      identityWith(failingWith(fault)).identify(requestWith(`Owner ${OWNER_TOKEN}`, "apply_topology")),
    ).rejects.toBe(fault);
  });

  it("gives the owner every standing on the noted routes where the deployment has no directory, as before", async () => {
    for (const route of ["apply_topology", "plan_topology", "bind_role", "unbind_role"]) {
      expect(await identityWith(undefined).identify(requestWith(`Owner ${OWNER_TOKEN}`, route))).toEqual(OWNER);
    }
  });

  it("lets a person start a topology only in a workspace they made, and asks about the workspace only on a plan or an apply", async () => {
    const people = { [ALICE]: { generation: 1, removed: false, ...NO_ALLOWANCE } };
    const theirs = directoryOf(people, { [WORKSPACE]: { maker: ALICE, opened: true } });

    expect(await identityWith(theirs).identify(requestWith(`Person ${aliceToken}`, "apply_topology"))).toEqual({
      kind: "person",
      verifiedWith: "token",
      id: ALICE,
      standing: { startsTopology: "yes", makesWorkspaces: "no", raisesLimits: "no" },
    });
    expect(await identityWith(theirs).identify(requestWith(`Person ${aliceToken}`, "plan_topology"))).toEqual(
      ALICE_CALLER,
    );
    expect(await identityWith(theirs).identify(requestWith(`Person ${aliceToken}`, "bind_role"))).toEqual(ALICE_CALLER);
    expect(theirs.askedWorkspaces).toEqual([WORKSPACE, WORKSPACE]);
  });
});

// Given a workspace's maker as the directory holds them, when the owner or a
// person plans or applies there, then identity says whether a topology may
// raise the limits on sending above their defaults (#470).
describe("whether a plan or an apply may raise the limits (#470)", () => {
  const BEN = "p-1b6d3c1e-7a2f-4e9b-8c5d-1f2e3a4b5c6d";
  const HELD = {
    [ALICE]: { generation: 1, removed: false, ...NO_ALLOWANCE },
    [BEN]: { generation: 1, removed: false, ...NO_ALLOWANCE },
  };
  const BEN_REMOVED = {
    [ALICE]: { generation: 1, removed: false, ...NO_ALLOWANCE },
    [BEN]: { generation: 2, removed: true, ...NO_ALLOWANCE },
  };
  const raises = async (
    who: "owner" | "alice",
    route: string,
    people: Readonly<Record<string, DirectoryPerson>>,
    made: DirectoryWorkspace,
  ) => {
    const caller = await identityWith(directoryOf(people, { [WORKSPACE]: made })).identify(
      requestWith(who === "owner" ? `Owner ${OWNER_TOKEN}` : `Person ${aliceToken}`, route),
    );
    return caller.kind === "person" ? caller.standing?.raisesLimits : undefined;
  };

  it("lets anyone raise them in a workspace with no maker, or one whose maker the directory never held, the owner's own", async () => {
    for (const route of ["plan_topology", "apply_topology"]) {
      for (const who of ["owner", "alice"] as const) {
        expect(await raises(who, route, HELD, { opened: true })).toBe("yes");
        expect(await raises(who, route, { [ALICE]: HELD[ALICE] }, { maker: BEN, opened: true })).toBe("yes");
      }
    }
  });

  it("lets nobody raise them in a workspace whose maker is held, the maker and the owner included, until an allowance says", async () => {
    for (const route of ["plan_topology", "apply_topology"]) {
      expect(await raises("owner", route, HELD, { maker: BEN, opened: true })).toBe("no");
      expect(await raises("alice", route, HELD, { maker: BEN, opened: true })).toBe("no");
      expect(await raises("alice", route, HELD, { maker: ALICE, opened: true })).toBe("no");
    }
  });

  it("keeps the bound where the maker was removed, but for the deployment's owner, in whose care the workspace now is", async () => {
    for (const route of ["plan_topology", "apply_topology"]) {
      expect(await raises("owner", route, BEN_REMOVED, { maker: BEN, opened: true })).toBe("yes");
      expect(await raises("alice", route, BEN_REMOVED, { maker: BEN, opened: true })).toBe("no");
    }
  });

  it("lets anyone who may apply there raise them in a workspace whose maker the owner gave a yes, and nobody once that maker is removed but the owner (#470 part 4)", async () => {
    const yes = { generation: 1, removed: false, workspaces: 0, raisesLimits: "yes" } as const;
    const allowed = { [ALICE]: HELD[ALICE], [BEN]: yes };
    const removed = { [ALICE]: HELD[ALICE], [BEN]: { ...yes, generation: 2, removed: true } };
    for (const route of ["plan_topology", "apply_topology"]) {
      expect(await raises("owner", route, allowed, { maker: BEN, opened: true })).toBe("yes");
      expect(await raises("alice", route, allowed, { maker: BEN, opened: true })).toBe("yes");
      expect(await raises("owner", route, removed, { maker: BEN, opened: true })).toBe("yes");
      expect(await raises("alice", route, removed, { maker: BEN, opened: true })).toBe("no");
    }
  });

  it("says nothing new off a plan or an apply: the owner may, a person may not, and the directory is not asked", async () => {
    const directory = directoryOf(HELD, { [WORKSPACE]: { maker: BEN, opened: true } });
    expect(await identityWith(directory).identify(requestWith(`Owner ${OWNER_TOKEN}`, "send"))).toEqual(OWNER);
    expect(await identityWith(directory).identify(requestWith(`Person ${aliceToken}`, "send"))).toEqual(ALICE_CALLER);
    expect(directory.askedWorkspaces).toEqual([]);
  });

  it("makes a person's plan or apply wait while the directory is down, as any call of theirs does", async () => {
    for (const route of ["plan_topology", "apply_topology"]) {
      await expect(identityWith(DOWN).identify(requestWith(`Person ${aliceToken}`, route))).rejects.toBeInstanceOf(
        DirectoryUnavailable,
      );
    }
  });
});

describe("a person's standing to make workspaces, from their number and their claim (#470 part 5)", () => {
  const standingOf = async (given: { workspaces: number; route: string; maker?: string }) => {
    const workspaces = given.maker === undefined ? {} : { [WORKSPACE]: { maker: given.maker, opened: false } };
    const caller = await identityWith(
      directoryOf(
        { [ALICE]: { generation: 1, removed: false, workspaces: given.workspaces, raisesLimits: "no" } },
        workspaces,
      ),
    ).identify(requestWith(`Person ${aliceToken}`, given.route));
    return caller.kind === "person" ? caller.standing?.makesWorkspaces : undefined;
  };

  it("is yes on a plan or an apply where their claim holds the name, with a number above 0, at the bound and past it", async () => {
    for (const route of ["apply_topology", "plan_topology"]) {
      for (const [workspaces, standing] of [
        [0, "no"],
        [1, "yes"],
        [100, "yes"],
      ] as const)
        expect({ route, workspaces, standing: await standingOf({ workspaces, route, maker: ALICE }) }).toEqual({
          route,
          workspaces,
          standing,
        });
    }
  });

  it("is no where another holds the name, where nobody does, and off a plan or an apply, whatever the number", async () => {
    const cases = [
      { route: "apply_topology", maker: "p-1b6d3c1e-7a2f-4e9b-8c5d-1f2e3a4b5c6d" },
      { route: "plan_topology" },
      { route: "send", maker: ALICE },
      { route: "list_positions", maker: ALICE },
    ];
    for (const given of cases)
      expect({ given, standing: await standingOf({ ...given, workspaces: 3 }) }).toEqual({ given, standing: "no" });
  });

  it("gives no standing to start a topology in a workspace someone else made, whatever the number", async () => {
    const caller = await identityWith(
      directoryOf(
        { [ALICE]: { generation: 1, removed: false, workspaces: 5, raisesLimits: "yes" } },
        { [WORKSPACE]: { opened: true } },
      ),
    ).identify(requestWith(`Person ${aliceToken}`, "apply_topology"));
    expect(caller).toEqual({
      kind: "person",
      verifiedWith: "token",
      id: ALICE,
      standing: { startsTopology: "no", makesWorkspaces: "no", raisesLimits: "yes" },
    });
  });
});

// A directory that answers as `answering` does and whose note fails with `error`.
function noteFailingWith(answering: PeopleDirectory, error: Error): PeopleDirectory {
  return {
    person: (id) => answering.person(id),
    workspace: (name) => answering.workspace(name),
    noteWorkspace: () => Promise.reject(error),
    claimWorkspace: (given) => answering.claimWorkspace(given),
  };
}

// What identity told the object: each first error it asked again after, each note an owner's apply went on without,
// and each unknown standing an owner's plan or apply went on with.
type Told = { readonly again: unknown[]; readonly missed: unknown[]; readonly unknown: unknown[] };

function identityTelling(directory: () => PeopleDirectory, told: Told): DeploymentIdentity {
  return tellingIn({ directory, told, topology: "none" });
}

function tellingIn(given: {
  readonly directory: () => PeopleDirectory;
  readonly told: Told;
  readonly topology: NotedTopology;
}): DeploymentIdentity {
  const { directory, told, topology } = given;
  return new DeploymentIdentity({
    owner: new OwnerIdentity({ token: new Secret(OWNER_TOKEN), personId: "owner" }),
    ownerPersonId: "owner",
    deploymentSecret: SECRET,
    directory,
    askingAgain: (first) => told.again.push(first),
    noteMissed: (error) => told.missed.push(error),
    standingUnknown: (error) => told.unknown.push(error),
    workspace: WORKSPACE,
    topology,
  });
}

describe("the note of each workspace, written by identity before the core (#420 part 3b)", () => {
  const people = { [ALICE]: { generation: 1, removed: false, ...NO_ALLOWANCE } };
  const unsigned = `Person ${aliceToken.slice(0, -1)}${aliceToken.endsWith("A") ? "B" : "A"}`;

  // A person's note is the one where a topology is applied: where none is,
  // their first apply's claim wrote the row (#470 part 5).
  it("notes the workspace for the owner and for a person the directory holds on the noted routes alone", async () => {
    for (const route of ROUTES) {
      const directory = directoryOf(people);
      const identity = identityWith(directory, "applied");

      expect(await identity.identify(requestWith(`Owner ${OWNER_TOKEN}`, route))).toEqual(OWNER);
      expect(await identity.identify(requestWith(`Person ${aliceToken}`, route))).toMatchObject({ id: ALICE });

      const noted = Object.hasOwn(OWNER_ASKS, route) && Reflect.get(OWNER_ASKS, route) === "asks_and_notes";
      expect({ route, noted: directory.noted }).toEqual({ route, noted: noted ? [WORKSPACE, WORKSPACE] : [] });

      const none = directoryOf(people);
      expect(await identityWith(none).identify(requestWith(`Person ${aliceToken}`, route))).toMatchObject({
        id: ALICE,
      });
      expect({ route, noted: none.noted }).toEqual({ route, noted: [] });
    }
  });

  it("notes nothing for a caller it answers as nobody, and reaches the directory only to find a signed person not held", async () => {
    const removed = await tokenOf(ALICE, 2);
    for (const route of ["apply_topology", "bind_role", "unbind_role"]) {
      for (const authorization of [undefined, `Bearer ${aliceToken}`, unsigned, `Person ${removed}`]) {
        const directory = directoryOf(people);

        expect(await identityWith(directory).identify(requestWith(authorization, route))).toEqual(NOBODY);
        expect({ route, authorization, noted: directory.noted }).toEqual({ route, authorization, noted: [] });
        // A signed token is checked against the directory before it can be nobody, and asks only who that person is.
        expect({ asked: directory.asked, workspaces: directory.askedWorkspaces }).toEqual({
          asked: authorization === `Person ${removed}` ? [ALICE] : [],
          workspaces: [],
        });
      }
    }
  });

  it("notes nothing for a removed person's token of their own generation on the noted routes", async () => {
    const gone = "p-gone";
    const token = await tokenOf(gone, 1);
    for (const route of ["apply_topology", "bind_role", "unbind_role"]) {
      const directory = directoryOf({ ...people, [gone]: { generation: 1, removed: true, ...NO_ALLOWANCE } });

      expect(await identityWith(directory).identify(requestWith(`Person ${token}`, route))).toEqual(NOBODY);
      expect({ route, noted: directory.noted, asked: directory.asked }).toEqual({ route, noted: [], asked: [gone] });
    }
  });

  it("tells the directory, in each note, whether the workspace holds a topology applied, as the object read it, and the call's time", async () => {
    for (const topology of ["applied", "none"] as const) {
      const notes: unknown[] = [];
      const answering = directoryOf(people);
      const identity = new DeploymentIdentity({
        owner: new OwnerIdentity({ token: new Secret(OWNER_TOKEN), personId: "owner" }),
        ownerPersonId: "owner",
        deploymentSecret: SECRET,
        directory: () => ({ ...answering, noteWorkspace: async (...note) => void notes.push(note) }),
        askingAgain: () => undefined,
        noteMissed: () => undefined,
        standingUnknown: () => undefined,
        workspace: WORKSPACE,
        topology,
        now: 1_000,
      });

      expect(await identity.identify(requestWith(`Owner ${OWNER_TOKEN}`, "bind_role"))).toEqual(OWNER);
      expect({ topology, notes }).toEqual({ topology, notes: [[WORKSPACE, topology, 1_000]] });
    }
  });

  it("asks a new stub once more when the note is cut off by a reset, telling it first", async () => {
    const reset = stubError("Durable Object reset because its code was updated.", { retryable: true });
    const answering = directoryOf(people);
    // Where no topology is applied the note comes first (#470 part 5): it
    // takes the first stub, its second try the second, and the owner's
    // standing the third.
    const stubs = stubsInTurn([noteFailingWith(answering, reset), answering, answering]);
    const told: Told = { again: [], missed: [], unknown: [] };

    expect(await identityTelling(stubs.make, told).identify(requestWith(`Owner ${OWNER_TOKEN}`, "bind_role"))).toEqual(
      OWNER,
    );
    expect(answering.noted).toEqual([WORKSPACE]);
    expect(stubs.made).toBe(3);
    expect(told).toEqual({ again: [reset], missed: [], unknown: [] });
  });

  it("makes a bind or an unbind, and any call of a person's, wait when the note cannot be written, and lets the owner's apply go on, telling why", async () => {
    const down = stubError("Durable Object reset because its code was updated.", { retryable: true });
    const told: Told = { again: [], missed: [], unknown: [] };
    const identity = identityTelling(() => noteFailingWith(directoryOf(people), down), told);
    const applied = tellingIn({
      directory: () => noteFailingWith(directoryOf(people), down),
      told,
      topology: "applied",
    });

    for (const route of ["bind_role", "unbind_role"]) {
      await expect(identity.identify(requestWith(`Owner ${OWNER_TOKEN}`, route))).rejects.toBeInstanceOf(
        DirectoryUnavailable,
      );
    }
    for (const route of ["apply_topology", "bind_role", "unbind_role"]) {
      await expect(applied.identify(requestWith(`Person ${aliceToken}`, route))).rejects.toBeInstanceOf(
        DirectoryUnavailable,
      );
    }
    expect(told.missed).toEqual([]);

    expect(await identity.identify(requestWith(`Owner ${OWNER_TOKEN}`, "apply_topology"))).toEqual(OWNER);
    expect(told.missed).toHaveLength(1);
    expect(told.missed[0]).toBeInstanceOf(DirectoryUnavailable);
  });

  it("keeps an error in the note the platform marks neither way a fault, for the owner's apply too", async () => {
    const fault = new Error("The directory's schema step 2 differs from the step recorded");
    const told: Told = { again: [], missed: [], unknown: [] };
    const identity = identityTelling(() => noteFailingWith(directoryOf(people), fault), told);

    for (const route of ["apply_topology", "bind_role", "unbind_role"]) {
      await expect(identity.identify(requestWith(`Owner ${OWNER_TOKEN}`, route))).rejects.toBe(fault);
    }
    expect(told).toEqual({ again: [], missed: [], unknown: [] });
  });
});
