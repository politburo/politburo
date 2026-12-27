import type { Host } from "../host/host.ts";
import { load } from "../model/model.ts";
import type { TopologyName } from "../topology-document/topology-names.ts";
import { RoleBindings } from "./role-bindings.ts";

/**
 * The owners of `topology`, other than `person`, whom the host says can
 * still sign in, for an unbind of `person`'s owner's role by `unboundBy`
 * (#462 part 4). It asks the host about each in the order they were bound
 * and stops at the first who signs in, since one is all the decision needs,
 * so a topology with several owners costs the host one question as a rule.
 * It asks nothing where the decision would refuse before it counts: a caller
 * who is not an owner, or a person who holds no owner's role, so a caller who
 * may not unbind learns nothing and costs the host nothing. The model is read
 * before the command's own transaction, so the decision judges again from
 * its own state; an owner bound in between is not named, and does not count.
 * Throws where the host cannot tell, as its identity says.
 */
export async function countingOwners(
  host: Pick<Host, "storage" | "identity">,
  given: { readonly topology: TopologyName; readonly person: string; readonly unboundBy: string },
): Promise<readonly string[]> {
  const { topology, person, unboundBy } = given;
  const { model } = await host.storage.transaction((tx) => load(tx, RoleBindings, topology));
  const owners = model.holdersOf("owner");
  if (!owners.includes(unboundBy) || !owners.includes(person)) return [];
  for (const owner of owners) {
    if (owner !== person && (await host.identity.canSignIn(owner)) === "signs_in") return [owner];
  }
  return [];
}
