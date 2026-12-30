import type {
  AckProcessing,
  AckReceipt,
  Delivery,
  DeliveryCreated,
  HandOverError,
  ProcessingAckError,
  ReceiptAckError,
} from "../../src/delivery/delivery.ts";
import { type DeliveryId, deliveryId } from "../../src/delivery-id/delivery-id.ts";
import { enrolmentCodeId } from "../../src/enrolment-code-id/enrolment-code-id.ts";
import type { CommandId, NewEvent, StoredEvent } from "../../src/event/event.ts";
import { grantSet } from "../../src/grant-set/grant-set.ts";
import type { CallContext } from "../../src/handler/call-context.ts";
import type { InboxPage, Mailbox } from "../../src/inbox/inbox.ts";
import type {
  FetchedMessage,
  FetchMessage,
  ReceivedMail,
  ReceiveError,
  ReceiveMail,
} from "../../src/mailbox/mailbox.ts";
import type { MailboxTokenCaller } from "../../src/mailbox-caller/mailbox-caller.ts";
import type { MailboxToken, MailboxTokenError } from "../../src/mailbox-token/mailbox-token.ts";
import type { Message, SendError, SendMessage } from "../../src/message/message.ts";
import type { SentMessage } from "../../src/message/message-handlers.ts";
import { type MessageId, messageId } from "../../src/message-id/message-id.ts";
import type { DeliveryRecipient } from "../../src/message-party/message-party.ts";
import type { Loaded } from "../../src/model/model.ts";
import type { PositionCreated, PositionRetired, SessionBound } from "../../src/position/position.ts";
import type { SessionCaller, SessionTokenError } from "../../src/position/session-token.ts";
import { type PositionId, positionId } from "../../src/position-id/position-id.ts";
import type { Projector } from "../../src/projection/projection.ts";
import type { ReportedIn, ReportInError } from "../../src/report-in/report-in.ts";
import type { Result } from "../../src/result/result.ts";
import type { SqlValue, StorageTransaction } from "../../src/storage/storage.ts";
import { type Instant, instant } from "../../src/time/time.ts";
import type { Topology, TopologyApplied } from "../../src/topology/topology.ts";
import { normaliseTopology } from "../../src/topology-document/topology-document.ts";
import {
  parsePositionKey,
  parseTeamPath,
  roleName,
  type TopologyName,
  topologyName,
} from "../../src/topology-document/topology-names.ts";
import type { FakeHost, FakeHostParts } from "../fake-host.ts";
import { createHarness } from "../harness.ts";
import { command, GIVEN_AT, made } from "../topology/topology-world.ts";

// Given events, when a message is sent, then the result, the log, the body
// table, every table and the notices the host was given. Each step is its own
// call through the harness, so the core is loaded afresh each time.

export type Core = typeof import("../../src/index.ts");

export interface MessageWorld {
  /** Appends events to their streams, recorded at `GIVEN_AT`, as if earlier commands had decided them. */
  given(...events: readonly NewEvent[]): Promise<void>;
  /** Appends events to their streams, recorded at the time given. */
  record(events: readonly NewEvent[], recordedAt: StoredEvent["recordedAt"]): Promise<void>;
  /** Sends one message through the core's own operation. */
  send(command: SendMessage, context: CallContext): Promise<Result<SentMessage, SendError>>;
  /** Receives once through the core's own operation, which returns at once. */
  receive(request: ReceiveMail, context: CallContext): Promise<Result<ReceivedMail, ReceiveError>>;
  /** Fetches one message through the core's own operation. */
  fetch(request: FetchMessage, context: CallContext): Promise<Result<FetchedMessage, HandOverError>>;
  /** Reports in with an enrolment code's text through the core's own operation. */
  reportIn(
    command: { readonly commandId: CommandId; readonly code: string },
    context: CallContext,
  ): Promise<Result<ReportedIn, ReportInError>>;
  /** Authenticates a presented session token through the core's own function. */
  authenticate(text: string): Promise<Result<SessionCaller, SessionTokenError>>;
  /** Issues a mailbox token for a presented session token through the core's own function. */
  issueMailboxToken(sessionToken: string, now: Instant): Promise<Result<MailboxToken, SessionTokenError>>;
  /** Checks a presented mailbox token through the core's own function. */
  checkMailboxToken(token: string, now: Instant): Promise<Result<MailboxTokenCaller, MailboxTokenError>>;
  /** Acks receipt through the core's own operation. */
  ackReceipt(command: AckReceipt, context: CallContext): Promise<Result<void, ReceiptAckError>>;
  /** Acks processing through the core's own operation. */
  ackProcessing(command: AckProcessing, context: CallContext): Promise<Result<void, ProcessingAckError>>;
  /** Loads one message through the shared load function. */
  loadMessage(id: MessageId): Promise<Loaded<Message>>;
  /** Loads one delivery through the shared load function. */
  loadDelivery(id: DeliveryId): Promise<Loaded<Delivery>>;
  /** Loads one topology through the shared load function, which throws on a log no apply could have written. */
  loadTopology(name: TopologyName): Promise<Loaded<Topology>>;
  /** The body stored for a message, through the core's own reader. */
  body(id: MessageId): Promise<string | undefined>;
  /** Every row of the bodies table, behind the core's back. */
  bodies(): Promise<readonly Readonly<Record<string, SqlValue>>[]>;
  /** One read of a mailbox through the core's own query: from the start and a full page unless told otherwise. */
  inbox(mailbox: Mailbox, page?: { readonly after?: number; readonly limit?: number }): Promise<InboxPage>;
  /** One read of a mailbox's open mail through the core's own query, paged as `inbox` is. */
  open(mailbox: Mailbox, page?: { readonly after?: number; readonly limit?: number }): Promise<InboxPage>;
  /** Runs one statement behind the core's back. */
  exec(sql: string, params?: readonly SqlValue[]): Promise<void>;
  /** Every row a query returns, behind the core's back. */
  query(sql: string, params?: readonly SqlValue[]): Promise<readonly Readonly<Record<string, SqlValue>>[]>;
  /**
   * Opens the projections with the projectors `choose` picks from the core as
   * this call loaded it, as code holding those projectors would. Unlike every
   * other call, this one does not first open the workspace with the core's own
   * projectors, which would rebuild any whose version the test changed.
   */
  openProjections(choose: (core: Core) => readonly Projector[], at: StoredEvent["recordedAt"]): Promise<void>;
  /** Runs `work` with the core as this call loaded it and the host, without opening the workspace first. */
  unopened<T>(work: (core: Core, host: FakeHost) => Promise<T>): Promise<T>;
  /** Every stored command outcome, behind the core's back. */
  outcomes(): Promise<readonly Readonly<Record<string, SqlValue>>[]>;
  /** The positions the host's notify was told have mail, in the order told. */
  notices(): readonly string[];
  /** Runs `work` in one storage transaction, with the core's modules as this call loaded them. */
  inTransaction<T>(work: (core: Core, tx: StorageTransaction) => Promise<T>): Promise<T>;
  /** The whole log, in log order. */
  log(): Promise<readonly StoredEvent[]>;
  /** Every value in every table of the workspace's database, as a copy of it would hold them. */
  everyValue(): Promise<readonly SqlValue[]>;
  dispose(): void;
}

/** A world whose host's parts are fresh fakes, but for those given. */
export function messageWorld(parts: Partial<FakeHostParts> = {}): MessageWorld {
  const harness = createHarness(parts);
  const core = (): Promise<Core> => import("../../src/index.ts");

  function call<T>(run: (loaded: Core, host: FakeHost) => Promise<T>): Promise<T> {
    return harness.call(core, async (loaded, host) => {
      await loaded.openWorkspace(host.storage, { at: GIVEN_AT });
      return run(loaded, host);
    });
  }

  function query(
    sql: string,
    params: readonly SqlValue[] = [],
  ): Promise<readonly Readonly<Record<string, SqlValue>>[]> {
    return call((_loaded, { storage }) => storage.transaction((tx) => tx.query(sql, params)));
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

  const receive = (request: ReceiveMail, context: CallContext): Promise<Result<ReceivedMail, ReceiveError>> =>
    call((loaded, host) => loaded.receiveMail(host, { request, context }));

  return {
    given: (...events) => record(events, GIVEN_AT),
    receive,
    fetch: (request, context) => call((loaded, host) => loaded.fetchMessage(host, { request, context })),
    reportIn: ({ commandId, code }, context) =>
      call((loaded, host) =>
        loaded.reportIn(host, {
          command: { commandId, code: new loaded.Secret(code) },
          context,
          returns: "passed_over",
        }),
      ),
    authenticate: (text) => call((loaded, host) => loaded.authenticateSessionToken(host, new loaded.Secret(text))),
    issueMailboxToken: (sessionToken, now) =>
      call((loaded, host) => loaded.issueMailboxToken(host, { sessionToken: new loaded.Secret(sessionToken), now })),
    checkMailboxToken: (token, now) =>
      call((loaded, host) => loaded.checkMailboxToken(host, { token: new loaded.Secret(token), now })),
    ackReceipt: (command, context) => call((loaded, host) => loaded.ackReceipt(host, { command, context })),
    ackProcessing: (command, context) => call((loaded, host) => loaded.ackProcessing(host, { command, context })),
    record,
    send: (command, context) => call((loaded, host) => loaded.sendMessage(host, { command, context })),
    loadMessage: (id) =>
      call((loaded, { storage }) => storage.transaction((tx) => loaded.load(tx, loaded.Message, id))),
    loadDelivery: (id) =>
      call((loaded, { storage }) => storage.transaction((tx) => loaded.load(tx, loaded.Delivery, id))),
    loadTopology: (name) =>
      call((loaded, { storage }) => storage.transaction((tx) => loaded.load(tx, loaded.Topology, name))),
    body: (id) => call((loaded, { storage }) => storage.transaction((tx) => loaded.readMessageBody(tx, id))),
    bodies: async () =>
      (await query("SELECT message_id, body, recorded_at FROM message_bodies ORDER BY message_id")).map((row) =>
        Object.fromEntries(Object.entries(row).map(([column, value]) => [column, asText(value)])),
      ),
    inbox: (mailbox, page = {}) =>
      call((loaded, { storage }) =>
        storage.transaction((tx) =>
          loaded.readInbox(tx, { mailbox, after: page.after ?? 0, limit: page.limit ?? loaded.INBOX_PAGE_MAX }),
        ),
      ),
    open: (mailbox, page = {}) =>
      call((loaded, { storage }) =>
        storage.transaction((tx) =>
          loaded.readOpenDeliveries(tx, {
            mailbox,
            after: page.after ?? 0,
            limit: page.limit ?? loaded.INBOX_PAGE_MAX,
          }),
        ),
      ),
    exec: (sql, params = []) => call((_loaded, { storage }) => storage.transaction((tx) => tx.exec(sql, params))),
    query,
    openProjections: (choose, at) =>
      harness.call(core, (loaded, host) => loaded.openProjections(host.storage, { projectors: choose(loaded), at })),
    unopened: (work) => harness.call(core, work),
    outcomes: () => query("SELECT command_id, command_name, outcome FROM command_outcomes ORDER BY command_id"),
    notices: () => harness.host.notify.sent,
    inTransaction: (work) => call((loaded, { storage }) => storage.transaction((tx) => work(loaded, tx))),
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
              // A body is stored as its UTF-8, so bytes are searched as the text they hold.
              values.push(...Object.values(row).map(asText));
            }
          }
          return values;
        }),
      ),
    dispose: () => harness.dispose(),
  };
}

/**
 * A call context at a time, whose new ids are `id-1`, `id-2` and so on: the
 * message's first, then each delivery's. A later send in the same test gives
 * another `prefix`, since every call gives new ids.
 */
export function sendingAt(milliseconds: number, prefix = "id"): CallContext {
  let issued = 0;
  return {
    now: made(instant(milliseconds)),
    newId: () => {
      issued += 1;
      return `${prefix}-${issued}`;
    },
  };
}

/** The lead of `build`'s one team, which directs and messages the worker: `position-1`. */
export const LEAD: PositionId = made(positionId("position-1"));
/** The worker of `build`'s one team, which messages the lead and directs no one: `position-2`. */
export const WORKER: PositionId = made(positionId("position-2"));
/** The one position of `prod`, another topology: `position-9`. */
export const ELSEWHERE: PositionId = made(positionId("position-9"));
/** A worker of `build` that no session holds, for an apply to retire. */
export const SPARE: PositionId = made(positionId("position-7"));
export const BUILD: TopologyName = made(topologyName("build"));
export const PROD: TopologyName = made(topologyName("prod"));

/**
 * The TopologyApplied an earlier apply of `topology` would have recorded,
 * with one team, `payments`, holding a lead and a worker under the built-in
 * roles, whose ids are given.
 */
export function teamApplied(
  topology = "build",
  ids: { readonly lead: string; readonly worker: string } = { lead: LEAD, worker: WORKER },
): TopologyApplied {
  const document = normaliseTopology({
    topology,
    teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } },
  });
  if (!document.ok) throw new Error("The given topology does not normalise");
  return {
    type: "TopologyApplied",
    v: 6,
    stream: { kind: "topology", id: topology },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(500)),
    commandId: command(`apply-${topology}`),
    payload: {
      version: 1,
      document: document.value,
      grants: grantSet(document.value),
      positions: [
        { key: made(parsePositionKey("payments/lead")), id: made(positionId(ids.lead)) },
        { key: made(parsePositionKey("payments/worker")), id: made(positionId(ids.worker)) },
      ],
      added: [made(parsePositionKey("payments/lead")), made(parsePositionKey("payments/worker"))],
      kept: [],
      retired: [],
      terminated: [],
      appliedBy: { kind: "person", id: "ada" },
    },
  };
}

/** The PositionCreated an earlier apply of `topology` would have recorded for `position`, of role `role` in `payments`. */
export function created(position: string, role: "lead" | "worker", topology = "build"): PositionCreated {
  return {
    type: "PositionCreated",
    v: 2,
    stream: { kind: "position", id: position },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(500)),
    commandId: command(`apply-${topology}`),
    payload: {
      topology: made(topologyName(topology)),
      topologyVersion: 1,
      key: made(parsePositionKey(`payments/${role}`)),
      team: made(parseTeamPath("payments")),
      role: made(roleName(role)),
      origin: { kind: "apply" },
    },
  };
}

/** The PositionRetired a re-apply to `topologyVersion` would have recorded for a position never bound. */
export function retired(position: string, topologyVersion = 2): PositionRetired {
  return {
    type: "PositionRetired",
    v: 1,
    stream: { kind: "position", id: position },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(800 + topologyVersion)),
    commandId: command(`retire-${position}-${topologyVersion}`),
    payload: { topologyVersion },
  };
}

/** The SessionBound an earlier report-in would have recorded, binding `position` at `generation`. */
export function bound(position: string, generation: number): SessionBound {
  return {
    type: "SessionBound",
    v: 4,
    stream: { kind: "position", id: position },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(600 + generation)),
    commandId: command(`report-${position}-${generation}`),
    payload: {
      generation,
      boundBy: { kind: "enrolment_code", id: made(enrolmentCodeId(`code-${position}-${generation}`)) },
      charterVersion: 1,
    },
  };
}

/**
 * The DeliveryCreated a send would have recorded for `delivery`, to
 * `recipient`, from the lead directing it: what a world gives when it needs
 * deliveries in the log without sending each.
 */
export function deliveryCreated(
  delivery: string,
  recipient: DeliveryRecipient<"owner">,
  message = `message-${delivery}`,
): DeliveryCreated {
  return {
    type: "DeliveryCreated",
    v: 2,
    stream: { kind: "delivery", id: delivery },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(5_000)),
    commandId: command(`send-${message}`),
    payload: {
      message: made(messageId(message)),
      recipient,
      sender: { kind: "position", position: LEAD, generation: 1 },
      kind: "direct",
      stamp: {
        actedAs: "position",
        topology: BUILD,
        topologyVersion: 1,
        membership: { role: made(roleName("lead")), team: made(parseTeamPath("payments")) },
        grantKind: "direct",
      },
      bodyBytes: 12,
    },
  };
}

/** A delivery's id, for a test. */
export function delivery(id: string): DeliveryId {
  return made(deliveryId(id));
}

/** Bytes read as the UTF-8 text they hold, as the body's reader reads them, and any other value as it is. */
function asText(value: SqlValue): SqlValue {
  return value instanceof Uint8Array ? new TextDecoder("utf-8", { ignoreBOM: true }).decode(value) : value;
}
