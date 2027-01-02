import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { Host } from "../src/host/host.ts";
import { unavailableNotificationOverrides } from "../src/notification-overrides/notification-overrides.ts";
import { silentPushNotices } from "../src/push-notices/push-notices.ts";
import { err } from "../src/result/result.ts";
import {
  refuseTransactionControl,
  type SqlValue,
  type Storage,
  type StorageRow,
  type StorageTransaction,
} from "../src/storage/storage.ts";
import { FakeIdentity } from "./fake-identity.ts";
import { FakeNotify } from "./fake-notify.ts";
import { FakePageHints } from "./fake-page-hints.ts";
import { FakeProviders } from "./fake-providers.ts";
import { FakeRunner } from "./fake-runner.ts";
import { FakeSecrets } from "./fake-secrets.ts";
import { FakeTellPeople } from "./fake-tell-people.ts";
import { FakeWake } from "./fake-wake.ts";

/** A whole fake host, each part with its fake's own type, so a test can set it up and read what it recorded. */
export type FakeHost = Required<Host> & {
  readonly storage: FakeHostStorage;
  readonly wake: FakeWake;
  readonly notify: FakeNotify;
  readonly pageHints: FakePageHints;
  readonly tellPeople: FakeTellPeople;
  readonly identity: FakeIdentity;
  readonly secrets: FakeSecrets;
  readonly runner: FakeRunner;
  readonly providers: FakeProviders;
};

/** The parts of a fake host that are not its storage. */
export type FakeHostParts = Omit<FakeHost, "storage">;

/**
 * A fake host over `storage`. Each other part is a fresh fake unless one is
 * given: the secrets hold none, nobody is signed in, no telling
 * reaches anyone, the runner refuses
 * every request, as a host with no runner does, and no provider offers a
 * wake, as `noProviders` does.
 */
export function fakeHost(storage: FakeHostStorage, parts: Partial<FakeHostParts> = {}): FakeHost {
  return { storage, ...fakeHostParts(), ...parts };
}

/** Fresh fakes for every part of a host but its storage. */
export function fakeHostParts(): FakeHostParts {
  return {
    wake: new FakeWake(),
    notify: new FakeNotify(),
    pageHints: new FakePageHints(),
    notificationOverrides: unavailableNotificationOverrides,
    pushNotices: silentPushNotices,
    tellPeople: new FakeTellPeople(),
    identity: new FakeIdentity(),
    secrets: new FakeSecrets(),
    runner: new FakeRunner(() => err({ code: "runner_not_available" })),
    providers: new FakeProviders(),
  };
}

/**
 * The fake host's storage: a local SQLite file through node:sqlite. Each
 * instance opens its own connection, so a fresh instance over the same file
 * sees only what an earlier one committed, as a hibernated Durable Object would.
 */
export class FakeHostStorage implements Storage {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
  }

  // One connection runs one transaction at a time, as a Durable Object's input
  // gate does: a transaction started while another awaits waits its turn.
  #queue: Promise<unknown> = Promise.resolve();

  transaction<T>(work: (tx: StorageTransaction) => Promise<T>): Promise<T> {
    const next = this.#queue.then(
      () => this.#run(work),
      () => this.#run(work),
    );
    this.#queue = next;
    return next;
  }

  async #run<T>(work: (tx: StorageTransaction) => Promise<T>): Promise<T> {
    const db = this.#db;
    // A flag of this handle, not db.isTransaction: by the time a stale handle
    // is used, a later transaction may be open, and SQLite would otherwise run
    // the statement inside it, or commit it by itself.
    let ended = false;
    const live = (sql: string): void => {
      if (ended) throw new Error("This transaction has ended; its handle can no longer be used");
      refuseTransactionControl(sql);
    };
    const tx: StorageTransaction = {
      async exec(sql, params) {
        live(sql);
        db.prepare(sql).run(...params.map(toInput));
      },
      async query(sql, params) {
        live(sql);
        return db
          .prepare(sql)
          .all(...params.map(toInput))
          .map(toRow);
      },
    };
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = await work(tx);
      ended = true;
      db.exec("COMMIT");
      return result;
    } catch (error) {
      // Not catch-and-continue: the transaction is undone and the error goes on.
      // SQLite may already have ended it on some I/O errors (OR ROLLBACK is
      // refused before it runs), and a second rollback would replace the real
      // error with its own.
      ended = true;
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }
}

function toInput(value: SqlValue): SQLInputValue {
  return value;
}

// Built with Object.fromEntries, because assigning to a plain object would send
// a column named __proto__ to the prototype setter instead of keeping it.
function toRow(record: Readonly<Record<string, unknown>>): StorageRow {
  return Object.fromEntries(Object.entries(record).map(([column, value]) => [column, toSqlValue(column, value)]));
}

function toSqlValue(column: string, value: unknown): SqlValue {
  if (typeof value === "bigint") throw new Error(`Column ${column} returned a bigint, which the core never stores`);
  if (value === null || typeof value === "string" || typeof value === "number" || value instanceof Uint8Array) {
    return value;
  }
  throw new Error(`Column ${column} returned an unexpected ${typeof value}`);
}
