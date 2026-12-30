import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { DOCUMENT, type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import { takeOverAnswer } from "../deployment-people/deployment-people.ts";
import { appliedTopologyAnswer, issuedEnrolmentCodeAnswer } from "../http-operations/http-operations.ts";
import type { WorkspaceMaker } from "./workspace-removal.ts";

// Given a workspace whose topologies' owners the host says can or cannot
// sign in, and who made it, when a removal reaches it, then it is closed by
// the control plane, with no takeover, where the removed person made it and
// no topology keeps an owner who can sign in, and given its takeovers
// otherwise (#470 part 3).

const OWNER = "olu";
const WORKSPACE = "made-ws";
const APPLIED_AT = 10_000;
const DAY = 24 * 60 * 60 * 1_000;

let world: HttpWorld;
beforeEach(() => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
  world.host.identity.signIn("owner-credential", OWNER);
  world.host.identity.ownDeployment("owner-credential");
});
afterEach(() => world.dispose());

const ADA = { person: "ada-credential" } as const;
const DEPLOYMENT_OWNER = { person: "owner-credential" } as const;

async function applied(topology: string): Promise<void> {
  const document = { ...DOCUMENT, topology };
  resultOf(
    await world.post(
      "apply_topology",
      { commandId: `apply-${topology}`, topology, baseVersion: 0, document },
      { ...ADA, now: APPLIED_AT },
    ),
  );
}

async function bind(topology: string, person: string): Promise<void> {
  resultOf(
    await world.post("bind_role", { commandId: `bind-${topology}-${person}`, topology, person, role: "owner" }, ADA),
  );
}

// A session reports in to the first position of `build` at `at`, which is when it was last heard from.
async function reportedIn(at: number): Promise<void> {
  const listed = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: "apply-build", topology: "build", baseVersion: 0, document: DOCUMENT },
        { ...ADA, now: APPLIED_AT },
      ),
    ),
  );
  const position = listed.positions[0]?.id;
  if (position === undefined) throw new Error("The apply made no position");
  const issued = issuedEnrolmentCodeAnswer.parse(
    resultOf(await world.post("issue_enrolment_code", { commandId: "issue", topology: "build", position }, ADA)),
  );
  resultOf(await world.post("report_in", { commandId: "report", code: issued.code }, { now: at }));
}

const preview = (maker: WorkspaceMaker = "removed_person", now = APPLIED_AT) =>
  world.core(
    (core, host, context) => core.previewWorkspaceRemoval(host, { to: OWNER, removing: "ada", maker, context }),
    now,
  );

// Each removal is a run of its own, with its own command id; ada is marked removed before it runs.
const removed = (run = "removal-1", maker: WorkspaceMaker = "removed_person") => {
  world.host.identity.signsIn("ada", "removed");
  return world.core((core, host, context) => {
    const id = core.commandId(run);
    if (!id.ok) throw new Error("A test's run id is a command id");
    return core.removeFromWorkspace(host, { to: OWNER, run: id.value, workspace: WORKSPACE, maker, context });
  });
};

const opened = (commandId: string) => world.post("open_workspace", { commandId }, DEPLOYMENT_OWNER);

const alreadyOpen = z.object({ error: z.object({ code: z.string(), takeOvers: z.array(takeOverAnswer) }) });

// The refusal of an opening as open already, with the takeovers it names.
function errorOf(answer: Awaited<ReturnType<typeof opened>>): z.infer<typeof alreadyOpen>["error"] {
  expect(answer.status).toBe(409);
  return alreadyOpen.parse(answer.body).error;
}

type Loaded = Parameters<Parameters<HttpWorld["core"]>[0]>[0];
type CoreHost = Parameters<Parameters<HttpWorld["core"]>[0]>[1];
type CoreContext = Parameters<Parameters<HttpWorld["core"]>[0]>[2];

// The host, but for an identity that, asked about ada for the `asked`th
// time, has her bind bea as an owner of build before it answers: a binding
// made while the takeover asks about the owners it read, whom it never asks
// about. A removal judges once before its takeover does, so it asks twice.
function bindingBeaWhileAsked(core: Loaded, host: CoreHost, given: { context: CoreContext; asked: number }): CoreHost {
  const { context, asked } = given;
  let times = 0;
  const id = core.commandId("bind-bea-meanwhile");
  const topology = core.topologyName("build");
  if (!id.ok || !topology.ok) throw new Error("A test's ids parse");
  return {
    ...host,
    identity: {
      identify: (request) => host.identity.identify(request),
      canSignIn: async (person) => {
        if (person === "ada") times += 1;
        if (person === "ada" && times === asked) {
          const binding = await core.handle(host.storage, {
            handler: core.bindRole,
            command: {
              commandId: id.value,
              topology: topology.value,
              person: "bea",
              role: "owner",
              boundBy: { kind: "person", id: "ada" },
            },
            context,
          });
          if (!binding.ok) throw new Error(`The binding meanwhile was refused as ${binding.error.code}`);
        }
        return host.identity.canSignIn(person);
      },
    },
  };
}

const of = async (type: string) =>
  (await world.log()).filter((event) => event.type === type).map((event) => event.payload);

describe("a removal in a workspace the removed person made", () => {
  it("closes it, asserted by the control plane, where no topology keeps an owner who can sign in", async () => {
    await applied("build");
    await applied("docs");

    expect(await removed()).toEqual({ kind: "closes", positionsHeard: 0 });
    expect(await of("WorkspaceClosed")).toEqual([{ closedBy: { kind: "control_plane" } }]);
    expect(await of("RoleReassigned")).toEqual([]);
  });

  it("keeps it open where another owner can sign in, at the bound, taking over nothing there", async () => {
    await applied("build");
    await bind("build", "bea");

    expect(await removed()).toEqual({ kind: "takes_over", takeOvers: [] });
    expect(await of("WorkspaceClosed")).toEqual([]);
  });

  it("keeps it open where one topology of several keeps an owner, taking over the rest", async () => {
    await applied("build");
    await applied("docs");
    await bind("docs", "bea");

    expect(await removed()).toEqual({
      kind: "takes_over",
      takeOvers: [{ topology: "build", from: "ada", reason: "removed" }],
    });
    expect(await of("WorkspaceClosed")).toEqual([]);
  });

  it("keeps it open where the deployment's owner owns a topology already, since she can sign in", async () => {
    await applied("build");
    await applied("docs");
    await bind("docs", OWNER);

    expect(await removed()).toEqual({
      kind: "takes_over",
      takeOvers: [{ topology: "build", from: "ada", reason: "removed" }],
    });
    expect(await of("WorkspaceClosed")).toEqual([]);
  });

  it("takes over no topology whose owners changed while it asked about them, in a workspace someone else made", async () => {
    await applied("build");
    world.host.identity.signsIn("ada", "removed");

    const removal = await world.core(async (core, host, context) => {
      const id = core.commandId("removal-1");
      if (!id.ok) throw new Error("A test's id parses");
      return core.removeFromWorkspace(bindingBeaWhileAsked(core, host, { context, asked: 2 }), {
        to: OWNER,
        run: id.value,
        workspace: WORKSPACE,
        maker: "someone_else",
        context,
      });
    });

    expect(removal).toEqual({ kind: "takes_over", takeOvers: [] });
    expect(await of("RoleReassigned")).toEqual([]);
  });

  it("closes nothing where no topology was applied, so an empty log gets no WorkspaceClosed", async () => {
    expect(await removed()).toEqual({ kind: "takes_over", takeOvers: [] });
    expect(await world.log()).toEqual([]);
  });

  it("changes nothing when the removal is sent again under its own id", async () => {
    await applied("build");
    await removed();
    const log = await world.log();

    expect(await removed()).toEqual({ kind: "closes", positionsHeard: 0 });
    expect(await world.log()).toEqual(log);
  });

  it("counts a workspace closed already, by whoever, as closed, appending nothing for a new removal", async () => {
    await applied("build");
    expect((await world.post("close_workspace", { commandId: "close" }, DEPLOYMENT_OWNER)).status).toBe(200);
    const log = await world.log();

    expect(await removed("removal-2")).toEqual({ kind: "closes", positionsHeard: 0 });
    expect(await world.log()).toEqual(log);
  });
});

describe("a removal in a workspace someone else made", () => {
  it("closes nothing and takes over each topology no owner can manage", async () => {
    await applied("build");

    expect(await removed("removal-1", "someone_else")).toEqual({
      kind: "takes_over",
      takeOvers: [{ topology: "build", from: "ada", reason: "removed" }],
    });
    expect(await of("WorkspaceClosed")).toEqual([]);
    expect(await of("RoleReassigned")).toHaveLength(1);
  });
});

// The public request still accepts only owner. Exercise the core command directly.
async function admin(topology: string, person: string): Promise<void> {
  await world.core(async (core, host, context) => {
    const id = core.commandId(`admin-${topology}-${person}`);
    const name = core.topologyName(topology);
    if (!id.ok || !name.ok) throw new Error("A test's ids parse");
    const added = await core.handle(host.storage, {
      handler: core.bindRole,
      command: {
        commandId: id.value,
        topology: name.value,
        person,
        role: "admin",
        boundBy: { kind: "person", id: "ada" },
      },
      context,
    });
    if (!added.ok) throw new Error(added.error.code);
  });
}

describe("the preview of a removal", () => {
  const closedBindings = [{ topology: "build", role: "owner", owners: [] }];
  it("asks about distinct owners in bounded groups across the bindings left", async () => {
    const people = Array.from({ length: 12 }, (_, i) => `person${i}`);
    for (const topology of ["build", "docs"]) {
      await applied(topology);
      for (const person of people) await bind(topology, person);
    }
    const asked: string[] = [];
    let active = 0;
    let peak = 0;
    const answer = await world.core((core, host, context) => {
      const identity: CoreHost["identity"] = {
        identify: (request) => host.identity.identify(request),
        canSignIn: async (person) => {
          asked.push(person);
          active += 1;
          peak = Math.max(peak, active);
          const result = await host.identity.canSignIn(person);
          active -= 1;
          return result;
        },
      };
      return core.previewWorkspaceRemoval(
        { storage: host.storage, identity },
        { to: OWNER, removing: "ada", maker: "removed_person", context },
      );
    });
    expect(asked).toEqual(people);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(6);
    expect(answer.bindingsLeft).toEqual(
      ["build", "docs"].map((topology) => ({ topology, role: "owner", owners: people })),
    );
  });

  it("names both bindings left, with all and only the owners who can sign in", async () => {
    await applied("build");
    await admin("build", "ada");
    for (const id of ["bea", "cal", "dan", OWNER]) await bind("build", id);
    world.host.identity.signsIn("cal", "removed");
    await applied("docs");
    await admin("docs", "ada");
    const before = await world.log();
    expect(await preview()).toEqual({
      kind: "takes_over",
      takeOvers: [{ topology: "docs", from: "ada", reason: "removed" }],
      bindingsLeft: [
        { topology: "build", role: "owner", owners: ["bea", "dan", OWNER] },
        { topology: "build", role: "admin", owners: ["bea", "dan", OWNER] },
        { topology: "docs", role: "admin", owners: [OWNER] },
      ],
    });
    expect(await world.log()).toEqual(before);
  });

  it("keeps the removed person's owner binding if a takeover replaces an earlier lost owner", async () => {
    await applied("build");
    await bind("build", "bea");
    world.host.identity.signsIn("ada", "never_held");
    const answer = await world.core((core, host, context) =>
      core.previewWorkspaceRemoval(host, { to: OWNER, removing: "bea", maker: "someone_else", context }),
    );
    expect(answer).toEqual({
      kind: "takes_over",
      takeOvers: [{ topology: "build", from: "ada", reason: "unknown" }],
      bindingsLeft: [{ topology: "build", role: "owner", owners: [OWNER] }],
    });
  });

  it("shows only the removed admin's binding, even where the deployment's owner already owns the topology", async () => {
    await applied("build");
    await bind("build", OWNER);
    await admin("build", "bea");
    await applied("docs");
    const answer = await world.core((core, host, context) =>
      core.previewWorkspaceRemoval(host, { to: OWNER, removing: "bea", maker: "someone_else", context }),
    );
    expect(answer).toEqual({
      kind: "takes_over",
      takeOvers: [],
      bindingsLeft: [{ topology: "build", role: "admin", owners: ["ada", OWNER] }],
    });
  });

  it("admins cannot keep a workspace open or prevent a takeover, and remain admins", async () => {
    await applied("build");
    await admin("build", "ada");
    await admin("build", "bea");
    await admin("build", OWNER);
    expect(await preview()).toEqual({
      kind: "closes",
      positionsHeard: 0,
      bindingsLeft: [...closedBindings, { topology: "build", role: "admin", owners: [] }],
    });
    expect(await removed("run", "someone_else")).toEqual({
      kind: "takes_over",
      takeOvers: [{ topology: "build", from: "ada", reason: "removed" }],
    });
    await world.core(async (core, host) => {
      const { model } = await host.storage.transaction((tx) => core.load(tx, core.RoleBindings, "build"));
      expect(model.holdersOf("owner")).toEqual([OWNER]);
      expect(model.holdersOf("admin")).toEqual(["ada", "bea", OWNER]);
    });
  });

  it("names the closing, with no takeover, and writes nothing", async () => {
    await applied("build");
    const [log, outcomes] = [await world.log(), await world.outcomeIds()];

    expect(await preview()).toEqual({ kind: "closes", bindingsLeft: closedBindings, positionsHeard: 0 });
    expect(await world.log()).toEqual(log);
    expect(await world.outcomeIds()).toEqual(outcomes);
  });

  it("names the takeovers where someone else made the workspace", async () => {
    await applied("build");

    expect(await preview("someone_else")).toEqual({
      kind: "takes_over",
      takeOvers: [{ topology: "build", from: "ada", reason: "removed" }],
    });
  });

  it("counts a bound session heard from a day ago, at the bound", async () => {
    await reportedIn(APPLIED_AT);

    expect(await preview("removed_person", APPLIED_AT + DAY)).toEqual({
      kind: "closes",
      bindingsLeft: closedBindings,
      positionsHeard: 1,
    });
  });

  it("does not count one heard from a millisecond longer ago, past the bound", async () => {
    await reportedIn(APPLIED_AT);

    expect(await preview("removed_person", APPLIED_AT + DAY + 1)).toEqual({
      kind: "closes",
      bindingsLeft: closedBindings,
      positionsHeard: 0,
    });
  });
});

describe("opening a workspace a removal closed", () => {
  it("opens it and makes the deployment's owner an owner of each topology no owner can manage", async () => {
    await applied("build");
    await applied("docs");
    await removed();

    expect((await opened("open")).status).toBe(200);
    expect(await of("WorkspaceOpened")).toEqual([{ openedBy: { kind: "person", id: OWNER } }]);
    expect(await of("RoleReassigned")).toEqual([
      { role: "owner", from: "ada", to: OWNER, reason: "removed" },
      { role: "owner", from: "ada", to: OWNER, reason: "removed" },
    ]);
  });

  it("makes the takeovers still missing at an open refused as already open", async () => {
    await applied("build");
    await removed();
    // An opening whose takeovers were cut off: opened, with none made.
    const cutOff = new Error("cut off");
    await expect(
      world.core((core, host, context) => {
        const id = core.commandId("open-cut-off");
        if (!id.ok) throw new Error("A test's id is a command id");
        const identity = {
          identify: (request: Request) => host.identity.identify(request),
          canSignIn: () => Promise.reject(cutOff),
        };
        return core.openTheWorkspace(
          { storage: host.storage, wake: host.wake, identity },
          { command: { commandId: id.value, openedBy: { kind: "person", id: OWNER } }, context },
        );
      }),
    ).rejects.toBe(cutOff);
    expect(await of("WorkspaceOpened")).toHaveLength(1);
    expect(await of("RoleReassigned")).toEqual([]);

    expect((await opened("open-again")).status).toBe(409);
    expect(await of("RoleReassigned")).toHaveLength(1);
  });

  it("gives the deployment's owner only a topology no owner can manage, and names it in the answer", async () => {
    await applied("build");
    await applied("docs");
    // bea, who can sign in, owns docs too, so docs keeps an owner who can manage it.
    await bind("docs", "bea");
    expect((await world.post("close_workspace", { commandId: "close" }, DEPLOYMENT_OWNER)).status).toBe(200);
    world.host.identity.signsIn("ada", "removed");

    const answer = await opened("open");

    expect(answer.status).toBe(200);
    expect(resultOf(answer)).toEqual({
      openedAt: expect.any(Number),
      takeOvers: [{ topology: "build", from: "ada", reason: "removed" }],
    });
    expect(await of("RoleReassigned")).toEqual([{ role: "owner", from: "ada", to: OWNER, reason: "removed" }]);
  });

  it("changes no role in a workspace never closed whose topology keeps an owner who can sign in", async () => {
    await applied("build");
    // ada is removed, but bea, who can sign in, owns build too.
    await bind("build", "bea");
    world.host.identity.signsIn("ada", "removed");

    const answer = await opened("open");

    expect({ status: answer.status, body: answer.body }).toEqual({
      status: 409,
      body: { error: { code: "workspace_already_open", takeOvers: [] } },
    });
    expect(await of("RoleReassigned")).toEqual([]);
  });

  it("names, on an open refused as already open in a workspace never closed, the takeovers it made there, and none when none was needed", async () => {
    await applied("build");
    world.host.identity.signsIn("ada", "removed");

    const first = await opened("open-1");
    const second = await opened("open-2");

    expect({ status: first.status, body: first.body }).toEqual({
      status: 409,
      body: {
        error: { code: "workspace_already_open", takeOvers: [{ topology: "build", from: "ada", reason: "removed" }] },
      },
    });
    expect({ status: second.status, body: second.body }).toEqual({
      status: 409,
      body: { error: { code: "workspace_already_open", takeOvers: [] } },
    });
    expect(await of("RoleReassigned")).toEqual([{ role: "owner", from: "ada", to: OWNER, reason: "removed" }]);
  });

  it("names, sent again under its id after its answer was lost, every topology its first try gave", async () => {
    await applied("build");
    expect((await world.post("close_workspace", { commandId: "close" }, DEPLOYMENT_OWNER)).status).toBe(200);
    world.host.identity.signsIn("ada", "removed");
    const first = await opened("open");

    const again = await opened("open");

    expect(resultOf(again)).toEqual(resultOf(first));
    expect(resultOf(again)).toEqual({
      openedAt: expect.any(Number),
      takeOvers: [{ topology: "build", from: "ada", reason: "removed" }],
    });
    expect(await of("RoleReassigned")).toHaveLength(1);
  });

  it("names, sent again under its id after a try that gave only some, what that try gave and what it gives now", async () => {
    await applied("build");
    await applied("docs");
    await bind("docs", "bea");
    world.host.identity.signsIn("ada", "removed");
    // The first try gives build alone, as a try cut off partway leaves it:
    // bea could still sign in then.
    expect(errorOf(await opened("open"))).toEqual({
      code: "workspace_already_open",
      takeOvers: [{ topology: "build", from: "ada", reason: "removed" }],
    });
    world.host.identity.signsIn("bea", "removed");

    const again = await opened("open");

    expect(errorOf(again)).toEqual({
      code: "workspace_already_open",
      takeOvers: [
        { topology: "build", from: "ada", reason: "removed" },
        { topology: "docs", from: "ada", reason: "removed" },
      ],
    });
    expect(await of("RoleReassigned")).toHaveLength(2);
  });

  it("takes over no topology whose owners changed while it asked about them, as an owner bound meanwhile can sign in", async () => {
    await applied("build");
    expect((await world.post("close_workspace", { commandId: "close" }, DEPLOYMENT_OWNER)).status).toBe(200);
    world.host.identity.signsIn("ada", "removed");

    const answer = await world.core(async (core, host, context) => {
      const id = core.commandId("open");
      if (!id.ok) throw new Error("A test's id parses");
      return core.openTheWorkspace(bindingBeaWhileAsked(core, host, { context, asked: 1 }), {
        command: { commandId: id.value, openedBy: { kind: "person", id: OWNER } },
        context,
      });
    });

    expect(answer.ok && answer.value.takeOvers).toEqual([]);
    expect(await of("RoleReassigned")).toEqual([]);
    expect(await of("RoleBound")).toContainEqual(expect.objectContaining({ person: "bea" }));
  });

  it("names no takeover another opening made, under another id", async () => {
    await applied("build");
    world.host.identity.signsIn("ada", "removed");
    expect(errorOf(await opened("open-1")).takeOvers).toHaveLength(1);

    expect(errorOf(await opened("open-2"))).toEqual({ code: "workspace_already_open", takeOvers: [] });
  });

  it("takes over nothing where every topology keeps an owner who can sign in", async () => {
    await applied("build");
    expect((await world.post("close_workspace", { commandId: "close" }, DEPLOYMENT_OWNER)).status).toBe(200);

    expect((await opened("open")).status).toBe(200);
    expect(await of("RoleReassigned")).toEqual([]);
  });
});
