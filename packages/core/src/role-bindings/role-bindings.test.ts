import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  at,
  command,
  made,
  noNewIds,
  type TopologyWorld,
  topologyWorld,
} from "../../test-support/topology/topology-world.ts";
import { PERSON_ID_MAX_LENGTH, type RecordedPerson } from "../identity/identity.ts";
import { parseEvent } from "../model/model.ts";
import { err } from "../result/result.ts";
import { instant } from "../time/time.ts";
import type { ApplyTopology } from "../topology/topology.ts";
import { topologyName } from "../topology-document/topology-names.ts";
import {
  type BindRole,
  type ReassignReason,
  type ReassignRole,
  ROLE_BINDINGS_MAX,
  type RoleBinder,
  type RoleBinding,
  RoleBindings,
  type RoleBindingsEvent,
  type RoleBound,
  type RoleReassigned,
  type RoleUnbound,
  type UnbindRole,
} from "./role-bindings.ts";

// Given events, when ApplyTopology, BindRole, UnbindRole or ReassignRole, then
// events or an error: the first apply binds its applier as the first owner,
// from then on owners bind and unbind people, keeping one owner at least, and
// the control plane reassigns a lost owner's binding to the deployment's owner.

let world: TopologyWorld;
beforeEach(() => {
  world = topologyWorld();
});
afterEach(() => world.dispose());

const BUILD = made(topologyName("build"));
const ADA = { kind: "person", id: "ada" } as const satisfies RecordedPerson;
const BEA = { kind: "person", id: "bea" } as const satisfies RecordedPerson;
const CAL = { kind: "person", id: "cal" } as const satisfies RecordedPerson;

const DOCUMENT = { topology: "build", teams: { payments: { lead: { role: "lead" } } } };

function apply(
  overrides: Partial<Omit<ApplyTopology, "removing" | "addingBack">> = {},
): Omit<ApplyTopology, "removing" | "addingBack"> {
  return {
    commandId: command("apply"),
    topology: BUILD,
    baseVersion: 0,
    document: DOCUMENT,
    appliedBy: ADA,
    ...overrides,
  };
}

function bind(person: string, boundBy: RoleBinder = ADA, overrides: Partial<BindRole> = {}): BindRole {
  return { commandId: command("bind"), topology: BUILD, person, role: "owner", boundBy, ...overrides };
}

function unbind(person: string, unboundBy: RoleBinder = ADA, overrides: Partial<UnbindRole> = {}): UnbindRole {
  // Everyone signs in unless a test says otherwise, as before a host could say.
  return {
    commandId: command("unbind"),
    topology: BUILD,
    person,
    role: "owner",
    unboundBy,
    counting: ["ada", "bea", "cal"],
    ...overrides,
  };
}

/** The RoleBound the first apply of `build` would have recorded, binding `person` as its first owner. */
function firstOwner(person = "ada"): RoleBound {
  return {
    type: "RoleBound",
    v: 1,
    stream: { kind: "role-bindings", id: "build" },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(500)),
    commandId: command("apply"),
    payload: { person, role: "owner", boundBy: { kind: "control_plane" } },
  };
}

/** A RoleBound an owner's earlier BindRole would have recorded. */
function bound(person: string, by: RecordedPerson = ADA, commandId = `bind-${person}`): RoleBound {
  return {
    type: "RoleBound",
    v: 1,
    stream: { kind: "role-bindings", id: "build" },
    assertedBy: by,
    occurredAt: made(instant(600)),
    commandId: command(commandId),
    payload: { person, role: "owner", boundBy: by },
  };
}

/** A RoleUnbound an owner's earlier UnbindRole would have recorded. */
function unbound(person: string, by: RecordedPerson = ADA, commandId = `unbind-${person}`): RoleUnbound {
  return {
    type: "RoleUnbound",
    v: 1,
    stream: { kind: "role-bindings", id: "build" },
    assertedBy: by,
    occurredAt: made(instant(700)),
    commandId: command(commandId),
    payload: { person, role: "owner", unboundBy: by },
  };
}

/** The deployment's owner, to whom a takeover reassigns a lost owner's binding. */
const OWNER = "owner";

// A takeover of `from`'s binding, judged on the topology's owners `judged`.
function reassign(from: string, judged: readonly string[], overrides: Partial<ReassignRole> = {}): ReassignRole {
  return {
    commandId: command("reassign"),
    topology: BUILD,
    role: "owner",
    from,
    to: OWNER,
    reason: "removed",
    judged,
    ...overrides,
  };
}

/** A RoleReassigned the control plane's earlier takeover would have recorded. */
function reassigned(from: string, to = OWNER, commandId = `reassign-${from}`): RoleReassigned {
  return {
    type: "RoleReassigned",
    v: 1,
    stream: { kind: "role-bindings", id: "build" },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(800)),
    commandId: command(commandId),
    payload: { role: "owner", from, to, reason: "removed" },
  };
}

function owners(...people: readonly string[]): { readonly status: "bound"; readonly bindings: RoleBinding[] } {
  return { status: "bound", bindings: people.map((person) => ({ person, role: "owner" })) };
}

describe("a topology never applied", () => {
  it("loads with no bindings at stream version 0, and no one holds a role in it", async () => {
    const loaded = await world.loadRoleBindings(BUILD);

    expect(loaded.model.state).toEqual({ status: "absent" });
    expect(loaded.version).toBe(0);
    expect(loaded.model.holds("ada", "owner")).toBe(false);
  });

  it("refuses a binding by anyone, appending nothing", async () => {
    expect(await world.bind(bind("bea"), noNewIds(5_000))).toEqual(err({ code: "role_binding_not_owner" }));
    expect(await world.unbind(unbind("ada"), noNewIds(5_000))).toEqual(err({ code: "role_binding_not_owner" }));
    expect(await world.log()).toEqual([]);
  });
});

describe("the first apply of a topology", () => {
  it("binds the person who applied it as its first owner, asserted by the control plane, after the positions", async () => {
    const result = await world.when(apply(), at(5_000));

    expect(result.ok && result.value.map((event) => event.type)).toEqual([
      "TopologyApplied",
      "PositionCreated",
      "RoleBound",
    ]);
    expect(result.ok && result.value.at(-1)).toEqual({
      type: "RoleBound",
      v: 2,
      stream: { kind: "role-bindings", id: "build" },
      streamVersion: 1,
      sequence: 3,
      assertedBy: { kind: "control_plane" },
      occurredAt: 5_000,
      recordedAt: 5_000,
      commandId: "apply",
      payload: { person: "ada", role: "owner", boundBy: { kind: "control_plane" } },
    });
    const loaded = await world.loadRoleBindings(BUILD);
    expect(loaded.model.state).toEqual(owners("ada"));
    expect(loaded.model.holds("ada", "owner")).toBe(true);
    expect(loaded.model.holds("bea", "owner")).toBe(false);
  });

  it("binds no one when the apply is refused", async () => {
    const result = await world.when(apply({ baseVersion: 1 }), noNewIds(5_000));

    expect(result).toEqual(err({ code: "topology_version_conflict", current: 0 }));
    expect(await world.log()).toEqual([]);
    expect((await world.loadRoleBindings(BUILD)).model.state).toEqual({ status: "absent" });
  });

  it("binds no one again when the apply is retried", async () => {
    const first = await world.when(apply(), at(5_000));

    const again = await world.when(apply(), noNewIds(6_000));

    expect(again).toEqual(first);
    expect((await world.log()).filter((event) => event.type === "RoleBound")).toHaveLength(1);
  });

  it("binds an applier whose id is the longest a binding accepts", async () => {
    const id = "a".repeat(PERSON_ID_MAX_LENGTH);

    await world.when(apply({ appliedBy: { kind: "person", id } }), at(5_000));

    expect((await world.loadRoleBindings(BUILD)).model.state).toEqual(owners(id));
  });

  it("throws, keeping nothing of the apply, for an applier whose id is one longer", async () => {
    // The host identifies the applier, so an id no binding accepts is a fault
    // in the host, not a refusal: the whole apply rolls back.
    const id = "a".repeat(PERSON_ID_MAX_LENGTH + 1);

    await expect(world.when(apply({ appliedBy: { kind: "person", id } }), at(5_000))).rejects.toThrow(
      /A role binding decided an event its own schema refuses/,
    );
    expect(await world.log()).toEqual([]);
  });

  it("throws, keeping nothing of the apply, when the topology's bindings are open already", async () => {
    // Only a bug or corruption could open the stream before the first apply.
    await world.given(firstOwner("bea"));

    await expect(world.when(apply(), at(5_000))).rejects.toThrow(
      /Policy BindFirstOwner was refused role_binding_already_opened on TopologyApplied in topology\/build/,
    );
    expect((await world.log()).map((event) => event.type)).toEqual(["RoleBound"]);
    expect((await world.load(BUILD)).model.state).toEqual({ status: "not_applied" });
  });
});

describe("binding a person to a role", () => {
  it("binds them for an owner, asserted by the owner, who is recorded as having bound them", async () => {
    await world.given(firstOwner());

    const result = await world.bind(bind("bea"), noNewIds(5_000));

    expect(result).toEqual({
      ok: true,
      value: [
        {
          type: "RoleBound",
          v: 2,
          stream: { kind: "role-bindings", id: "build" },
          streamVersion: 2,
          sequence: 2,
          assertedBy: { kind: "person", id: "ada" },
          occurredAt: 5_000,
          recordedAt: 5_000,
          commandId: "bind",
          payload: { person: "bea", role: "owner", boundBy: { kind: "person", id: "ada" } },
        },
      ],
    });
    expect((await world.loadRoleBindings(BUILD)).model.state).toEqual(owners("ada", "bea"));
  });

  it("lets a person bound by an owner bind another in turn", async () => {
    await world.given(firstOwner(), bound("bea"));

    const result = await world.bind(bind("cal", BEA), noNewIds(5_000));

    expect(result.ok).toBe(true);
    expect((await world.loadRoleBindings(BUILD)).model.state).toEqual(owners("ada", "bea", "cal"));
  });

  it("records only the binder's kind and id, whatever else the caller's object carries", async () => {
    await world.given(firstOwner());
    const binder = { kind: "person", id: "ada", signedInWith: "owner token" } as const;

    const result = await world.bind(bind("bea", binder), noNewIds(5_000));

    expect(result.ok && result.value.map((event) => [event.assertedBy, event.payload])).toEqual([
      [ADA, { person: "bea", role: "owner", boundBy: ADA }],
    ]);
  });

  it("refuses a person who is not an owner, appending nothing", async () => {
    await world.given(firstOwner());

    const result = await world.bind(bind("cal", BEA), noNewIds(5_000));

    expect(result).toEqual(err({ code: "role_binding_not_owner" }));
    expect(await world.log()).toHaveLength(1);
  });

  it("refuses a person whose binding was unbound", async () => {
    await world.given(firstOwner(), bound("bea"), unbound("bea"));

    expect(await world.bind(bind("cal", BEA), noNewIds(5_000))).toEqual(err({ code: "role_binding_not_owner" }));
  });

  it("judges the caller first, so one who is not an owner learns nothing of who holds what", async () => {
    await world.given(firstOwner());

    const holder = await world.bind(bind("ada", BEA), noNewIds(5_000));
    const invalid = await world.bind(bind("", BEA, { commandId: command("invalid") }), noNewIds(5_000));

    expect([holder, invalid]).toEqual([
      err({ code: "role_binding_not_owner" }),
      err({ code: "role_binding_not_owner" }),
    ]);
  });

  it("refuses a person who holds the role already, appending nothing", async () => {
    await world.given(firstOwner(), bound("bea"));

    const self = await world.bind(bind("ada"), noNewIds(5_000));
    const other = await world.bind(bind("bea", ADA, { commandId: command("other") }), noNewIds(5_000));

    expect([self, other]).toEqual([
      err({ code: "role_binding_already_bound" }),
      err({ code: "role_binding_already_bound" }),
    ]);
    expect(await world.log()).toHaveLength(2);
  });

  it("binds a person whose id is the longest it accepts, and any text that is not an id", async () => {
    await world.given(firstOwner());
    const longest = "b".repeat(PERSON_ID_MAX_LENGTH);
    const email = "bea@example.org";

    await world.bind(bind(longest), noNewIds(5_000));
    await world.bind(bind(email, ADA, { commandId: command("email") }), noNewIds(5_000));

    expect((await world.loadRoleBindings(BUILD)).model.state).toEqual(owners("ada", longest, email));
  });

  it("refuses a person id that is empty, one longer than the longest, or not well-formed text, appending nothing", async () => {
    await world.given(firstOwner());
    const people = ["", "b".repeat(PERSON_ID_MAX_LENGTH + 1), "bea\uD800"];

    for (const [index, person] of people.entries()) {
      const result = await world.bind(bind(person, ADA, { commandId: command(`bind-${index}`) }), noNewIds(5_000));
      expect(result).toEqual(err({ code: "role_binding_person_invalid" }));
    }
    expect(await world.log()).toHaveLength(1);
  });

  it(`binds up to ${ROLE_BINDINGS_MAX} people in one topology, and refuses one more`, async () => {
    const others = Array.from({ length: ROLE_BINDINGS_MAX - 2 }, (_unused, index) => bound(`person-${index}`));
    await world.given(firstOwner(), ...others);

    const last = await world.bind(bind("last"), noNewIds(5_000));
    const past = await world.bind(bind("past", ADA, { commandId: command("past") }), noNewIds(6_000));

    expect(last.ok).toBe(true);
    expect(past).toEqual(err({ code: "role_binding_limit_reached" }));
    const { model } = await world.loadRoleBindings(BUILD);
    expect(model.state.status === "bound" && model.state.bindings).toHaveLength(ROLE_BINDINGS_MAX);
    expect(model.holds("past", "owner")).toBe(false);
  });

  it("tells a full topology's owner that a holder holds the role, rather than that the topology is full", async () => {
    const others = Array.from({ length: ROLE_BINDINGS_MAX - 1 }, (_unused, index) => bound(`person-${index}`));
    await world.given(firstOwner(), ...others);

    expect(await world.bind(bind("person-0"), noNewIds(5_000))).toEqual(err({ code: "role_binding_already_bound" }));
  });

  it("returns the first outcome when retried, binding no one twice", async () => {
    await world.given(firstOwner());
    const first = await world.bind(bind("bea"), noNewIds(5_000));

    const again = await world.bind(bind("bea"), noNewIds(6_000));

    expect(again).toEqual(first);
    expect(await world.log()).toHaveLength(2);
  });
});

describe("unbinding a person from a role", () => {
  it("unbinds them for an owner, asserted by the owner, who is recorded as having unbound them", async () => {
    await world.given(firstOwner(), bound("bea"));

    const result = await world.unbind(unbind("bea"), noNewIds(5_000));

    expect(result).toEqual({
      ok: true,
      value: [
        {
          type: "RoleUnbound",
          v: 2,
          stream: { kind: "role-bindings", id: "build" },
          streamVersion: 3,
          sequence: 3,
          assertedBy: { kind: "person", id: "ada" },
          occurredAt: 5_000,
          recordedAt: 5_000,
          commandId: "unbind",
          payload: { person: "bea", role: "owner", unboundBy: { kind: "person", id: "ada" } },
        },
      ],
    });
    expect((await world.loadRoleBindings(BUILD)).model.state).toEqual(owners("ada"));
  });

  it("lets an owner unbind the first owner, or themselves, while another owner remains", async () => {
    await world.given(firstOwner(), bound("bea"), bound("cal"));

    const first = await world.unbind(unbind("ada", BEA), noNewIds(5_000));
    const self = await world.unbind(unbind("bea", BEA, { commandId: command("self") }), noNewIds(6_000));

    expect([first.ok, self.ok]).toEqual([true, true]);
    expect((await world.loadRoleBindings(BUILD)).model.state).toEqual(owners("cal"));
  });

  it("refuses to unbind the last owner, appending nothing", async () => {
    await world.given(firstOwner(), bound("bea"), unbound("ada", BEA));

    const result = await world.unbind(unbind("bea", BEA), noNewIds(5_000));

    expect(result).toEqual(err({ code: "role_binding_last_owner" }));
    expect(await world.log()).toHaveLength(3);
  });

  it("refuses to unbind the last owner who can sign in, though owners who cannot remain, appending nothing", async () => {
    await world.given(firstOwner(), bound("bea"), bound("cal"));

    const self = await world.unbind(unbind("bea", BEA, { counting: ["bea"] }), noNewIds(5_000));
    const other = await world.unbind(
      unbind("ada", BEA, { commandId: command("other"), counting: ["ada"] }),
      noNewIds(5_000),
    );

    expect([self, other]).toEqual([err({ code: "role_binding_last_owner" }), err({ code: "role_binding_last_owner" })]);
    expect(await world.log()).toHaveLength(3);
  });

  it("unbinds while one other owner who can sign in remains, at the bound, whoever cannot", async () => {
    await world.given(firstOwner(), bound("bea"), bound("cal"));

    const removed = await world.unbind(unbind("ada", BEA, { counting: ["bea"] }), noNewIds(5_000));
    const self = await world.unbind(
      unbind("bea", BEA, { commandId: command("self"), counting: ["cal"] }),
      noNewIds(6_000),
    );

    expect([removed.ok, self.ok]).toEqual([true, true]);
    expect((await world.loadRoleBindings(BUILD)).model.state).toEqual(owners("cal"));
  });

  it("refuses a person who does not hold the role, appending nothing", async () => {
    await world.given(firstOwner(), bound("bea"), unbound("bea"));

    const never = await world.unbind(unbind("cal"), noNewIds(5_000));
    const before = await world.unbind(unbind("bea", ADA, { commandId: command("before") }), noNewIds(5_000));

    expect([never, before]).toEqual([err({ code: "role_binding_not_bound" }), err({ code: "role_binding_not_bound" })]);
    expect(await world.log()).toHaveLength(3);
  });

  it("refuses a person who is not an owner, appending nothing", async () => {
    await world.given(firstOwner(), bound("bea"));

    const result = await world.unbind(unbind("bea", CAL), noNewIds(5_000));

    expect(result).toEqual(err({ code: "role_binding_not_owner" }));
    expect(await world.log()).toHaveLength(2);
  });

  it("records only the unbinder's kind and id, whatever else the caller's object carries", async () => {
    await world.given(firstOwner(), bound("bea"));
    const unbinder = { kind: "person", id: "ada", signedInWith: "owner token" } as const;

    const result = await world.unbind(unbind("bea", unbinder), noNewIds(5_000));

    expect(result.ok && result.value.map((event) => [event.assertedBy, event.payload])).toEqual([
      [ADA, { person: "bea", role: "owner", unboundBy: ADA }],
    ]);
  });

  it("returns the first outcome when retried", async () => {
    await world.given(firstOwner(), bound("bea"));
    const first = await world.unbind(unbind("bea"), noNewIds(5_000));

    const again = await world.unbind(unbind("bea"), noNewIds(6_000));

    expect(again).toEqual(first);
    expect(await world.log()).toHaveLength(3);
  });
});

/** Events as the log would hold them, one stream from version 1, so the model can be folded without storage. */
function stored(events: readonly RoleBindingsEvent[]) {
  return events.map((event, index) =>
    parseEvent(RoleBindings, {
      ...event,
      streamVersion: index + 1,
      sequence: index + 1,
      recordedAt: made(instant(500)),
    }),
  );
}

describe("reassigning a lost owner's binding to the deployment's owner", () => {
  it.each<ReassignReason>(["removed", "unknown"])(
    "ends the binding and makes the deployment's owner an owner in one event, asserted by the control plane, for a reason %s",
    async (reason) => {
      await world.given(firstOwner(), bound("bea"));

      const result = await world.reassign(reassign("ada", ["ada", "bea"], { reason }), noNewIds(5_000));

      expect(
        result.ok && result.value.map(({ type, v, assertedBy, payload }) => ({ type, v, assertedBy, payload })),
      ).toEqual([
        {
          type: "RoleReassigned",
          v: 1,
          assertedBy: { kind: "control_plane" },
          payload: { role: "owner", from: "ada", to: OWNER, reason },
        },
      ]);
      const { model } = await world.loadRoleBindings(BUILD);
      // The binding made now goes last, as one RoleBound made now would.
      expect(model.state).toEqual(owners("bea", OWNER));
    },
  );

  it("takes over the topology's only owner, so it holds an owner before and after", async () => {
    await world.given(firstOwner());

    expect((await world.reassign(reassign("ada", ["ada"]), noNewIds(5_000))).ok).toBe(true);

    expect((await world.loadRoleBindings(BUILD)).model.state).toEqual(owners(OWNER));
  });

  it(`takes over in a topology that holds its ${ROLE_BINDINGS_MAX} bindings, which it keeps`, async () => {
    const others = Array.from({ length: ROLE_BINDINGS_MAX - 1 }, (_unused, index) => bound(`person-${index}`));
    await world.given(firstOwner(), ...others);
    const judged = ["ada", ...others.map((event) => event.payload.person)];

    expect((await world.reassign(reassign("ada", judged), noNewIds(5_000))).ok).toBe(true);

    const { model } = await world.loadRoleBindings(BUILD);
    expect(model.state.status === "bound" && model.state.bindings).toHaveLength(ROLE_BINDINGS_MAX);
    expect(model.holds("ada", "owner")).toBe(false);
    expect(model.holds(OWNER, "owner")).toBe(true);
  });

  it("refuses a person who does not hold the role, so a takeover run again after it was taken changes nothing", async () => {
    await world.given(firstOwner(), bound("bea"), reassigned("ada"));

    const again = await world.reassign(
      reassign("ada", ["bea", OWNER], { commandId: command("again") }),
      noNewIds(5_000),
    );
    const never = await world.reassign(
      reassign("cal", ["bea", OWNER], { commandId: command("never") }),
      noNewIds(6_000),
    );

    expect(again).toEqual(err({ code: "role_binding_not_bound" }));
    expect(never).toEqual(err({ code: "role_binding_not_bound" }));
    expect(await world.log()).toHaveLength(3);
  });

  it("refuses in a topology never applied, appending nothing", async () => {
    expect(await world.reassign(reassign("ada", []), noNewIds(5_000))).toEqual(err({ code: "role_binding_not_bound" }));
    expect(await world.log()).toHaveLength(0);
  });

  it("refuses when the deployment's owner holds the role already, who counts and leaves nothing to take over", async () => {
    await world.given(firstOwner(), bound(OWNER));

    expect(await world.reassign(reassign("ada", ["ada", OWNER]), noNewIds(5_000))).toEqual(
      err({ code: "role_binding_already_bound" }),
    );
    expect(await world.log()).toHaveLength(2);
  });

  it.each<{ readonly name: string; readonly judged: readonly string[] }>([
    { name: "an owner bound since", judged: ["ada"] },
    { name: "an owner unbound since", judged: ["ada", "bea", "cal"] },
    { name: "the same owners in another order", judged: ["bea", "ada"] },
  ])("refuses a takeover judged on owners other than those bound now, $name, appending nothing", async ({ judged }) => {
    await world.given(firstOwner(), bound("bea"));

    expect(await world.reassign(reassign("ada", judged), noNewIds(5_000))).toEqual(
      err({ code: "role_binding_owners_moved" }),
    );
    expect(await world.log()).toHaveLength(2);
  });

  it("refuses a deployment's owner whose id no binding accepts, and reassigns to one whose id is the longest it accepts", async () => {
    await world.given(firstOwner());
    const refused = ["", "o".repeat(PERSON_ID_MAX_LENGTH + 1), "owner\uD800"];

    for (const [index, to] of refused.entries()) {
      const result = await world.reassign(
        reassign("ada", ["ada"], { to, commandId: command(`to-${index}`) }),
        noNewIds(5_000),
      );
      expect(result).toEqual(err({ code: "role_binding_person_invalid" }));
    }
    expect(await world.log()).toHaveLength(1);
    const longest = "o".repeat(PERSON_ID_MAX_LENGTH);
    expect((await world.reassign(reassign("ada", ["ada"], { to: longest }), noNewIds(6_000))).ok).toBe(true);
  });

  it("returns the first outcome when retried, reassigning once", async () => {
    await world.given(firstOwner());
    const first = await world.reassign(reassign("ada", ["ada"]), noNewIds(5_000));

    const again = await world.reassign(reassign("ada", ["ada"]), noNewIds(6_000));

    expect(again).toEqual(first);
    expect(await world.log()).toHaveLength(2);
  });

  it("throws on its command id retried for another topology", async () => {
    await world.given(firstOwner());
    expect((await world.reassign(reassign("ada", ["ada"]), noNewIds(5_000))).ok).toBe(true);
    const other = made(topologyName("other"));

    await expect(world.reassign(reassign("ada", ["ada"], { topology: other }), noNewIds(6_000))).rejects.toThrow(
      /Command id reassign was handled by ReassignRole for another command/,
    );
  });
});

describe("deciding a binding", () => {
  it("throws when it would record an event its own schema refuses, such as a role no person holds", () => {
    const bindings = RoleBindings.fromEvents(stored([firstOwner()]));
    // A caller outside the compiler's reach could send any role at all.
    const role = JSON.parse('"operator"');

    expect(() => bindings.bind(bind("bea", ADA, { role }), at(5_000))).toThrow(
      /A role binding decided an event its own schema refuses/,
    );
  });
});

describe("one owner at least, after any sequence of commands", () => {
  // Commands from a few people, each binding or unbinding one of them, or the
  // control plane's takeover of one's binding for another, each decided by
  // the model (an unbind, with the people the host said can sign in) and
  // folded back in, refused or not. The decisions
  // are compared with what the rules say, from a plain list kept beside the
  // model; the folded state must equal that list, and hold an owner.
  const PEOPLE = ["ada", "bea", "cal", "dee"] as const;
  const step = fc.record({
    kind: fc.constantFrom("bind", "unbind", "reassign"),
    by: fc.constantFrom(...PEOPLE),
    person: fc.constantFrom(...PEOPLE),
    // Whom the host said can still sign in, for an unbind.
    counting: fc.subarray([...PEOPLE]),
    // Whether a takeover was judged on owners other than those bound.
    stale: fc.boolean(),
  });

  it("keeps an owner, decides as the rules say, and folds into what the events say", () => {
    fc.assert(
      fc.property(fc.array(step, { maxLength: 40 }), (steps) => {
        let events: readonly RoleBindingsEvent[] = [firstOwner()];
        let expected: readonly string[] = ["ada"];
        steps.forEach(({ kind, by, person, counting, stale }, index) => {
          const bindings = RoleBindings.fromEvents(stored(events));
          const actor: RoleBinder = { kind: "person", id: by };
          const commandId = command(`step-${index}`);
          const now = at(6_000 + index);
          // A takeover goes from `person` to `by`, and asks no one's authority.
          const decided =
            kind === "bind"
              ? bindings.bind(bind(person, actor, { commandId }), now)
              : kind === "unbind"
                ? bindings.unbind(unbind(person, actor, { commandId, counting }), now)
                : bindings.reassign(
                    reassign(person, stale ? [...expected, "eve"] : expected, { to: by, commandId }),
                    now,
                  );
          const holds = expected.includes(person);
          const rule =
            kind === "reassign"
              ? !holds
                ? "role_binding_not_bound"
                : expected.includes(by)
                  ? "role_binding_already_bound"
                  : stale
                    ? "role_binding_owners_moved"
                    : "accepted"
              : !expected.includes(by)
                ? "role_binding_not_owner"
                : kind === "bind"
                  ? holds
                    ? "role_binding_already_bound"
                    : "accepted"
                  : !holds
                    ? "role_binding_not_bound"
                    : !expected.some((each) => each !== person && counting.some((counted) => counted === each))
                      ? "role_binding_last_owner"
                      : "accepted";
          expect(decided.ok ? "accepted" : decided.error.code).toBe(rule);
          if (!decided.ok) return;
          events = [...events, ...decided.value];
          const without = expected.filter((each) => each !== person);
          expected = kind === "bind" ? [...expected, person] : kind === "unbind" ? without : [...without, by];
        });
        const { state } = RoleBindings.fromEvents(stored(events));

        expect(state).toEqual(owners(...expected));
        expect(state.status === "bound" && state.bindings.length).toBeGreaterThan(0);
      }),
    );
  });
});

describe("replaying a topology's role bindings", () => {
  it("throws on a RoleBound for a person who holds the role", () => {
    expect(() => RoleBindings.fromEvents(stored([firstOwner(), bound("ada")]))).toThrow(
      /RoleBound binds owner to a person who holds it, in role-bindings\/build at stream version 2/,
    );
  });

  it("throws on a RoleUnbound for a person who does not hold the role", () => {
    expect(() => RoleBindings.fromEvents(stored([firstOwner(), unbound("bea")]))).toThrow(
      /RoleUnbound unbinds owner from a person who lacks it, in role-bindings\/build at stream version 2/,
    );
  });

  it("throws on a RoleUnbound that leaves no owner", () => {
    expect(() => RoleBindings.fromEvents(stored([firstOwner(), unbound("ada")]))).toThrow(
      /RoleUnbound leaves the topology with no owner, in role-bindings\/build at stream version 2/,
    );
  });

  it("throws on a RoleReassigned from a person who does not hold the role", () => {
    expect(() => RoleBindings.fromEvents(stored([firstOwner(), reassigned("bea")]))).toThrow(
      /RoleReassigned takes owner from a person who lacks it, in role-bindings\/build at stream version 2/,
    );
  });

  it("throws on a RoleReassigned to a person who holds the role", () => {
    expect(() => RoleBindings.fromEvents(stored([firstOwner(), bound("bea"), reassigned("ada", "bea")]))).toThrow(
      /RoleReassigned gives owner to a person who holds it, in role-bindings\/build at stream version 3/,
    );
  });

  it(`throws on a RoleBound past ${ROLE_BINDINGS_MAX} bindings, and folds one at it`, () => {
    const others = Array.from({ length: ROLE_BINDINGS_MAX - 1 }, (_unused, index) => bound(`person-${index}`));

    const full = RoleBindings.fromEvents(stored([firstOwner(), ...others]));

    expect(full.state.status === "bound" && full.state.bindings).toHaveLength(ROLE_BINDINGS_MAX);
    expect(() => RoleBindings.fromEvents(stored([firstOwner(), ...others, bound("past")]))).toThrow(
      /RoleBound would make more than 100 bindings, in role-bindings\/build at stream version 101/,
    );
  });

  it("throws on an event its schema refuses: an unknown key, role, binder or reason, a person id no binding accepts, an unknown version", async () => {
    const first = firstOwner();
    const later = unbound("bea");
    const refused = [
      { ...first, payload: { ...first.payload, since: 5 } },
      { ...first, payload: { ...first.payload, role: "admin" } },
      { ...first, payload: { ...first.payload, person: "" } },
      { ...first, payload: { ...first.payload, person: "a".repeat(PERSON_ID_MAX_LENGTH + 1) } },
      { ...first, payload: { ...first.payload, boundBy: { kind: "none" } } },
      { ...first, payload: { ...first.payload, boundBy: { kind: "person", id: "" } } },
      { ...first, payload: { ...first.payload, boundBy: { ...ADA, via: "token" } } },
      { ...first, v: 2, payload: { ...first.payload, role: "operator" } },
      { ...first, v: 2, payload: { ...first.payload, extra: true } },
      { ...first, v: 3 },
    ];
    const refusedLater = [
      { ...later, payload: { ...later.payload, unboundBy: { kind: "control_plane" } } },
      { ...later, payload: { ...later.payload, boundBy: ADA } },
      { ...later, payload: { ...later.payload, role: "admin" } },
      { ...later, v: 2, payload: { ...later.payload, role: "operator" } },
      { ...later, v: 2, payload: { ...later.payload, extra: true } },
      { ...later, v: 3 },
    ];
    const takeover = reassigned("ada");
    const refusedTakeover = [
      { ...takeover, payload: { ...takeover.payload, reason: "left" } },
      { ...takeover, payload: { ...takeover.payload, lost: "removed" } },
      { ...takeover, payload: { ...takeover.payload, to: "" } },
      { ...takeover, payload: { ...takeover.payload, from: "a".repeat(PERSON_ID_MAX_LENGTH + 1) } },
      { ...takeover, payload: { ...takeover.payload, role: "admin" } },
      { ...takeover, v: 2 },
    ];
    for (const raw of refused) {
      const each = topologyWorld();
      try {
        await each.given(raw);
        await expect(each.loadRoleBindings(BUILD)).rejects.toThrow(
          /Event RoleBound v[123] in role-bindings\/build at stream version 1 does not parse/,
        );
      } finally {
        each.dispose();
      }
    }
    for (const raw of refusedLater) {
      const each = topologyWorld();
      try {
        await each.given(firstOwner(), bound("bea"), raw);
        await expect(each.loadRoleBindings(BUILD)).rejects.toThrow(
          /Event RoleUnbound v[123] in role-bindings\/build at stream version 3 does not parse/,
        );
      } finally {
        each.dispose();
      }
    }
    for (const raw of refusedTakeover) {
      const each = topologyWorld();
      try {
        await each.given(firstOwner(), raw);
        await expect(each.loadRoleBindings(BUILD)).rejects.toThrow(
          /Event RoleReassigned v[12] in role-bindings\/build at stream version 2 does not parse/,
        );
      } finally {
        each.dispose();
      }
    }
  });
});

describe("reading both versions and writing version 2 bindings (#553)", () => {
  function admin(person: string) {
    const event = bound(person, ADA, `admin-${person}`);
    return { ...event, v: 2, payload: { ...event.payload, role: "admin" } } as const;
  }

  it("keeps both roles in binding order and removes only the named role", async () => {
    await world.given(firstOwner(), admin("bea"), admin("ada"), bound("bea"), admin("cal"));
    const { model } = await world.loadRoleBindings(BUILD);
    expect(model.rolesOf("ada")).toEqual(["owner", "admin"]);
    expect(model.rolesOf("bea")).toEqual(["admin", "owner"]);
    expect(model.rolesForSend("ada")).toEqual(["owner"]);
    expect(model.rolesForSend("bea")).toEqual(["owner"]);
    expect(model.rolesForSend("cal")).toEqual([]);
    expect(model.holdersOf("owner")).toEqual(["ada", "bea"]);
    expect(model.holdersOf("admin")).toEqual(["bea", "ada", "cal"]);
    expect(model.holds("cal", "owner")).toBe(false);
    expect(model.holds("cal", "admin")).toBe(true);

    const remove = unbound("ada");
    await world.given({ ...remove, v: 2, payload: { ...remove.payload, role: "admin" } }, unbound("bea"));
    const after = (await world.loadRoleBindings(BUILD)).model;
    expect(after.rolesOf("ada")).toEqual(["owner"]);
    expect(after.rolesOf("bea")).toEqual(["admin"]);
    expect(after.holdersOf("admin")).toEqual(["bea", "cal"]);
  });

  it("does not count an admin as an owner by decision or on replay", async () => {
    await world.given(firstOwner(), admin("bea"));
    expect(await world.bind(bind("cal", BEA), noNewIds(5000))).toEqual(err({ code: "role_binding_not_owner" }));
    expect(await world.unbind(unbind("ada"), noNewIds(6000))).toEqual(err({ code: "role_binding_last_owner" }));
    await world.given(unbound("ada"));
    await expect(world.loadRoleBindings(BUILD)).rejects.toThrow(/leaves the topology with no owner/);
  });

  it("can still bind and unbind an admin as an owner at version 2", async () => {
    await world.given(firstOwner(), admin("bea"));
    const added = await world.bind(bind("bea"), noNewIds(5000));
    const removed = await world.unbind(unbind("bea"), noNewIds(6000));
    expect(added.ok && added.value).toMatchObject([{ type: "RoleBound", v: 2, payload: { role: "owner" } }]);
    expect(removed.ok && removed.value).toMatchObject([{ type: "RoleUnbound", v: 2, payload: { role: "owner" } }]);
    expect((await world.loadRoleBindings(BUILD)).model.rolesOf("bea")).toEqual(["admin"]);
  });

  it("moves only the owner binding in a takeover, even if both people are admins", async () => {
    await world.given(firstOwner(), admin("ada"), admin(OWNER));
    const moved = await world.reassign(reassign("ada", ["ada"]), noNewIds(5000));
    expect(moved.ok && moved.value).toMatchObject([{ type: "RoleReassigned", v: 1 }]);
    const { model } = await world.loadRoleBindings(BUILD);
    expect(model.rolesOf("ada")).toEqual(["admin"]);
    expect(model.rolesOf(OWNER)).toEqual(["admin", "owner"]);
  });
});

describe("an owner alone binds and unbinds either role (#553)", () => {
  it.each(["owner", "admin"] as const)(
    "lets an owner grant and remove %s, but neither an admin nor a stranger",
    async (role) => {
      await world.given(firstOwner());
      const grant = await world.bind(bind("bea", ADA, { role: "admin", commandId: command("admin") }), noNewIds(5000));
      expect(grant.ok && grant.value).toMatchObject([
        { type: "RoleBound", v: 2, payload: { person: "bea", role: "admin" } },
      ]);
      for (const actor of [BEA, CAL]) {
        const refused = await world.bind(
          bind("dan", actor, { role, commandId: command(`bind-${actor.id}`) }),
          noNewIds(6000),
        );
        expect(refused).toEqual(err({ code: "role_binding_not_owner" }));
      }
      const added = await world.bind(bind("dan", ADA, { role }), noNewIds(7000));
      expect(added.ok && added.value).toMatchObject([{ type: "RoleBound", v: 2, payload: { role } }]);
      for (const actor of [BEA, CAL]) {
        const refused = await world.unbind(
          unbind("dan", actor, { role, commandId: command(`unbind-${actor.id}`) }),
          noNewIds(8000),
        );
        expect(refused).toEqual(err({ code: "role_binding_not_owner" }));
      }
      const removed = await world.unbind(
        unbind("dan", ADA, { role, counting: role === "owner" ? ["ada"] : [] }),
        noNewIds(9000),
      );
      expect(removed.ok && removed.value).toMatchObject([{ type: "RoleUnbound", v: 2, payload: { role } }]);
      expect((await world.loadRoleBindings(BUILD)).model.rolesOf("dan")).toEqual([]);
    },
  );

  it("removing one's own admin role does not excuse a retry after losing ownership", async () => {
    await world.given(firstOwner(), bound("bea"));
    expect((await world.bind(bind("ada", ADA, { role: "admin" }), noNewIds(5000))).ok).toBe(true);
    const remove = unbind("ada", ADA, { role: "admin", counting: [] });
    expect((await world.unbind(remove, noNewIds(6000))).ok).toBe(true);
    expect((await world.unbind(unbind("ada", BEA, { commandId: command("lose") }), noNewIds(7000))).ok).toBe(true);
    expect(await world.unbind(remove, noNewIds(8000))).toEqual(err({ code: "role_binding_not_owner" }));
  });
});
