import type { CharterRefusal, FetchCharter, HandedOverCharter } from "../../src/charter-handover/charter-handover.ts";
import type {
  EnrolmentCode,
  EnrolmentCodeError,
  EnrolmentCodeInvalid,
  IssuedEnrolmentCode,
  IssueEnrolmentCode,
} from "../../src/enrolment-code/enrolment-code.ts";
import type { EnrolmentCodeId } from "../../src/enrolment-code-id/enrolment-code-id.ts";
import type { CommandId, NewEvent, StoredEvent } from "../../src/event/event.ts";
import { grantSet } from "../../src/grant-set/grant-set.ts";
import type { CallContext } from "../../src/handler/call-context.ts";
import type { JsonValue } from "../../src/json/json.ts";
import type { Loaded } from "../../src/model/model.ts";
import type { Position, PositionCreated } from "../../src/position/position.ts";
import type { SessionCaller, SessionTokenError } from "../../src/position/session-token.ts";
import { type PositionId, positionId } from "../../src/position-id/position-id.ts";
import type { ReportedIn, ReportInError } from "../../src/report-in/report-in.ts";
import type { Result } from "../../src/result/result.ts";
import type { SqlValue } from "../../src/storage/storage.ts";
import { instant } from "../../src/time/time.ts";
import type { Topology, TopologyApplied } from "../../src/topology/topology.ts";
import { normaliseTopology } from "../../src/topology-document/topology-document.ts";
import { parsePositionKey, parseTeamPath, roleName, topologyName } from "../../src/topology-document/topology-names.ts";
import { FakeSecrets } from "../fake-secrets.ts";
import { createHarness } from "../harness.ts";
import { command, GIVEN_AT, made } from "../topology/topology-world.ts";

// Given events, when a code is issued, checked or redeemed by a report-in, or
// a session token is authenticated, then the result, the log and every table.
// Each step is its own call through the harness, so the core is loaded afresh
// each time, and the key is fetched from the host's secrets on every call, as
// a hibernated object would have to.

type Core = typeof import("../../src/index.ts");

/** The credential key the world's host holds unless told otherwise: 32 bytes. */
export const KEY = "a-credential-key-of-32-bytes-ok!";

export interface EnrolmentCodeWorld {
  /** Appends events to their streams, recorded at `GIVEN_AT`, as if earlier commands had decided them. */
  given(...events: readonly NewEvent[]): Promise<void>;
  /** Appends events to their streams, recorded at the time given. */
  record(events: readonly NewEvent[], recordedAt: StoredEvent["recordedAt"]): Promise<void>;
  /**
   * Stores the outcome of an earlier command that appended the events from
   * sequence `first` to `last`, as `handle` would have, for a log whose events
   * an earlier version of the code wrote.
   */
  recordOutcome(outcome: {
    readonly commandId: CommandId;
    readonly commandName: string;
    readonly first: number;
    readonly last: number;
  }): Promise<void>;
  /** Stores a refusal as the outcome of an earlier command, as `handle` would have, whatever its shape. */
  recordRefusal(outcome: {
    readonly commandId: CommandId;
    readonly commandName: string;
    readonly error: JsonValue;
  }): Promise<void>;
  /** Issues one code through the core's own operation. */
  issue(command: IssueEnrolmentCode, context: CallContext): Promise<Result<IssuedEnrolmentCode, EnrolmentCodeError>>;
  /** Checks a presented code text through the core's own function. */
  check(text: string): Promise<Result<EnrolmentCodeId, EnrolmentCodeInvalid>>;
  /** Reports in with a code's text through the core's own operation. */
  reportIn(
    command: { readonly commandId: CommandId; readonly code: string },
    context: CallContext,
  ): Promise<Result<ReportedIn, ReportInError>>;
  /** Hands a session its charter through the core's own operation. */
  fetchCharter(command: FetchCharter, context: CallContext): Promise<Result<HandedOverCharter, CharterRefusal>>;
  /** Whether `session` is told its charter changed, as a contact would read it. */
  charterChanged(session: { readonly position: PositionId; readonly generation: number }): Promise<boolean>;
  /** Authenticates a presented session token through the core's own function. */
  authenticate(text: string): Promise<Result<SessionCaller, SessionTokenError>>;
  /** Loads one code through the shared load function. */
  load(id: EnrolmentCodeId): Promise<Loaded<EnrolmentCode>>;
  /** Loads one position through the shared load function. */
  loadPosition(id: PositionId): Promise<Loaded<Position>>;
  /** Loads the topology named through the shared load function, which throws on a log no apply could have written. */
  loadTopology(name: string): Promise<Loaded<Topology>>;
  /** The whole log, in log order. */
  log(): Promise<readonly StoredEvent[]>;
  /** Every value in every table of the workspace's database, as a copy of it would hold them. */
  everyValue(): Promise<readonly SqlValue[]>;
  dispose(): void;
}

/** A world whose host holds `secrets`: by default, the key {@link KEY} under the name the core asks for. */
export function enrolmentCodeWorld(
  secrets: ReadonlyMap<string, string> = new Map([["credential_key", KEY]]),
): EnrolmentCodeWorld {
  const harness = createHarness({ secrets: new FakeSecrets(secrets) });
  const core = (): Promise<Core> => import("../../src/index.ts");

  function call<T>(run: (loaded: Core, host: Parameters<Core["issueEnrolmentCode"]>[0]) => Promise<T>): Promise<T> {
    return harness.call(core, async (loaded, host) => {
      await loaded.openWorkspace(host.storage, { at: GIVEN_AT });
      return run(loaded, host);
    });
  }

  async function record(events: readonly NewEvent[], recordedAt: StoredEvent["recordedAt"]): Promise<void> {
    await call(async (loaded, { storage }) => {
      await storage.transaction(async (tx) => {
        for (const event of events) {
          const version = (await loaded.readStream(tx, event.stream)).length;
          const appended = await loaded.appendEvents(tx, {
            stream: event.stream,
            expectedVersion: version,
            recordedAt,
            events: [event],
          });
          if (!appended.ok) throw new Error(`Given events did not append: ${appended.error.code}`);
        }
      });
    });
  }

  return {
    given: (...events) => record(events, GIVEN_AT),
    record,
    recordOutcome: ({ commandId, commandName, first, last }) =>
      call((_loaded, { storage }) =>
        storage.transaction((tx) =>
          tx.exec("INSERT INTO command_outcomes (command_id, command_name, outcome, recorded_at) VALUES (?, ?, ?, ?)", [
            commandId,
            commandName,
            JSON.stringify({ kind: "events", first, last }),
            GIVEN_AT,
          ]),
        ),
      ),
    recordRefusal: ({ commandId, commandName, error }) =>
      call((_loaded, { storage }) =>
        storage.transaction((tx) =>
          tx.exec("INSERT INTO command_outcomes (command_id, command_name, outcome, recorded_at) VALUES (?, ?, ?, ?)", [
            commandId,
            commandName,
            JSON.stringify({ kind: "error", error }),
            GIVEN_AT,
          ]),
        ),
      ),
    issue: (command, context) => call((loaded, host) => loaded.issueEnrolmentCode(host, { command, context })),
    check: (text) => call((loaded, host) => loaded.checkEnrolmentCode(host, new loaded.Secret(text))),
    reportIn: ({ commandId, code }, context) =>
      call((loaded, host) =>
        loaded.reportIn(host, {
          command: { commandId, code: new loaded.Secret(code) },
          context,
          returns: "passed_over",
        }),
      ),
    fetchCharter: (command, context) => call((loaded, host) => loaded.fetchCharter(host, { command, context })),
    charterChanged: (session) =>
      harness.call(
        () => import("../../src/charter-told/charter-told.ts"),
        (told, { storage }) => storage.transaction((tx) => told.charterChanged(tx, session)),
      ),
    authenticate: (text) => call((loaded, host) => loaded.authenticateSessionToken(host, new loaded.Secret(text))),
    load: (id) => call((loaded, { storage }) => storage.transaction((tx) => loaded.load(tx, loaded.EnrolmentCode, id))),
    loadPosition: (id) =>
      call((loaded, { storage }) => storage.transaction((tx) => loaded.load(tx, loaded.Position, id))),
    loadTopology: (name) =>
      call((loaded, { storage }) =>
        storage.transaction((tx) => loaded.load(tx, loaded.Topology, made(loaded.topologyName(name)))),
      ),
    log: () =>
      call((loaded, { storage }) =>
        storage.transaction(async (tx) => {
          // Page by page, so no length of log is cut short.
          const all: StoredEvent[] = [];
          for (;;) {
            const page = await loaded.readLog(tx, { after: all.at(-1)?.sequence ?? 0, limit: 100 });
            if (page.length === 0) return all;
            all.push(...page);
          }
        }),
      ),
    everyValue: () =>
      call((_loaded, { storage }) =>
        storage.transaction(async (tx) => {
          const tables = await tx.query("SELECT name FROM sqlite_schema WHERE type = 'table'", []);
          const values: SqlValue[] = [];
          for (const { name } of tables) {
            if (typeof name !== "string") throw new Error("A table without a name");
            for (const row of await tx.query(`SELECT * FROM "${name.replaceAll('"', '""')}"`, [])) {
              values.push(...Object.values(row));
            }
          }
          return values;
        }),
      ),
    dispose: () => harness.dispose(),
  };
}

/** A call context at a time, whose new ids are `code-1`, `code-2` and so on. */
export function issuingAt(milliseconds: number): CallContext {
  let issued = 0;
  return {
    now: made(instant(milliseconds)),
    newId: () => {
      issued += 1;
      return `code-${issued}`;
    },
  };
}

/**
 * The TopologyApplied an earlier apply of `build` would have recorded, with
 * one team, `payments`, holding one lead, `payments/lead`, whose id is
 * `position-1`: the topology {@link positionCreated} names.
 */
export function topologyApplied(): TopologyApplied {
  const document = normaliseTopology({ topology: "build", teams: { payments: { lead: { role: "lead" } } } });
  if (!document.ok) throw new Error("The given topology does not normalise");
  return {
    type: "TopologyApplied",
    v: 6,
    stream: { kind: "topology", id: "build" },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(500)),
    commandId: command("apply"),
    payload: {
      version: 1,
      document: document.value,
      grants: grantSet(document.value),
      positions: [{ key: made(parsePositionKey("payments/lead")), id: made(positionId("position-1")) }],
      added: [made(parsePositionKey("payments/lead"))],
      kept: [],
      retired: [],
      terminated: [],
      appliedBy: { kind: "person", id: "ada" },
    },
  };
}

/** The PositionCreated an earlier apply would have recorded for `position`. */
export function positionCreated(position: string): PositionCreated {
  return {
    type: "PositionCreated",
    v: 2,
    stream: { kind: "position", id: position },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(500)),
    commandId: command("apply"),
    payload: {
      topology: made(topologyName("build")),
      topologyVersion: 1,
      key: made(parsePositionKey("payments/lead")),
      team: made(parseTeamPath("payments")),
      role: made(roleName("lead")),
      origin: { kind: "apply" },
    },
  };
}
