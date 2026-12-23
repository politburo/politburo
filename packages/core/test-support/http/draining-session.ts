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
  options: { readonly workerSessions: 1 | 2 } = { workerSessions: 1 },
): Promise<{ readonly lead: ReportedSession; readonly worker: ReportedSession; readonly replaced?: ReportedSession }> {
  const applied = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: "apply", topology: "build", baseVersion: 0, document: { topology: "build", teams: TEAMS } },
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
  await world.core((core, host) =>
    host.storage.transaction(async (tx) => {
      for (const event of drainEvents({
        lead: lead.position,
        worker: worker.position,
        generation: options.workerSessions,
      })) {
        const version = (await core.readStream(tx, event.stream)).length;
        const appended = await core.appendEvents(tx, {
          stream: event.stream,
          expectedVersion: version,
          recordedAt: made(instant(DRAINED_AT)),
          events: [event],
        });
        if (!appended.ok) throw new Error(`Given events did not append: ${appended.error.code}`);
      }
    }),
  );
  const loaded = await world.core((core, host) =>
    host.storage.transaction((tx) => core.load(tx, core.Topology, "build")),
  );
  // A log no apply could write would fail the first route that loads the topology, for the wrong reason.
  if (loaded.model.state.status !== "applied" || loaded.model.state.version !== 2) {
    throw new Error("The given topology does not load at version 2");
  }
  return options.workerSessions === 2 ? { lead, worker, replaced: first } : { lead, worker };
}

async function reportIn(world: HttpWorld, position: string, prefix = "first"): Promise<ReportedSession> {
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

function drainEvents(ids: {
  readonly lead: string;
  readonly worker: string;
  readonly generation: number;
}): readonly NewEvent[] {
  const document = normaliseTopology({ topology: "build", teams: { payments: { lead: { role: "lead" } } } });
  if (!document.ok) throw new Error("The given topology does not normalise");
  const lead = made(parsePositionKey("payments/lead"));
  const at = made(instant(DRAINED_AT));
  const control = { kind: "control_plane" } as const;
  const applied: TopologyApplied = {
    type: "TopologyApplied",
    v: 3,
    stream: { kind: "topology", id: "build" },
    assertedBy: control,
    occurredAt: at,
    commandId: command("reapply"),
    payload: {
      version: 2,
      document: document.value,
      grants: grantSet(document.value),
      positions: [{ key: lead, id: made(positionId(ids.lead)) }],
      added: [],
      kept: [lead],
      retired: [{ key: made(parsePositionKey("payments/worker")), id: made(positionId(ids.worker)) }],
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
    {
      type: "PositionDrainApplied",
      v: 1,
      stream: { kind: "position", id: ids.worker },
      assertedBy: control,
      occurredAt: at,
      commandId: command("reapply"),
      payload: { topologyVersion: 2, generation: ids.generation },
    },
  ];
}
