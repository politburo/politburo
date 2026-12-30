import { z } from "zod";
import type { NewEvent, StoredEvent, StreamRef } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { Command } from "../handler/handler.ts";
import { type Caller, isPersonId, type RecordedPerson } from "../identity/identity.ts";
import type { EventBody } from "../model/model.ts";
import { type DomainError, err, ok, type Result } from "../result/result.ts";
import type { TopologyName } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import {
  type RoleBoundV1,
  type RoleUnboundV1,
  upcastRoleBoundV1,
  upcastRoleUnboundV1,
} from "./role-bindings-upcasters.ts";

// Which people hold which roles in one topology, in a stream of its own whose
// id is the topology's name. The first apply of the topology binds the person
// who applied it as its first owner, through a policy; from then on an owner
// binds and unbinds people, and the topology always keeps one owner at least.
// When an owner no longer counts, because the person was removed or the id is
// one nobody has, the control plane reassigns that owner's binding to the
// deployment's owner in one event, so the count of bindings never rises.
// A person is named by the id of the workspace user they sign in as, which
// need not fit the id syntax, so it is in the payload and never in a stream id.

/** Roles an owner can bind in the core. HTTP requests still take only owners (#553). */
export type PersonRole = "owner" | "admin";

/** A person the host identified, acting on a topology's bindings. */
export type RoleBinder = Extract<Caller, { readonly kind: "person" }>;

/** One role one person holds. */
export type RoleBinding = { readonly person: string; readonly role: PersonRole };

/** The most bindings one topology holds, counting each role of each person once. */
export const ROLE_BINDINGS_MAX = 100;

export type RoleBoundPayload = RoleBinding & {
  /** The person who bound the role, or the control plane for the first owner, whom the first apply binds. */
  readonly boundBy: { readonly kind: "control_plane" } | RecordedPerson;
};

type RoleBoundV2 = NewEvent<"RoleBound", 2, RoleBoundPayload>;

/**
 * Asserted by whoever bound the role: the person who did, recording their
 * act, or the control plane for the first owner, which is its own decision.
 */
export type RoleBound = RoleBoundV1 | RoleBoundV2;

export type RoleUnboundPayload = RoleBinding & {
  /** The person who unbound the role. */
  readonly unboundBy: RecordedPerson;
};

type RoleUnboundV2 = NewEvent<"RoleUnbound", 2, RoleUnboundPayload>;

/** Asserted by the person who unbound the role, recording their act. */
export type RoleUnbound = RoleUnboundV1 | RoleUnboundV2;

/**
 * Why the owner whose binding a reassignment ends no longer counts: the
 * person was removed from the deployment, or the id is one the deployment's
 * directory does not hold. Decided by whoever issued the command, which asked
 * identity, so replay never asks it again.
 */
export type ReassignReason = "removed" | "unknown";

export type RoleReassignedPayload = {
  readonly role: "owner";
  /** The person whose binding ends. */
  readonly from: string;
  /** The person bound in their place: the deployment's owner. */
  readonly to: string;
  readonly reason: ReassignReason;
};

/**
 * Asserted by the control plane, its own decision: one binding ends and
 * another is made in its place, so the count of bindings never rises and the
 * topology holds an owner before and after.
 */
export type RoleReassigned = NewEvent<"RoleReassigned", 1, RoleReassignedPayload>;
export type RoleBindingsEvent = RoleBound | RoleUnbound | RoleReassigned;

type CurrentEvent = RoleBoundV2 | RoleUnboundV2 | RoleReassigned;

const storedPerson = z.string().refine(isPersonId, "not a person's id");
/** The owner-only schema shared by released events and requests. */
export const storedPersonRole: z.ZodType<"owner"> = z.literal("owner");
/** For event versions that admit admins, stored rows and stored refusals. Requests still take only owners. */
export const storedPersonRoleWithAdmin: z.ZodType<PersonRole> = z.enum(["owner", "admin"]);
const storedBinder = z.strictObject({ kind: z.literal("person"), id: storedPerson });

const boundV1 = z.strictObject({
  person: storedPerson,
  role: storedPersonRole,
  boundBy: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("control_plane") }), storedBinder]),
});
const unboundV1 = z.strictObject({ person: storedPerson, role: storedPersonRole, unboundBy: storedBinder });

const roleBindingsEvents = z.discriminatedUnion("type", [
  z.discriminatedUnion("v", [
    z
      .strictObject({ type: z.literal("RoleBound"), v: z.literal(1), payload: boundV1 })
      .transform((body) => ({ type: body.type, v: 2 as const, payload: upcastRoleBoundV1(body.payload) })),
    z.strictObject({
      type: z.literal("RoleBound"),
      v: z.literal(2),
      payload: boundV1.extend({ role: storedPersonRoleWithAdmin }),
    }),
  ]),
  z.discriminatedUnion("v", [
    z
      .strictObject({ type: z.literal("RoleUnbound"), v: z.literal(1), payload: unboundV1 })
      .transform((body) => ({ type: body.type, v: 2 as const, payload: upcastRoleUnboundV1(body.payload) })),
    z.strictObject({
      type: z.literal("RoleUnbound"),
      v: z.literal(2),
      payload: unboundV1.extend({ role: storedPersonRoleWithAdmin }),
    }),
  ]),
  z.strictObject({
    type: z.literal("RoleReassigned"),
    v: z.literal(1),
    payload: z.strictObject({
      role: storedPersonRole,
      from: storedPerson,
      to: storedPerson,
      reason: z.enum(["removed", "unknown"]),
    }),
  }),
]);

/**
 * Each status carries only what exists in it: a topology never applied has
 * no bindings, and one whose first owner is bound holds one owner at least,
 * in the order the bindings were made.
 */
export type RoleBindingsState =
  | { readonly status: "absent" }
  | { readonly status: "bound"; readonly bindings: readonly RoleBinding[] };

export type RoleBindingsError =
  /** The person acting is not an owner of the topology, or the topology has no bindings at all. */
  | { readonly code: "role_binding_not_owner" }
  /** The person named is not a person's id: see {@link isPersonId}, which bounds its length. */
  | { readonly code: "role_binding_person_invalid" }
  /** The person already holds the role, so binding it again would change nothing. */
  | { readonly code: "role_binding_already_bound" }
  /** The person does not hold the role, so unbinding it would change nothing. */
  | { readonly code: "role_binding_not_bound" }
  /** The topology holds {@link ROLE_BINDINGS_MAX} bindings already. */
  | { readonly code: "role_binding_limit_reached" }
  /** The person is the topology's only owner, and a topology always keeps one. */
  | { readonly code: "role_binding_last_owner" };

export const roleBindingsError: z.ZodType<RoleBindingsError> = z.discriminatedUnion("code", [
  z.strictObject({ code: z.literal("role_binding_not_owner") }),
  z.strictObject({ code: z.literal("role_binding_person_invalid") }),
  z.strictObject({ code: z.literal("role_binding_already_bound") }),
  z.strictObject({ code: z.literal("role_binding_not_bound") }),
  z.strictObject({ code: z.literal("role_binding_limit_reached") }),
  z.strictObject({ code: z.literal("role_binding_last_owner") }),
]);

/**
 * Why a binding cannot be reassigned. `role_binding_owners_moved` is a
 * takeover's alone, which no route makes, so it reaches no caller: the owners
 * bound now are not the ones the takeover was judged on, since a binding or
 * an unbind came while the host was asked about them.
 */
export type ReassignError =
  | Extract<
      RoleBindingsError,
      { readonly code: "role_binding_person_invalid" | "role_binding_not_bound" | "role_binding_already_bound" }
    >
  | { readonly code: "role_binding_owners_moved" };

export const reassignError: z.ZodType<ReassignError> = z.discriminatedUnion("code", [
  z.strictObject({ code: z.literal("role_binding_person_invalid") }),
  z.strictObject({ code: z.literal("role_binding_not_bound") }),
  z.strictObject({ code: z.literal("role_binding_already_bound") }),
  z.strictObject({ code: z.literal("role_binding_owners_moved") }),
]);

/** Why the first owner cannot be bound: the stream is open already. Only a policy binds the first owner, so this is a bug where it is seen. */
export type FirstOwnerError = { readonly code: "role_binding_already_opened" };

/** Bind `person` to `role` in `topology`. `boundBy` is the person acting, whom the host identified. */
export type BindRole = Command & {
  readonly topology: TopologyName;
  readonly person: string;
  readonly role: PersonRole;
  readonly boundBy: RoleBinder;
};

/**
 * Unbind `person` from `role` in `topology`. `unboundBy` is the person
 * acting, whom the host identified. `counting` names the owners the host
 * said can still sign in, asked before the command: a fact of the call, which
 * no event records, so an owner bound since, whom nobody asked, does not
 * count, and the unbind is refused rather than allowed on a guess.
 */
export type UnbindRole = Command & {
  readonly topology: TopologyName;
  readonly person: string;
  readonly role: PersonRole;
  readonly unboundBy: RoleBinder;
  readonly counting: readonly string[];
};

/** Bind the person who first applied `topology` as its first owner. Issued by the topology's policy, never by a caller. */
export type BindFirstOwner = Command & { readonly topology: TopologyName; readonly person: string };

/**
 * Reassign `from`'s `role` in `topology` to `to`, the deployment's owner, for
 * `reason`. Issued by the control plane once it judged that `from` no
 * longer counts and no other owner who counts remains, never by a caller: the
 * model holds no fact of who counts, so it trusts that judgement, but only
 * for `judged`, the holders of the role it was made on, in the order bound.
 */
export type ReassignRole = Command & {
  readonly topology: TopologyName;
  readonly role: "owner";
  readonly from: string;
  readonly to: string;
  readonly reason: ReassignReason;
  readonly judged: readonly string[];
};

type Decision<E extends DomainError> = Result<readonly CurrentEvent[], E>;

export class RoleBindings {
  static readonly streamKind: string = "role-bindings";
  static readonly events: z.ZodType<EventBody<CurrentEvent>> = roleBindingsEvents;

  readonly state: RoleBindingsState;

  /** The first admin changes the charter even if the last admin is later unbound. */
  readonly firstAdminSequence: number | undefined;

  private constructor(state: RoleBindingsState, firstAdminSequence?: number) {
    this.firstAdminSequence = firstAdminSequence;
    this.state = state;
  }

  static stream(topology: TopologyName): StreamRef {
    return { kind: RoleBindings.streamKind, id: topology };
  }

  static fromEvents(events: readonly StoredEvent<CurrentEvent>[]): RoleBindings {
    return events.reduce((bindings, event) => bindings.#evolve(event), new RoleBindings({ status: "absent" }));
  }

  /** Whether a charter at this place in the workspace log names admins. */
  namesAdminsAt(sequence: number): boolean {
    return this.firstAdminSequence !== undefined && this.firstAdminSequence < sequence;
  }

  /** Whether `person` holds `role` in this topology. */
  holds(person: string, role: PersonRole): boolean {
    switch (this.state.status) {
      case "absent":
        return false;
      case "bound":
        return this.state.bindings.some((binding) => binding.person === person && binding.role === role);
      default:
        return unreachable(this.state);
    }
  }

  /** May run this topology, including issuing and revoking invites.
   * Changing its person bindings still requires an owner. */
  mayManage(person: string): boolean {
    return this.holds(person, "owner") || this.holds(person, "admin");
  }

  /** The roles `person` holds in this topology, in the order they were bound: none for a person who holds none. */
  rolesOf(person: string): readonly PersonRole[] {
    return this.#bindings()
      .filter((binding) => binding.person === person)
      .map((binding) => binding.role);
  }

  /** A rollback can see admin bindings before a message can record that role (#557). */
  rolesForSend(person: string): readonly PersonRole[] {
    return this.rolesOf(person).filter((role) => role === "owner");
  }

  /** The people who hold `role` in this topology, in the order they were bound. */
  holdersOf(role: PersonRole): readonly string[] {
    return this.#bindings()
      .filter((binding) => binding.role === role)
      .map((binding) => binding.person);
  }

  /** Bind the person who first applied the topology as its first owner, asserted by the control plane. */
  bindFirstOwner(command: BindFirstOwner, context: CallContext): Decision<FirstOwnerError> {
    switch (this.state.status) {
      case "absent":
        break;
      case "bound":
        return err({ code: "role_binding_already_opened" });
      default:
        return unreachable(this.state);
    }
    const payload: RoleBoundPayload = { person: command.person, role: "owner", boundBy: { kind: "control_plane" } };
    return ok([
      readBack(RoleBindings.events, {
        type: "RoleBound",
        v: 2,
        stream: RoleBindings.stream(command.topology),
        assertedBy: { kind: "control_plane" },
        occurredAt: context.now,
        commandId: command.commandId,
        payload,
      }),
    ]);
  }

  /**
   * Bind a person to a role, for an owner of this topology. The caller's
   * standing is judged first, so a person who is not an owner learns nothing
   * of who holds what.
   */
  bind(command: BindRole, context: CallContext): Decision<RoleBindingsError> {
    const bindings = this.#ownedBy(command.boundBy);
    if (!bindings.ok) return bindings;
    if (!isPersonId(command.person)) return err({ code: "role_binding_person_invalid" });
    if (this.holds(command.person, command.role)) return err({ code: "role_binding_already_bound" });
    if (bindings.value.length >= ROLE_BINDINGS_MAX) return err({ code: "role_binding_limit_reached" });
    // Copied field by field: the event's schema is strict, and a key the
    // caller's object happened to carry would make the stream unloadable.
    const boundBy: RecordedPerson = { kind: "person", id: command.boundBy.id };
    const payload: RoleBoundPayload = { person: command.person, role: command.role, boundBy };
    return ok([
      readBack(RoleBindings.events, {
        type: "RoleBound",
        v: 2,
        stream: RoleBindings.stream(command.topology),
        assertedBy: boundBy,
        occurredAt: context.now,
        commandId: command.commandId,
        payload,
      }),
    ]);
  }

  /**
   * Unbind a person from a role, for an owner of this topology, keeping one
   * owner at least who can still sign in. For an owner binding this requires
   * an owner in `counting` other than the person unbound.
   */
  unbind(command: UnbindRole, context: CallContext): Decision<RoleBindingsError> {
    const bindings = this.#ownedBy(command.unboundBy);
    if (!bindings.ok) return bindings;
    if (!this.holds(command.person, command.role)) return err({ code: "role_binding_not_bound" });
    if (command.role === "owner" && !othersCount(bindings.value, command)) {
      return err({ code: "role_binding_last_owner" });
    }
    const unboundBy: RecordedPerson = { kind: "person", id: command.unboundBy.id };
    const payload: RoleUnboundPayload = { person: command.person, role: command.role, unboundBy };
    return ok([
      readBack(RoleBindings.events, {
        type: "RoleUnbound",
        v: 2,
        stream: RoleBindings.stream(command.topology),
        assertedBy: unboundBy,
        occurredAt: context.now,
        commandId: command.commandId,
        payload,
      }),
    ]);
  }

  /**
   * End `from`'s binding and bind `to` in its place, in one event the control
   * plane asserts. A topology at its most bindings takes it too, since the
   * count does not rise. A `from` who no longer holds the role is refused, so
   * a takeover run again after being cut off changes nothing; so is a `to` who
   * holds it already, who counts and leaves nothing to take over. Holders
   * other than those judged are refused too: the judgement is made outside
   * this transaction, asking the host about each, and one bound meanwhile,
   * who may sign in, was never asked (CodeRabbit's review of PR #478).
   */
  reassign(command: ReassignRole, context: CallContext): Decision<ReassignError> {
    if (!isPersonId(command.to)) return err({ code: "role_binding_person_invalid" });
    if (!this.holds(command.from, command.role)) return err({ code: "role_binding_not_bound" });
    if (this.holds(command.to, command.role)) return err({ code: "role_binding_already_bound" });
    const holders = this.holdersOf(command.role);
    if (holders.length !== command.judged.length || holders.some((holder, index) => holder !== command.judged[index])) {
      return err({ code: "role_binding_owners_moved" });
    }
    const payload: RoleReassignedPayload = {
      role: command.role,
      from: command.from,
      to: command.to,
      reason: command.reason,
    };
    return ok([
      readBack(RoleBindings.events, {
        type: "RoleReassigned",
        v: 1,
        stream: RoleBindings.stream(command.topology),
        assertedBy: { kind: "control_plane" },
        occurredAt: context.now,
        commandId: command.commandId,
        payload,
      }),
    ]);
  }

  #bindings(): readonly RoleBinding[] {
    switch (this.state.status) {
      case "absent":
        return [];
      case "bound":
        return this.state.bindings;
      default:
        return unreachable(this.state);
    }
  }

  /** The bindings, when `person` is an owner of this topology. */
  #ownedBy(person: RoleBinder): Result<readonly RoleBinding[], RoleBindingsError> {
    switch (this.state.status) {
      case "absent":
        return err({ code: "role_binding_not_owner" });
      case "bound":
        return this.holds(person.id, "owner") ? ok(this.state.bindings) : err({ code: "role_binding_not_owner" });
      default:
        return unreachable(this.state);
    }
  }

  // Never refuses an event: the decisions above already did. An event that
  // cannot follow the state is a bug or corruption, so it throws.
  #evolve(event: StoredEvent<CurrentEvent>): RoleBindings {
    const at = `in role-bindings/${event.stream.id} at stream version ${event.streamVersion}`;
    const before = this.state.status === "bound" ? this.state.bindings : [];
    let after: readonly RoleBinding[];
    switch (event.type) {
      case "RoleBound": {
        const { person, role } = event.payload;
        if (this.holds(person, role)) throw new Error(`RoleBound binds ${role} to a person who holds it, ${at}`);
        if (before.length >= ROLE_BINDINGS_MAX) {
          throw new Error(`RoleBound would make more than ${ROLE_BINDINGS_MAX} bindings, ${at}`);
        }
        after = [...before, { person, role }];
        break;
      }
      case "RoleUnbound": {
        const { person, role } = event.payload;
        if (!this.holds(person, role)) throw new Error(`RoleUnbound unbinds ${role} from a person who lacks it, ${at}`);
        after = before.filter((binding) => binding.person !== person || binding.role !== role);
        break;
      }
      case "RoleReassigned": {
        const { role, from, to } = event.payload;
        if (!this.holds(from, role)) throw new Error(`RoleReassigned takes ${role} from a person who lacks it, ${at}`);
        if (this.holds(to, role)) throw new Error(`RoleReassigned gives ${role} to a person who holds it, ${at}`);
        // The new binding is made now, so it goes last, as a binding made now
        // by RoleBound would.
        after = [...before.filter((binding) => binding.person !== from || binding.role !== role), { person: to, role }];
        break;
      }
      default:
        return unreachable(event);
    }
    if (owners(after) === 0) throw new Error(`${event.type} leaves the topology with no owner, ${at}`);
    const first =
      this.firstAdminSequence ??
      (event.type === "RoleBound" && event.payload.role === "admin" ? event.sequence : undefined);
    return new RoleBindings({ status: "bound", bindings: after }, first);
  }
}

// Whether an owner other than the one unbound remains who can still sign in.
function othersCount(bindings: readonly RoleBinding[], command: UnbindRole): boolean {
  return bindings.some(
    (binding) =>
      binding.role === "owner" && binding.person !== command.person && command.counting.includes(binding.person),
  );
}

function owners(bindings: readonly RoleBinding[]): number {
  return bindings.filter((binding) => binding.role === "owner").length;
}

/**
 * The event, once read back as a load will read it, so an event the model
 * could not load is never appended: that would make every later load of the
 * stream throw.
 */
function readBack(events: z.ZodType<EventBody<CurrentEvent>>, event: CurrentEvent): CurrentEvent {
  const parsed = events.safeParse({ type: event.type, v: event.v, payload: event.payload });
  if (!parsed.success) {
    throw new Error(`A role binding decided an event its own schema refuses:\n${z.prettifyError(parsed.error)}`);
  }
  return event;
}
