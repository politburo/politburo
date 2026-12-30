import type { DeliveryRecipient, RecordedAddressee } from "../message-party/message-party.ts";
import type { PersonRole, RoleBindings } from "../role-bindings/role-bindings.ts";

type People = Extract<RecordedAddressee, { kind: "people" }>;
type Person = Extract<DeliveryRecipient, { kind: "person" }>;

/** Count both roles even when the same people hold them. Deliver to each person once, owner first. */
export function people(
  bindings: RoleBindings,
): { readonly to: People; readonly recipients: readonly Person[] } | undefined {
  const owners = new Set(bindings.holdersOf("owner"));
  const admins = bindings.holdersOf("admin");
  if (owners.size === 0 && admins.length === 0) return undefined;
  return {
    to: { kind: "people", roles: owners.size === 0 ? ["admin"] : admins.length === 0 ? ["owner"] : ["owner", "admin"] },
    recipients: [
      ...Array.from(owners, (person): Person => ({ kind: "person", person, role: "owner" })),
      ...admins
        .filter((person) => !owners.has(person))
        .map((person): Person => ({ kind: "person", person, role: "admin" })),
    ],
  };
}

/** Check the decision against the bindings before append. A dual holder's delivery alone cannot prove both counts. */
export function checkPeople(
  bindings: RoleBindings,
  address: People | Extract<RecordedAddressee, { kind: "person_role" }>,
  deliveries: readonly { readonly recipient: DeliveryRecipient }[],
): void {
  const expected = new Map<string, PersonRole>();
  for (const role of ["owner", "admin"] as const) {
    if (address.kind === "person_role" && address.role !== role) continue;
    const holders = bindings.holdersOf(role);
    const held = holders.length > 0;
    if (address.kind === "people" ? address.roles.some((recorded) => recorded === role) !== held : !held) {
      throw new Error("People address disagrees with the roles held at send time");
    }
    for (const person of holders) if (!expected.has(person)) expected.set(person, role);
  }
  for (const { recipient } of deliveries) {
    if (recipient.kind !== "person" || expected.get(recipient.person) !== recipient.role) {
      throw new Error("Unexpected delivery for a people address");
    }
    expected.delete(recipient.person);
  }
  if (expected.size > 0) throw new Error("Missing delivery for a people address");
}
