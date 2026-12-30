import type { StoredEvent } from "../../src/event/event.ts";
import type { CallContext } from "../../src/handler/call-context.ts";
import type { LastHeard } from "../../src/last-heard/last-heard.ts";
import { parseEvent } from "../../src/model/model.ts";
import { Position, type PositionCreated, type PositionEvent, type SessionSource } from "../../src/position/position.ts";
import { type PositionId, positionId } from "../../src/position-id/position-id.ts";
import { RoleBindings } from "../../src/role-bindings/role-bindings.ts";
import { StandingInvite } from "../../src/standing-invite/standing-invite.ts";
import type {
  StandingInviteEvent,
  StandingInviteIssued,
  StandingInviteRedeemed,
  StandingInviteRevoked,
  StandingJoinHarness,
} from "../../src/standing-invite/standing-invite-events.ts";
import { type StandingInviteId, standingInviteId } from "../../src/standing-invite-id/standing-invite-id.ts";
import { type Instant, instant } from "../../src/time/time.ts";
import { Topology, type TopologyEvent } from "../../src/topology/topology.ts";
import { unreachable } from "../../src/unreachable/unreachable.ts";
import { roleInviteWorld } from "../role-invite/role-invite-world.ts";
import { command, made } from "../topology/topology-world.ts";

// What a standing invite's decisions read, built as pure models from events,
// so its rules can be tested a hundred times a property without a harness.
// The topology is applied once, through the core, and its events folded; the
// positions' later histories and the invite's own are written here.

/** The topology, the role bindings and each position's creation, as the role invite world's apply records them. */
export type Applied = {
  readonly topology: Topology;
  readonly bindings: RoleBindings;
  readonly created: ReadonlyMap<string, StoredEvent<PositionCreated>>;
};

/** Applies the role invite world's team once as `ada` and folds what it recorded. */
export async function applied(document?: object): Promise<Applied> {
  const world = roleInviteWorld();
  try {
    const result = await world.apply(document);
    if (!result.ok) throw new Error(`The topology did not apply: ${result.error.code}`);
    const log = await world.log();
    const topology = Topology.fromEvents(
      log.filter((event): event is StoredEvent<TopologyEvent> => event.stream.kind === Topology.streamKind),
    );
    const bindings = RoleBindings.fromEvents(
      log
        .filter((event) => event.stream.kind === RoleBindings.streamKind)
        .map((event) => parseEvent(RoleBindings, event)),
    );
    const created = new Map(
      log
        .filter((event): event is StoredEvent<PositionCreated> => event.type === "PositionCreated")
        .map((event) => [event.stream.id, event] as const),
    );
    return { topology, bindings, created };
  } finally {
    world.dispose();
  }
}

export const INVITE: StandingInviteId = made(standingInviteId("standing-1"));

export function id(text: string): PositionId {
  return made(positionId(text));
}

export function at(milliseconds: number): Instant {
  return made(instant(milliseconds));
}

export function context(milliseconds: number): CallContext {
  return { now: at(milliseconds), newId: () => "unused" };
}

/** One step of a position's history after its creation. */
export type PositionStep =
  | { readonly kind: "bound"; readonly generation: number; readonly by: SessionSource; readonly at: number }
  | { readonly kind: "draining"; readonly generation: number; readonly endsBy?: number }
  | { readonly kind: "retired" };

/** A position as its creation and `steps` leave it. */
export function position(given: Applied, positionIdText: string, ...steps: readonly PositionStep[]): Position {
  const created = given.created.get(positionIdText);
  if (created === undefined) throw new Error(`No position ${positionIdText} was created`);
  const events: StoredEvent<PositionEvent>[] = [created];
  for (const step of steps) {
    const streamVersion = events.length + 1;
    const base = {
      stream: created.stream,
      streamVersion,
      sequence: 1_000 + streamVersion,
      commandId: command(`step-${streamVersion}`),
    };
    switch (step.kind) {
      case "bound":
        events.push({
          ...base,
          type: "SessionBound",
          v: 4,
          assertedBy: { kind: "control_plane" },
          occurredAt: at(step.at),
          recordedAt: at(step.at),
          payload: { generation: step.generation, boundBy: step.by, charterVersion: 1 },
        });
        break;
      case "draining":
        events.push({
          ...base,
          type: "PositionDrainApplied",
          v: 2,
          assertedBy: { kind: "control_plane" },
          occurredAt: at(900),
          recordedAt: at(900),
          payload: {
            topologyVersion: 2,
            generation: step.generation,
            ...(step.endsBy === undefined ? {} : { drainEndsBy: at(step.endsBy) }),
          },
        });
        break;
      case "retired":
        events.push({
          ...base,
          type: "PositionRetired",
          v: 1,
          assertedBy: { kind: "control_plane" },
          occurredAt: at(900),
          recordedAt: at(900),
          payload: { topologyVersion: 2 },
        });
        break;
      default:
        return unreachable(step);
    }
  }
  return Position.fromEvents(events);
}

/** The last contact recorded for a position's session. */
export function heard(positionIdText: string, generation: number, milliseconds: number): LastHeard {
  return { position: id(positionIdText), generation, at: at(milliseconds) };
}

/** An event of the invite's stream before it is given its place there. */
export type GivenEvent = Given<StandingInviteIssued> | Given<StandingInviteRedeemed> | Given<StandingInviteRevoked>;

type Given<E extends StandingInviteEvent> = Omit<StoredEvent<E>, "stream" | "streamVersion" | "sequence" | "commandId">;

/** The invite's stream: the events given, in order. */
export function invite(...events: readonly GivenEvent[]): StandingInvite {
  return StandingInvite.fromEvents(
    events.map(
      (event, index): StoredEvent<StandingInviteEvent> => ({
        ...event,
        stream: StandingInvite.stream(INVITE),
        streamVersion: index + 1,
        sequence: index + 1,
        commandId: command(`invite-${index + 1}`),
      }),
    ),
  );
}

/** A join that bound `generation` of `position` at `milliseconds`, with the harness given. */
export function joined(
  positionIdText: string,
  generation: number,
  milliseconds: number,
  harness?: StandingJoinHarness,
): GivenEvent {
  return {
    type: "StandingInviteRedeemed",
    v: 1,
    assertedBy: { kind: "control_plane" },
    occurredAt: at(milliseconds),
    recordedAt: at(milliseconds),
    payload: { position: id(positionIdText), generation, ...(harness === undefined ? {} : { harness }) },
  };
}

/** A session source of this invite. */
export const BY_INVITE: SessionSource = { kind: "standing_invite", id: INVITE };
