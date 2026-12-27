import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DOCUMENT, type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";

// Given topologies whose owners the host says can or cannot sign in, when the
// control plane takes over for the deployment's owner, then the takeovers it
// judges and the events it appends.

const OWNER = "dep-owner";

let world: HttpWorld;
beforeEach(() => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
});
afterEach(() => world.dispose());

const ADA = { person: "ada-credential" } as const;

async function applied(topology: string): Promise<void> {
  const document = { ...DOCUMENT, topology };
  resultOf(
    await world.post("apply_topology", { commandId: `apply-${topology}`, topology, baseVersion: 0, document }, ADA),
  );
}

async function bind(topology: string, person: string): Promise<void> {
  resultOf(
    await world.post("bind_role", { commandId: `bind-${topology}-${person}`, topology, person, role: "owner" }, ADA),
  );
}

const needed = () => world.core((core, host) => core.takeOversNeeded(host, { to: OWNER }));
const takenOver = () => world.core((core, host, context) => core.takeOver(host, { to: OWNER, context }));
const reassigned = async () =>
  (await world.log()).filter((event) => event.type === "RoleReassigned").map((event) => event.payload);

describe("judging the takeovers a workspace needs (#462 part 4)", () => {
  it("needs none while one owner can sign in, at the bound, whoever else cannot", async () => {
    await applied("build");
    await bind("build", "bea");
    world.host.identity.signsIn("ada", "removed");

    expect(await needed()).toEqual([]);
  });

  it("needs one where no owner can, one past the bound, naming the first owner bound and why", async () => {
    await applied("build");
    await bind("build", "bea");
    world.host.identity.signsIn("ada", "removed");
    world.host.identity.signsIn("bea", "never_held");

    expect(await needed()).toEqual([{ topology: "build", from: "ada", reason: "removed" }]);
  });

  it("gives an id nobody has the reason unknown", async () => {
    await applied("build");
    world.host.identity.signsIn("ada", "never_held");

    expect(await needed()).toEqual([{ topology: "build", from: "ada", reason: "unknown" }]);
  });

  it("needs none, asking nothing, where the deployment's owner owns the topology already", async () => {
    await applied("build");
    await bind("build", OWNER);
    world.host.identity.signsIn("ada", "unavailable");

    expect(await needed()).toEqual([]);
  });

  it("judges each topology of the workspace apart", async () => {
    await applied("build");
    await applied("docs");
    await bind("docs", "bea");
    world.host.identity.signsIn("ada", "removed");

    expect(await needed()).toEqual([{ topology: "build", from: "ada", reason: "removed" }]);
  });

  it("throws while the host cannot tell, judging nothing on a guess", async () => {
    await applied("build");
    world.host.identity.signsIn("ada", "unavailable");

    await expect(needed()).rejects.toThrow(/cannot tell whether ada signs in/);
  });

  it("reads the person a removal is about to remove as removed, asking nothing of them", async () => {
    await applied("build");
    await bind("build", "bea");
    world.host.identity.signsIn("ada", "unavailable");
    world.host.identity.signsIn("bea", "never_held");
    const removing = (person: string) =>
      world.core((core, host) => core.takeOversNeeded(host, { to: OWNER, removing: person }));

    expect(await removing("ada")).toEqual([{ topology: "build", from: "ada", reason: "removed" }]);
    await expect(removing("bea")).rejects.toThrow(/cannot tell whether ada signs in/);
  });

  it("needs none for a person a removal is about to remove while another owner can sign in", async () => {
    await applied("build");
    await bind("build", "bea");

    expect(await world.core((core, host) => core.takeOversNeeded(host, { to: OWNER, removing: "ada" }))).toEqual([]);
  });
});

describe("taking over (#462 part 4)", () => {
  it("makes the deployment's owner an owner in place of the first lost owner, with one RoleReassigned", async () => {
    await applied("build");
    await bind("build", "bea");
    world.host.identity.signsIn("ada", "removed");
    world.host.identity.signsIn("bea", "removed");

    expect(await takenOver()).toEqual([{ topology: "build", from: "ada", reason: "removed" }]);
    expect(await reassigned()).toEqual([{ role: "owner", from: "ada", to: OWNER, reason: "removed" }]);
    expect(await needed()).toEqual([]);
  });

  it("changes nothing when run twice", async () => {
    await applied("build");
    world.host.identity.signsIn("ada", "removed");
    await takenOver();
    const log = await world.log();

    expect(await takenOver()).toEqual([]);
    expect(await world.log()).toEqual(log);
  });

  it("appends nothing while one owner can sign in", async () => {
    await applied("build");
    await bind("build", "bea");
    world.host.identity.signsIn("ada", "removed");

    expect(await takenOver()).toEqual([]);
    expect(await reassigned()).toEqual([]);
  });
});
