import { type CommandId, commandId } from "../event/event.ts";
import { readStream } from "../event-store/event-store.ts";
import type { CallContext } from "../handler/call-context.ts";
import { handle } from "../handler/handler.ts";
import type { Host, PageHost } from "../host/host.ts";
import type { PersonSignIn } from "../identity/identity.ts";
import { load } from "../model/model.ts";
import { type PersonRole, type ReassignReason, RoleBindings } from "../role-bindings/role-bindings.ts";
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

/** A role the person being removed holds, with all owners who could unbind it after removal, before any takeover. */
export type RemovalBinding = {
  readonly topology: TopologyName;
  readonly role: PersonRole;
  readonly owners: readonly string[];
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
  return (await ownersJudged(host, given)).needed;
}

// Both checks treat the person as removed. Only a preview also lists
// their bindings and every owner who could unbind them.
type OwnerCheck =
  | { readonly to: string; readonly removing?: string; readonly preview?: never }
  | { readonly to: string; readonly preview: string; readonly removing?: never };

/**
 * The takeovers this workspace needs, as {@link takeOversNeeded} judges
 * them, and how many of its topologies keep an owner who can sign in, the
 * deployment's owner included: none, with a topology needing a takeover, is
 * a workspace in which no owner can manage anything, which a removal of its
 * maker closes (#470 part 3).
 */
export async function ownersJudged(
  host: Pick<Host, "storage" | "identity">,
  given: OwnerCheck,
): Promise<{
  readonly bindings: readonly RemovalBinding[];
  readonly needed: readonly TakeOver[];
  readonly kept: number;
}> {
  const { needed, kept, bindings } = await judged(host, given);
  return { bindings, needed: needed.map(({ topology, from, reason }) => ({ topology, from, reason })), kept };
}

// A takeover as judged, with the owners it was judged on, which its command
// carries so a binding made while the host was asked refuses it.
type Judged = TakeOver & { readonly owners: readonly string[] };

async function judged(
  host: Pick<Host, "storage" | "identity">,
  given: OwnerCheck,
): Promise<{
  readonly bindings: readonly RemovalBinding[];
  readonly needed: readonly Judged[];
  readonly kept: number;
}> {
  const { to } = given;
  const removing = given.preview ?? given.removing;
  const owned = await host.storage.transaction(async (tx) => {
    const rows = await tx.query("SELECT DISTINCT stream_id FROM events WHERE stream_kind = ? ORDER BY stream_id", [
      RoleBindings.streamKind,
    ]);
    const all: {
      readonly topology: TopologyName;
      readonly owners: readonly string[];
      readonly roles: readonly PersonRole[];
    }[] = [];
    for (const row of rows) {
      const named = topologyName(String(row.stream_id));
      if (!named.ok) throw new Error("A role bindings stream has an id that is not a topology's name");
      const { model } = await load(tx, RoleBindings, named.value);
      const roles = given.preview !== undefined ? model.rolesOf(given.preview) : [];
      all.push({ topology: named.value, owners: model.holdersOf("owner"), roles });
    }
    return all;
  });
  // Each person is asked once in a call, however many topologies they own,
  // and nothing is kept past it.
  const asked = new Map<string, PersonSignIn>();
  const signIn = async (person: string): Promise<PersonSignIn> => {
    if (person === removing) return "removed";
    const known = asked.get(person);
    if (known !== undefined) return known;
    const answer = await host.identity.canSignIn(person);
    asked.set(person, answer);
    return answer;
  };
  // A preview needs every owner of the bindings left. Ask in groups of
  // six so the directory calls overlap within the workspace's five seconds
  // without opening a connection for every owner at once. Both the takeover
  // and the list below reuse the answers in binding order.
  if (given.preview !== undefined) {
    const people = new Set<string>();
    for (const { roles, owners } of owned) {
      if (roles.length === 0) continue;
      for (const owner of owners) {
        if (owner !== to && owner !== removing) people.add(owner);
      }
    }
    const distinct = [...people];
    const batch = 6;
    for (let start = 0; start < distinct.length; start += batch) {
      await Promise.all(distinct.slice(start, start + batch).map(signIn));
    }
  }
  const needed: Judged[] = [];
  const bindings: RemovalBinding[] = [];
  for (const { topology, owners, roles } of owned) {
    if (!owners.includes(to)) {
      const lost = await firstLost(owners, signIn);
      if (lost !== undefined) needed.push({ topology, ...lost, owners });
    }
    // Only a preview needs every counting owner, and only for the topologies
    // where this person holds a binding. Reuse the same snapshot and answers.
    if (roles.length === 0) continue;
    const counting: string[] = [];
    for (const owner of owners) {
      if (owner === to || (await signIn(owner)) === "signs_in") counting.push(owner);
    }
    for (const role of roles) bindings.push({ topology, role, owners: counting });
  }
  return { bindings, needed, kept: owned.length - needed.length };
}

// The first owner who cannot sign in, once every owner was asked and none
// can; none while one can.
async function firstLost(
  owners: readonly string[],
  signIn: (person: string) => Promise<PersonSignIn>,
): Promise<{ readonly from: string; readonly reason: ReassignReason } | undefined> {
  let first: { readonly from: string; readonly reason: ReassignReason } | undefined;
  for (const owner of owners) {
    const answer = await signIn(owner);
    if (answer === "signs_in") return undefined;
    first ??= { from: owner, reason: REASONS[answer] };
  }
  return first;
}

/**
 * Makes the deployment's owner, `to`, an owner of each topology of this
 * workspace in which no owner can still sign in, with one RoleReassigned
 * each, and answers every takeover made under the run's id. Each command's
 * id is made from the run's own command id, `run`, the removal's or the
 * opening's, the topology and the owner whose binding ends, so a run cut off
 * and sent again under the same id makes the same commands: one already made
 * returns its stored outcome, and a topology `to` came to own needs none.
 * The answer is read back from the RoleReassigned events whose command id is
 * one of this run's, so a run sent again after its answer was lost, or after
 * a fault partway, names what its first try gave as well as what it gives
 * now (the owners' ruling on PR #478). Each command carries the owners it
 * was judged on, and is refused where others are bound, so an owner bound
 * while the host was asked, who was never asked, keeps the topology from
 * being taken over. A new run has a new id, so it judges
 * each topology again and makes its own commands: a takeover the bindings
 * refused, since they changed between the judging and the command, appends
 * nothing, so it is left out of the answer and tried afresh by the next run,
 * and a topology that needs a takeover again, from the same owner, gets a
 * second one.
 */
export async function takeOver(
  host: PageHost & Pick<Host, "identity">,
  given: { readonly to: string; readonly run: CommandId; readonly context: CallContext },
): Promise<readonly TakeOver[]> {
  const { to, run, context } = given;
  for (const { topology, from, reason, owners } of (await judged(host, { to })).needed) {
    await handle(host, {
      handler: reassignRole,
      command: {
        commandId: await reassignId({ run, topology, from }),
        topology,
        role: "owner",
        from,
        to,
        reason,
        judged: owners,
      },
      context,
    });
  }
  return takenOverIn(host, { to, run });
}

// The id of the takeover a run makes of one topology, from one owner.
async function reassignId(given: {
  readonly run: CommandId;
  readonly topology: TopologyName;
  readonly from: string;
}): Promise<CommandId> {
  const id = commandId(await sha256Hex(`ReassignRole:${given.run}:${given.topology}:${given.from}`));
  if (!id.ok) throw new Error(`A SHA-256 digest in hex did not parse as a command id: ${id.error.code}`);
  return id.value;
}

// Every takeover to `to` that a command of the run `run` appended, in the
// order of the topologies' names, as takeOversNeeded judges them.
async function takenOverIn(
  host: Pick<Host, "storage">,
  given: { readonly to: string; readonly run: CommandId },
): Promise<readonly TakeOver[]> {
  const { to, run } = given;
  return host.storage.transaction(async (tx) => {
    const rows = await tx.query("SELECT DISTINCT stream_id FROM events WHERE stream_kind = ? ORDER BY stream_id", [
      RoleBindings.streamKind,
    ]);
    const made: TakeOver[] = [];
    for (const row of rows) {
      const named = topologyName(String(row.stream_id));
      if (!named.ok) throw new Error("A role bindings stream has an id that is not a topology's name");
      const topology = named.value;
      for (const stored of await readStream(tx, RoleBindings.stream(topology))) {
        const event = RoleBindings.events.parse({ type: stored.type, v: stored.v, payload: stored.payload });
        if (event.type !== "RoleReassigned" || event.payload.to !== to) continue;
        const { from, reason } = event.payload;
        if (stored.commandId === (await reassignId({ run, topology, from }))) made.push({ topology, from, reason });
      }
    }
    return made;
  });
}
