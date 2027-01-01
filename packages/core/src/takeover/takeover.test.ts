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

async function bind(topology: string, person: string, by: { readonly person: string } = ADA): Promise<void> {
  resultOf(
    await world.post("bind_role", { commandId: `bind-${topology}-${person}`, topology, person, role: "owner" }, by),
  );
}

async function unbind(topology: string, person: string, by: { readonly person: string }): Promise<void> {
  resultOf(
    await world.post("unbind_role", { commandId: `unbind-${topology}-${person}`, topology, person, role: "owner" }, by),
  );
}

const needed = () => world.core((core, host) => core.takeOversNeeded(host, { to: OWNER }));
// Each removal is a run of its own, with its own command id.
const takenOver = (run = "removal-1") =>
  world.core(async (core, host, context) => {
    const id = core.commandId(run);
    if (!id.ok) throw new Error("A test's run id is a command id");
    return core.takeOver(host, { to: OWNER, run: id.value, context });
  });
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

  it("asks the host once about a person who owns several topologies", async () => {
    await applied("build");
    await applied("ship");
    world.host.identity.signsIn("ada", "removed");
    const asked: string[] = [];
    const judged = await world.core((core, host) => {
      const identity = {
        identify: (request: Request) => host.identity.identify(request),
        canSignIn: (person: string) => {
          asked.push(person);
          return host.identity.canSignIn(person);
        },
      };
      return core.takeOversNeeded({ storage: host.storage, identity }, { to: OWNER });
    });

    expect(judged).toEqual([
      { topology: "build", from: "ada", reason: "removed" },
      { topology: "ship", from: "ada", reason: "removed" },
    ]);
    expect(asked).toEqual(["ada"]);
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
    expect(world.host.pageHints.sent.slice(-2)).toEqual([
      { person: "ada", kind: "access" },
      { person: OWNER, kind: "access" },
    ]);
    expect(await needed()).toEqual([]);
  });

  it("appends nothing when the same run is sent again, even where a new run would take over", async () => {
    await applied("build");
    world.host.identity.signsIn("ada", "removed");
    world.host.identity.signIn("owner-credential", OWNER);
    const made = await takenOver("removal-1");
    // ada is bound again and the deployment's owner leaves, so the judging
    // finds the same takeover needed; only the run's own id stops a second.
    await bind("build", "ada", { person: "owner-credential" });
    await bind("build", "bea", { person: "owner-credential" });
    await unbind("build", OWNER, { person: "owner-credential" });
    world.host.identity.signsIn("bea", "removed");
    const log = await world.log();

    expect(await takenOver("removal-1")).toEqual(made);
    expect(await world.log()).toEqual(log);
  });

  it("makes none in a new run once the deployment's owner owns the topology", async () => {
    await applied("build");
    world.host.identity.signsIn("ada", "removed");
    await takenOver("removal-1");
    const log = await world.log();

    expect(await takenOver("removal-2")).toEqual([]);
    expect(await world.log()).toEqual(log);
  });

  it("judges again in a new run a takeover the bindings refused in a race, from the same owner", async () => {
    await applied("build");
    await bind("build", "bea");
    world.host.identity.signsIn("ada", "removed");
    world.host.identity.signsIn("bea", "removed");
    world.host.identity.signIn("owner-credential", OWNER);
    // Between the judging and the command, the deployment's owner is bound,
    // so the takeover from ada is refused as one they hold already.
    let raced = false;
    const racing = await world.core(async (core, host, context) => {
      const id = core.commandId("removal-1");
      if (!id.ok) throw new Error("A test's run id is a command id");
      const identity = {
        identify: (request: Request) => host.identity.identify(request),
        canSignIn: async (person: string) => {
          if (!raced) {
            raced = true;
            await bind("build", OWNER);
          }
          return host.identity.canSignIn(person);
        },
      };
      return core.takeOver({ storage: host.storage, identity }, { to: OWNER, run: id.value, context });
    });
    expect(racing).toEqual([]);
    // They leave again, while bea can sign in for a moment, so ada is again the first lost owner.
    world.host.identity.signsIn("bea", "signs_in");
    await unbind("build", OWNER, { person: "owner-credential" });
    world.host.identity.signsIn("bea", "removed");

    expect(await takenOver("removal-2")).toEqual([{ topology: "build", from: "ada", reason: "removed" }]);
    expect(await reassigned()).toEqual([{ role: "owner", from: "ada", to: OWNER, reason: "removed" }]);
  });

  it("takes over again, from the same owner, in a new run once that owner is bound and lost again", async () => {
    await applied("build");
    world.host.identity.signsIn("ada", "removed");
    world.host.identity.signIn("owner-credential", OWNER);
    expect(await takenOver("removal-1")).toEqual([{ topology: "build", from: "ada", reason: "removed" }]);
    // The deployment's owner binds ada again and bea, and leaves; then bea is lost too.
    await bind("build", "ada", { person: "owner-credential" });
    await bind("build", "bea", { person: "owner-credential" });
    await unbind("build", OWNER, { person: "owner-credential" });
    world.host.identity.signsIn("bea", "removed");
    const log = await reassigned();

    // A repeated pair, ada in build, reports only what this run appended.
    expect(await takenOver("removal-2")).toEqual([{ topology: "build", from: "ada", reason: "removed" }]);
    expect(await reassigned()).toEqual([...log, { role: "owner", from: "ada", to: OWNER, reason: "removed" }]);
  });

  it("appends nothing while one owner can sign in", async () => {
    await applied("build");
    await bind("build", "bea");
    world.host.identity.signsIn("ada", "removed");

    expect(await takenOver()).toEqual([]);
    expect(await reassigned()).toEqual([]);
  });
});
