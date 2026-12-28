import type { StoredEvent } from "../../src/event/event.ts";
import type { CallContext } from "../../src/handler/call-context.ts";
import type { Contact } from "../../src/last-heard/last-heard.ts";
import type { Loaded } from "../../src/model/model.ts";
import type { Position } from "../../src/position/position.ts";
import type { PositionId } from "../../src/position-id/position-id.ts";
import type { PositionListPage } from "../../src/position-list/position-list.ts";
import type { Result } from "../../src/result/result.ts";
import type {
  IssueStandingInvite,
  JoinStandingInvite,
  JoinStandingInviteError,
  RevokeStandingInvite,
  RevokeStandingInviteError,
  StandingInvite,
  StandingInviteIssueError,
} from "../../src/standing-invite/standing-invite.ts";
import type { IssuedStandingInvite, JoinedStandingInvite } from "../../src/standing-invite/standing-invite-handlers.ts";
import type { StandingInviteId } from "../../src/standing-invite-id/standing-invite-id.ts";
import type { StandingInviteListPage } from "../../src/standing-invite-list/standing-invite-list.ts";
import type { SqlValue } from "../../src/storage/storage.ts";
import { instant } from "../../src/time/time.ts";
import type { ApplyRefusal } from "../../src/topology/apply-refusal.ts";
import type { TopologyName } from "../../src/topology-document/topology-names.ts";
import { KEY } from "../enrolment-code/enrolment-code-world.ts";
import type { FakeHost } from "../fake-host.ts";
import { FakeIdentity } from "../fake-identity.ts";
import { FakeSecrets } from "../fake-secrets.ts";
import { createHarness } from "../harness.ts";
import { TEAM } from "../role-invite/role-invite-world.ts";
import { command, GIVEN_AT, made } from "../topology/topology-world.ts";

// Given an applied topology, when a standing invite is issued, revoked or
// joined, then the result and the log. Each step is its own call through
// the harness, so the core is loaded afresh each time, as the role invite's
// world does. The host's identity is the test's, so it can say the issuer no
// longer signs in, or that the directory does not answer.

type Loaded_ = {
  readonly core: typeof import("../../src/index.ts");
  readonly invites: typeof import("../../src/standing-invite/standing-invite-handlers.ts");
  readonly model: typeof import("../../src/standing-invite/standing-invite.ts");
  readonly list: typeof import("../../src/standing-invite-list/standing-invite-list.ts");
  readonly positions: typeof import("../../src/position-list/position-list.ts");
};

export interface StandingInviteWorld {
  /** The host's identity, for the test to say who signs in. */
  readonly identity: FakeIdentity;
  /**
   * Applies `document` as `ada`, who becomes its first owner, over the version
   * `baseVersion`, 0 for the first apply; positions get the ids `position-1`
   * on, in key order.
   */
  apply(document?: object, baseVersion?: number): Promise<Result<readonly StoredEvent[], ApplyRefusal>>;
  issue(
    command: IssueStandingInvite,
    context: CallContext,
  ): Promise<Result<IssuedStandingInvite, StandingInviteIssueError>>;
  revoke(command: RevokeStandingInvite, context: CallContext): Promise<Result<void, RevokeStandingInviteError>>;
  join(
    command: Omit<JoinStandingInvite, "positions" | "chain" | "topology">,
    context: CallContext,
  ): Promise<Result<JoinedStandingInvite, JoinStandingInviteError>>;
  /** Records a contact from a position's session, as a caller rule would. */
  heard(contact: Contact): Promise<void>;
  load(id: StandingInviteId): Promise<Loaded<StandingInvite>>;
  loadPosition(id: PositionId): Promise<Loaded<Position>>;
  /** The owner's list of the topology's standing invites, one page of its most. */
  invites(topology: TopologyName): Promise<StandingInviteListPage>;
  /** The topology's position list, one page of its most. */
  positions(topology: TopologyName): Promise<PositionListPage>;
  /** The whole log, in log order. */
  log(): Promise<readonly StoredEvent[]>;
  /** A call of the test's own on the host, for a step no other method takes, such as a handler of its own. */
  within<T>(run: (host: FakeHost) => Promise<T>): Promise<T>;
  /** Every value of every table, for a search for what must not be stored. */
  everyValue(): Promise<readonly SqlValue[]>;
  dispose(): void;
}

export function standingInviteWorld(): StandingInviteWorld {
  const identity = new FakeIdentity();
  const harness = createHarness({ secrets: new FakeSecrets(new Map([["credential_key", KEY]])), identity });
  const modules = async (): Promise<Loaded_> => ({
    core: await import("../../src/index.ts"),
    invites: await import("../../src/standing-invite/standing-invite-handlers.ts"),
    model: await import("../../src/standing-invite/standing-invite.ts"),
    list: await import("../../src/standing-invite-list/standing-invite-list.ts"),
    positions: await import("../../src/position-list/position-list.ts"),
  });

  function call<T>(run: (loaded: Loaded_, host: FakeHost) => Promise<T>): Promise<T> {
    return harness.call(modules, async (loaded, host) => {
      await loaded.core.openWorkspace(host.storage, { at: GIVEN_AT });
      return run(loaded, host);
    });
  }

  return {
    identity,
    apply: (document = TEAM, baseVersion = 0) =>
      call(({ core }, { storage, notify, wake }) =>
        core
          .applyTopology(
            { storage, notify, wake },
            {
              command: {
                commandId: command(`apply-${baseVersion}`),
                topology: made(core.topologyName("build")),
                baseVersion,
                document,
                appliedBy: { kind: "person", id: "ada" },
              },
              context: counting(500 + baseVersion, `position${baseVersion === 0 ? "" : `-${baseVersion}`}`),
            },
          )
          .then((applied) => (applied.ok ? { ok: true as const, value: applied.value.events } : applied)),
      ),
    issue: (command, context) => call(({ invites }, host) => invites.issueStandingInvite(host, { command, context })),
    revoke: (command, context) => call(({ invites }, host) => invites.revokeStandingInvite(host, { command, context })),
    join: (command, context) => call(({ invites }, host) => invites.joinStandingInvite(host, { command, context })),
    heard: (contact) => call(({ core }, { storage }) => storage.transaction((tx) => core.recordContact(tx, contact))),
    load: (id) =>
      call(({ core, model }, { storage }) => storage.transaction((tx) => core.load(tx, model.StandingInvite, id))),
    loadPosition: (id) =>
      call(({ core }, { storage }) => storage.transaction((tx) => core.load(tx, core.Position, id))),
    invites: (topology) =>
      call(({ list }, { storage }) =>
        storage.transaction((tx) =>
          list.readStandingInviteList(tx, { topology, after: 0, limit: list.STANDING_INVITE_LIST_PAGE_MAX }),
        ),
      ),
    positions: (topology) =>
      call(({ positions }, { storage }) =>
        storage.transaction((tx) =>
          positions.readPositionList(tx, { topology, after: 0, limit: positions.POSITION_LIST_PAGE_MAX }),
        ),
      ),
    within: (run) => call((_loaded, host) => run(host)),
    log: () =>
      call(({ core }, { storage }) =>
        storage.transaction(async (tx) => {
          const all: StoredEvent[] = [];
          for (;;) {
            const page = await core.readLog(tx, { after: all.at(-1)?.sequence ?? 0, limit: 100 });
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

/** A call context at a time, whose new ids are `<prefix>-1`, `<prefix>-2` and so on. */
export function counting(milliseconds: number, prefix: string): CallContext {
  let issued = 0;
  return {
    now: made(instant(milliseconds)),
    newId: () => {
      issued += 1;
      return `${prefix}-${issued}`;
    },
  };
}
