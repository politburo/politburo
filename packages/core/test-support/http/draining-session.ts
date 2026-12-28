import { markDue } from "../../src/due/due.ts";
import type { NewEvent } from "../../src/event/event.ts";
import { grantSet } from "../../src/grant-set/grant-set.ts";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  reportedInAnswer,
} from "../../src/http-operations/http-operations.ts";
import { positionId } from "../../src/position-id/position-id.ts";
import { instant } from "../../src/time/time.ts";
import type { TopologyApplied } from "../../src/topology/topology.ts";
import { normaliseTopology } from "../../src/topology-document/topology-document.ts";
import { parsePositionKey } from "../../src/topology-document/topology-names.ts";
import { command, made } from "../topology/topology-world.ts";
import { type HttpWorld, resultOf } from "./http-world.ts";

// A draining session over HTTP: `build` applied with a lead and a worker the
// lead may direct, a session reported in to each, and then version 2, which
// holds the lead alone, given as the events a re-apply would record: the lead
// kept and carried to version 2, the worker's key retired from the topology
// and its position draining, since its session is bound. Nothing writes a
// drain yet, so the drain is given (#257); the log is one an apply could
// write, so the topology loads at version 2.

/**
 * A session reported in over HTTP: its position, its session token, its
 * listener's mailbox token, and the code and command id it reported in with,
 * so a test can run its report-in again.
 */
export type ReportedSession = {
  readonly position: string;
  readonly token: string;
  readonly mailboxToken: string;
  readonly reportIn: { readonly commandId: string; readonly code: string };
};

/** When the drain is recorded: the world's own time, at which its calls are served. */
const DRAINED_AT = 10_000;

const ADA = { person: "ada-credential" } as const;
const TEAMS = { payments: { lead: { role: "lead" }, worker: { role: "worker" } } };

/**
 * Applies `build` and reports a session in to its lead and to its worker, as
 * ada, whom the caller signs in as `ada-credential`; then gives version 2,
 * under which the worker drains and the lead holds its position as before.
 * With `workerSessions: 2`, a second session reports in to the worker before
 * the drain, so the worker returned is the second, the one that drains, and
 * `replaced` is the first.
 */
export async function drainingWorker(
  world: HttpWorld,
  options: {
    readonly workerSessions: 1 | 2;
    readonly drainEndsBy?: number;
    /** How many more workers drain beside the first, each with a session of its own: see `alsoDraining`. */
    readonly moreWorkers?: number;
  } = { workerSessions: 1 },
): Promise<{
  readonly lead: ReportedSession;
  readonly worker: ReportedSession;
  readonly replaced?: ReportedSession;
  readonly others: readonly ReportedSession[];
}> {
  const more = Array.from({ length: options.moreWorkers ?? 0 }, (_, index) => `worker-${index + 2}`);
  const applied = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        {
          commandId: "apply",
          topology: "build",
          baseVersion: 0,
          document: {
            topology: "build",
            teams: {
              payments: { ...TEAMS.payments, ...Object.fromEntries(more.map((name) => [name, { role: "worker" }])) },
            },
          },
        },
        ADA,
      ),
    ),
  );
  const idOf = (key: string): string => {
    const found = applied.positions.find((each) => each.key === key);
    if (found === undefined) throw new Error(`The apply made no position ${key}`);
    return found.id;
  };
  const lead = await reportIn(world, idOf("payments/lead"));
  const first = await reportIn(world, idOf("payments/worker"));
  const worker = options.workerSessions === 2 ? await reportIn(world, first.position, "again") : first;
  const others: ReportedSession[] = [];
  const alsoDraining: { readonly name: string; readonly id: string; readonly generation: number }[] = [];
  for (const name of more) {
    const session = await reportIn(world, idOf(`payments/${name}`));
    others.push(session);
    // Reported in once, so each holds its first session whatever `workerSessions` gives the first worker.
    alsoDraining.push({ name, id: session.position, generation: 1 });
  }
  await giveDrain(world, {
    lead: lead.position,
    worker: worker.position,
    generation: options.workerSessions,
    ...(options.drainEndsBy === undefined ? {} : { drainEndsBy: options.drainEndsBy }),
    ...(alsoDraining.length === 0 ? {} : { alsoDraining }),
  });
  return options.workerSessions === 2 ? { lead, worker, replaced: first, others } : { lead, worker, others };
}

/**
 * Gives version 2 of `build`, as a re-apply that keeps `payments/lead` and
 * retires `payments/worker` would record it, with the worker's position
 * draining at the generation given, recorded at `at`, the world's own time by
 * default. For a test that reported its sessions in another way, such as the
 * CLI's `enrol` over the loopback server; the topology must hold those two
 * keys at version 1, and nothing else, but for the positions `kept` names,
 * each a key of `payments` that version 2 keeps with the role it gives, such
 * as a second worker that a role invite can still take.
 */
export async function giveDrain(world: HttpWorld, ids: DrainIds, at: number = DRAINED_AT): Promise<void> {
  await world.core((core, host) =>
    host.storage.transaction(async (tx) => {
      for (const event of drainEvents(ids, at)) {
        const version = (await core.readStream(tx, event.stream)).length;
        const appended = await core.appendEvents(tx, {
          stream: event.stream,
          expectedVersion: version,
          recordedAt: made(instant(at)),
          events: [event],
        });
        if (!appended.ok) throw new Error(`Given events did not append: ${appended.error.code}`);
      }
      // The mark an apply that gives a limit writes with its drain: the drain expires the millisecond after its limit.
      if (ids.drainEndsBy !== undefined) {
        await markDue(tx, {
          kind: "drain",
          position: made(positionId(ids.worker)),
          at: made(instant(ids.drainEndsBy + 1)),
        });
      }
    }),
  );
  // And the call it asks of wake for that mark.
  if (ids.drainEndsBy !== undefined) await world.host.wake.callAt(made(instant(ids.drainEndsBy + 1)));
  const loaded = await world.core((core, host) =>
    host.storage.transaction((tx) => core.load(tx, core.Topology, "build")),
  );
  // A log no apply could write would fail the first route that loads the topology, for the wrong reason.
  if (loaded.model.state.status !== "applied" || loaded.model.state.version !== 2) {
    throw new Error("The given topology does not load at version 2");
  }
}

/** Reports a session in to `position` of `build`, with a code ada issues. */
export async function reportIn(world: HttpWorld, position: string, prefix = "first"): Promise<ReportedSession> {
  const issued = issuedEnrolmentCodeAnswer.parse(
    resultOf(
      await world.post(
        "issue_enrolment_code",
        { commandId: `issue-${prefix}-${position}`, topology: "build", position },
        ADA,
      ),
    ),
  );
  const reportIn = { commandId: `report-${prefix}-${position}`, code: issued.code };
  const reported = reportedInAnswer.parse(resultOf(await world.post("report_in", reportIn)));
  return { position, token: reported.token, mailboxToken: reported.mailboxToken.text, reportIn };
}

/** The positions a drain is given for: see `giveDrain`. */
export type DrainIds = {
  readonly lead: string;
  readonly worker: string;
  readonly generation: number;
  /** The drain's limit, its last instant, as an apply that gives one records it, with its mark; none when absent. */
  readonly drainEndsBy?: number;
  readonly kept?: readonly { readonly name: string; readonly role: string; readonly id: string }[];
  /**
   * More workers of `payments`, each retired by version 2 and draining at the
   * generation given with it, the session it holds, so a test can have one sender's
   * returns run past the 50 untaken that a send to one position may leave (#381).
   */
  readonly alsoDraining?: readonly { readonly name: string; readonly id: string; readonly generation: number }[];
};

function drainEvents(ids: DrainIds, when: number): readonly NewEvent[] {
  const others = ids.kept ?? [];
  const draining = ids.alsoDraining ?? [];
  const document = normaliseTopology({
    topology: "build",
    teams: {
      payments: {
        lead: { role: "lead" },
        ...Object.fromEntries(others.map((other) => [other.name, { role: other.role }])),
      },
    },
  });
  if (!document.ok) throw new Error("The given topology does not normalise");
  const lead = made(parsePositionKey("payments/lead"));
  const keptOthers = others.map((other) => ({
    key: made(parsePositionKey(`payments/${other.name}`)),
    id: made(positionId(other.id)),
  }));
  const at = made(instant(when));
  const control = { kind: "control_plane" } as const;
  const applied: TopologyApplied = {
    type: "TopologyApplied",
    v: 6,
    stream: { kind: "topology", id: "build" },
    assertedBy: control,
    occurredAt: at,
    commandId: command("reapply"),
    payload: {
      version: 2,
      document: document.value,
      grants: grantSet(document.value),
      positions: [{ key: lead, id: made(positionId(ids.lead)) }, ...keptOthers],
      added: [],
      kept: [lead, ...keptOthers.map((other) => other.key)],
      retired: [
        { key: made(parsePositionKey("payments/worker")), id: made(positionId(ids.worker)) },
        ...draining.map((each) => ({
          key: made(parsePositionKey(`payments/${each.name}`)),
          id: made(positionId(each.id)),
        })),
      ],
      terminated: [],
      appliedBy: { kind: "person", id: "ada" },
    },
  };
  return [
    applied,
    {
      type: "PositionVersionApplied",
      v: 1,
      stream: { kind: "position", id: ids.lead },
      assertedBy: control,
      occurredAt: at,
      commandId: command("reapply"),
      payload: { topologyVersion: 2 },
    },
    ...others.map(
      (other): NewEvent => ({
        type: "PositionVersionApplied",
        v: 1,
        stream: { kind: "position", id: other.id },
        assertedBy: control,
        occurredAt: at,
        commandId: command("reapply"),
        payload: { topologyVersion: 2 },
      }),
    ),
    ...[{ id: ids.worker, generation: ids.generation }, ...draining].map(
      ({ id, generation }): NewEvent => ({
        type: "PositionDrainApplied",
        v: 2,
        stream: { kind: "position", id },
        assertedBy: control,
        occurredAt: at,
        commandId: command("reapply"),
        payload: {
          topologyVersion: 2,
          generation,
          ...(ids.drainEndsBy === undefined ? {} : { drainEndsBy: ids.drainEndsBy }),
        },
      }),
    ),
  ];
}
