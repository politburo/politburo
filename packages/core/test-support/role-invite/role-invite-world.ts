import type { CommandId, NewEvent, StoredEvent } from "../../src/event/event.ts";
import type { CallContext } from "../../src/handler/call-context.ts";
import type { Host } from "../../src/host/host.ts";
import type { Loaded } from "../../src/model/model.ts";
import type { Position } from "../../src/position/position.ts";
import type { PositionId } from "../../src/position-id/position-id.ts";
import type { Result } from "../../src/result/result.ts";
import type {
  IssueRoleInvite,
  RedeemRoleInviteError,
  RoleInvite,
  RoleInviteIssueError,
} from "../../src/role-invite/role-invite.ts";
import type { IssuedRoleInvite, RedeemedRoleInvite } from "../../src/role-invite/role-invite-handlers.ts";
import type { RoleInviteId } from "../../src/role-invite-id/role-invite-id.ts";
import type { SqlValue } from "../../src/storage/storage.ts";
import { instant } from "../../src/time/time.ts";
import type { ApplyRefusal } from "../../src/topology/apply-refusal.ts";
import { KEY } from "../enrolment-code/enrolment-code-world.ts";
import { FakeSecrets } from "../fake-secrets.ts";
import { createHarness } from "../harness.ts";
import { command, GIVEN_AT, made } from "../topology/topology-world.ts";

// Given an applied topology, when an invite is issued or redeemed, then the
// result and the log. Each step is its own call through the harness, so the
// core is loaded afresh each time. The invite's operations are not on the
// core's entry point until they have routes, so each call loads their module
// beside it.

type Loaded_ = {
  readonly core: typeof import("../../src/index.ts");
  readonly invites: typeof import("../../src/role-invite/role-invite-handlers.ts");
  readonly model: typeof import("../../src/role-invite/role-invite.ts");
};

/** A lead, three workers and a dev in a sub-team, in `payments` of topology `build`. */
export const TEAM = {
  topology: "build",
  teams: {
    payments: {
      lead: { role: "lead" },
      worker: { role: "worker", count: 3 },
      teams: { web: { dev: { role: "worker" } } },
    },
  },
} as const;

export interface RoleInviteWorld {
  /** Applies `document` as `ada`, who becomes its first owner; positions get the ids `position-1` on, in key order. */
  apply(document?: object, owner?: string): Promise<Result<readonly StoredEvent[], ApplyRefusal>>;
  /** Appends events to their streams, recorded at `GIVEN_AT`, as if earlier commands had decided them. */
  given(...events: readonly NewEvent[]): Promise<void>;
  /** Appends events to their streams, recorded at the time given. */
  record(events: readonly NewEvent[], recordedAt: StoredEvent["recordedAt"]): Promise<void>;
  issue(command: IssueRoleInvite, context: CallContext): Promise<Result<IssuedRoleInvite, RoleInviteIssueError>>;
  redeem(
    command: { readonly commandId: CommandId; readonly invite: RoleInviteId },
    context: CallContext,
  ): Promise<Result<RedeemedRoleInvite, RedeemRoleInviteError>>;
  load(id: RoleInviteId): Promise<Loaded<RoleInvite>>;
  loadPosition(id: PositionId): Promise<Loaded<Position>>;
  /** The whole log, in log order. */
  log(): Promise<readonly StoredEvent[]>;
  /** Every value of every table, for a search for what must not be stored. */
  everyValue(): Promise<readonly SqlValue[]>;
  dispose(): void;
}

/**
 * A world whose host holds the secrets given, or the credential key alone
 * when none are. A rest parameter, so an explicit `undefined` is not read as
 * the key.
 */
export function roleInviteWorld(...given: readonly [] | readonly [ReadonlyMap<string, string>]): RoleInviteWorld {
  const secrets = given.length === 0 ? new Map([["credential_key", KEY]]) : given[0];
  const harness = createHarness({ secrets: new FakeSecrets(secrets) });
  const modules = async (): Promise<Loaded_> => ({
    core: await import("../../src/index.ts"),
    invites: await import("../../src/role-invite/role-invite-handlers.ts"),
    model: await import("../../src/role-invite/role-invite.ts"),
  });

  function call<T>(
    run: (
      loaded: Loaded_,
      host: Parameters<Loaded_["invites"]["issueRoleInvite"]>[0] & Pick<Host, "notify" | "wake">,
    ) => Promise<T>,
  ): Promise<T> {
    return harness.call(modules, async (loaded, host) => {
      await loaded.core.openWorkspace(host.storage, { at: GIVEN_AT });
      return run(loaded, host);
    });
  }

  function record(events: readonly NewEvent[], recordedAt: StoredEvent["recordedAt"]): Promise<void> {
    return call(({ core }, { storage }) =>
      storage.transaction(async (tx) => {
        for (const event of events) {
          const version = (await core.readStream(tx, event.stream)).length;
          const appended = await core.appendEvents(tx, {
            stream: event.stream,
            expectedVersion: version,
            recordedAt,
            events: [event],
          });
          if (!appended.ok) throw new Error(`Given events did not append: ${appended.error.code}`);
        }
      }),
    );
  }

  return {
    apply: (document = TEAM, owner = "ada") =>
      call(({ core }, { storage, notify, wake }) =>
        core
          .applyTopology(
            { storage, notify, wake },
            {
              command: {
                commandId: command("apply"),
                topology: made(core.topologyName("build")),
                baseVersion: 0,
                document,
                appliedBy: { kind: "person", id: owner },
              },
              context: positionsAt(500),
            },
          )
          .then((applied) => (applied.ok ? { ok: true as const, value: applied.value.events } : applied)),
      ),
    given: (...events) => record(events, GIVEN_AT),
    record,
    issue: (command, context) => call(({ invites }, host) => invites.issueRoleInvite(host, { command, context })),
    redeem: (command, context) => call(({ invites }, host) => invites.redeemRoleInvite(host, { command, context })),
    load: (id) =>
      call(({ core, model }, { storage }) => storage.transaction((tx) => core.load(tx, model.RoleInvite, id))),
    loadPosition: (id) =>
      call(({ core }, { storage }) => storage.transaction((tx) => core.load(tx, core.Position, id))),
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

/** A call context at a time, whose new ids are `position-1`, `position-2` and so on. */
function positionsAt(milliseconds: number): CallContext {
  return counting(milliseconds, "position");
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
