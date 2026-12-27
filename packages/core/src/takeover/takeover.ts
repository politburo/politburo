import { commandId } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import { handle } from "../handler/handler.ts";
import type { Host } from "../host/host.ts";
import type { PersonSignIn } from "../identity/identity.ts";
import { load } from "../model/model.ts";
import { type ReassignReason, RoleBindings } from "../role-bindings/role-bindings.ts";
import { reassignRole } from "../role-bindings/role-bindings-handlers.ts";
import { sha256Hex } from "../sha256-hex/sha256-hex.ts";
import { type TopologyName, topologyName } from "../topology-document/topology-names.ts";

/** A topology whose owners none can sign in, and whose binding the deployment's owner takes. */
export type TakeOver = {
  readonly topology: TopologyName;
  /** The owner whose binding ends: the first bound of those who cannot sign in. */
  readonly from: string;
  readonly reason: ReassignReason;
};

const REASONS: Readonly<Record<Exclude<PersonSignIn, "signs_in">, ReassignReason>> = {
  removed: "removed",
  never_held: "unknown",
};

/**
 * The takeovers this workspace needs for the deployment's owner, `to` (#462
 * part 4): each topology in which no owner can still sign in, as the host's
 * identity says. A topology `to` owns already needs none, and costs the host
 * no question; in any other, the host is asked about each owner in the order
 * bound until one signs in. `removing`, where given, is a person a removal
 * is about to mark removed, read as removed without asking, so a preview
 * shows what the removal would move. It reads each topology's bindings
 * through `load`, as a decision does, in a transaction of its own, so it
 * changes nothing and serves a preview as well as the takeover. Throws where
 * the host cannot tell, so nothing is judged on a guess.
 */
export async function takeOversNeeded(
  host: Pick<Host, "storage" | "identity">,
  given: { readonly to: string; readonly removing?: string },
): Promise<readonly TakeOver[]> {
  const { to, removing } = given;
  const owned = await host.storage.transaction(async (tx) => {
    const rows = await tx.query("SELECT DISTINCT stream_id FROM events WHERE stream_kind = ? ORDER BY stream_id", [
      RoleBindings.streamKind,
    ]);
    const all: { readonly topology: TopologyName; readonly owners: readonly string[] }[] = [];
    for (const row of rows) {
      const named = topologyName(String(row.stream_id));
      if (!named.ok) throw new Error("A role bindings stream has an id that is not a topology's name");
      const { model } = await load(tx, RoleBindings, named.value);
      all.push({ topology: named.value, owners: model.holdersOf("owner") });
    }
    return all;
  });
  const needed: TakeOver[] = [];
  for (const { topology, owners } of owned) {
    if (owners.includes(to)) continue;
    const lost = await firstLost(host, { owners, removing });
    if (lost !== undefined) needed.push({ topology, ...lost });
  }
  return needed;
}

// The first owner who cannot sign in, once every owner was asked and none
// can; none while one can.
async function firstLost(
  host: Pick<Host, "identity">,
  given: { readonly owners: readonly string[]; readonly removing: string | undefined },
): Promise<{ readonly from: string; readonly reason: ReassignReason } | undefined> {
  let first: { readonly from: string; readonly reason: ReassignReason } | undefined;
  for (const owner of given.owners) {
    const answer: PersonSignIn = owner === given.removing ? "removed" : await host.identity.canSignIn(owner);
    if (answer === "signs_in") return undefined;
    first ??= { from: owner, reason: REASONS[answer] };
  }
  return first;
}

/**
 * Makes the deployment's owner, `to`, an owner of each topology of this
 * workspace in which no owner can still sign in, with one RoleReassigned
 * each, and answers the takeovers made. Each command's id is made from the
 * topology and the owner whose binding ends, so a run cut off and run again
 * makes the same commands: one already made returns its stored outcome, and
 * a topology `to` came to own needs none. A takeover the bindings refuse,
 * since they changed between the judging and the command, is left out of
 * the answer; the next run judges again.
 */
export async function takeOver(
  host: Pick<Host, "storage" | "identity">,
  given: { readonly to: string; readonly context: CallContext },
): Promise<readonly TakeOver[]> {
  const { to, context } = given;
  const made: TakeOver[] = [];
  for (const needed of await takeOversNeeded(host, { to })) {
    const { topology, from, reason } = needed;
    const id = commandId(await sha256Hex(`ReassignRole:${topology}:${from}`));
    if (!id.ok) throw new Error(`A SHA-256 digest in hex did not parse as a command id: ${id.error.code}`);
    const result = await handle(host.storage, {
      handler: reassignRole,
      command: { commandId: id.value, topology, role: "owner", from, to, reason },
      context,
    });
    if (result.ok) made.push(needed);
  }
  return made;
}
