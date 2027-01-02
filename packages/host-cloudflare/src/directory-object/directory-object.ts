import { DurableObject } from "cloudflare:workers";
import {
  isPersonId,
  PERSON_WORKSPACES_MAX,
  type RaisesLimits,
  Secret,
  type SqlValue,
  type StorageRow,
  type StorageTransaction,
  unreachable,
} from "@politburo/core";
import { InboxReports } from "../browser-inbox/reports.ts";
import { discover, type Progress } from "../browser-sign-in/discovery.ts";
import { BROWSER_TABLES, PASSKEY_TABLES } from "../browser-sign-in/schema.ts";
import { DurableObjectStorageAdapter } from "../durable-object-storage/durable-object-storage.ts";
import { logFault, routeUnknown } from "../host-answer/host-answer.ts";
import type { PageReader } from "../page-sockets/page-sockets.ts";
import { workspaceId } from "../workspace-id/workspace-id.ts";
import type { MembershipReport } from "../workspace-object/membership-report.ts";
import { inboxCandidates } from "./inbox-candidates.ts";
import { NEXT_MS, needsFill, notePending, probeBatch, RETRY_MS, takeBatch } from "./membership-fill.ts";
import { PUSH_TABLES } from "./push-storage.ts";

/** The name the deployment's one directory is got by. */
export const DIRECTORY_NAME = "deployment";

/**
 * A person the directory holds, as identity reads them: their generation,
 * whether they were removed, how many workspaces they may make, and whether
 * a topology in a workspace they made may raise the limits on sending above
 * their defaults (#470), both of which the deployment's owner sets.
 */
export type DirectoryPerson = {
  readonly generation: number;
  readonly removed: boolean;
  readonly workspaces: number;
  readonly raisesLimits: RaisesLimits;
};

/** What the deployment's owner lets a person do: make up to `workspaces` workspaces, and whether their topologies may raise the limits. */
export type Allowance = { readonly workspaces: number; readonly raisesLimits: RaisesLimits };

/**
 * A workspace the directory has noted: who made it, where that is someone
 * other than the deployment's owner, and whether a topology was applied
 * there. An absent maker means the owner, the only one who can make a
 * workspace until the step with who may make a workspace, and so the maker of
 * every workspace made before the note existed (the owners' ruling on PR
 * #409). `opened` is set once an apply there was answered 200, or by a note
 * made where the workspace's own storage says a topology is applied: identity
 * writes the note before an apply, bind or unbind by the owner or a person
 * the directory holds reaches the core, so a refused call can leave one, and
 * only the mark says a topology is there (the lead's ruling on PR #439).
 * `opened` false says only that no topology is known to be applied there: a
 * workspace applied to before the mark existed, or whose mark could not be
 * written, reads false until its next apply, bind or unbind (#420 part 3c).
 */
export type DirectoryWorkspace = { readonly maker?: string; readonly opened: boolean };

/**
 * What the workspace's own storage says when a call notes it: a topology
 * applied there, or none yet (#420 part 3c). A note that says applied marks
 * the workspace opened, so one applied to before the mark existed gets it at
 * its next apply, bind or unbind.
 */
export type NotedTopology = "applied" | "none";

/** A person `addPerson` made, or found under the command id: the name is the one the directory keeps, which a retry under another name does not change. */
export type AddedPerson = {
  readonly id: string;
  readonly name: string;
  readonly generation: number;
  /** Whether the person was removed since: only a retry under an earlier add's command id finds one so. */
  readonly removed: boolean;
  /**
   * The allowance the add that made the person was sent with (#470), which a
   * retry is compared with: not the person's allowance now, so the add run
   * again after a `person allow` still finds its person. Absent for an add a
   * directory from before #470 part 4 recorded, which kept none.
   */
  readonly sentWith?: Allowance;
};

/**
 * What `setAllowance` gives: the person's allowance as it now is, or why
 * nothing was set (#470).
 */
export type SetAllowance =
  | { readonly kind: "set"; readonly id: string; readonly name: string; readonly allowance: Allowance }
  | { readonly kind: "refused"; readonly code: "person_unknown" | "person_removed" | "command_id_reused" };

/**
 * What `renewPerson` gives: the person at their new generation, who is never
 * one removed, or why nothing was renewed.
 */
export type RenewedPerson =
  | { readonly kind: "renewed"; readonly id: string; readonly name: string; readonly generation: number }
  | { readonly kind: "refused"; readonly code: "person_unknown" | "person_removed" | "command_id_reused" };

/** A person as `person list` shows them: their id, the name shown, whether they were removed, and their allowance. */
export type ListedPerson = {
  readonly id: string;
  readonly name: string;
  readonly removed: boolean;
  readonly allowance: Allowance;
};

/** A workspace as `person list` reads it from the directory: its name, its maker where not the owner, and whether it is opened. */
export type ListedWorkspace = { readonly name: string } & DirectoryWorkspace;

// The schema, as steps applied in order and recorded with their text. A
// released step is never edited: the open stops on a difference, as the
// core's does, and a change is a step added after the last.
const SCHEMA_STEPS: readonly (readonly string[])[] = [
  [
    `CREATE TABLE people (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      generation INTEGER NOT NULL CHECK (generation >= 1),
      removed INTEGER NOT NULL CHECK (removed IN (0, 1)),
      workspaces INTEGER NOT NULL CHECK (workspaces >= 0)
    ) STRICT`,
  ],
  // The note of each workspace a role may be bound in (#420 part 3b), written
  // before the owner's or a held person's apply, bind or unbind reaches the
  // core, so removal can find every workspace it must look in.
  [
    `CREATE TABLE workspaces (
      name TEXT PRIMARY KEY,
      maker TEXT CHECK (maker IS NULL OR length(maker) > 0),
      opened INTEGER NOT NULL DEFAULT 0 CHECK (opened IN (0, 1))
    ) STRICT`,
  ],
  // Which command added which person (#462 part 2), so `add_person` sent
  // again after a lost answer finds the person the first call made, and the
  // owner is given a token that works rather than a second person. It holds
  // the person's id alone: a token is computed, never kept.
  [
    `CREATE TABLE people_added (
      command_id TEXT PRIMARY KEY CHECK (length(command_id) > 0),
      person TEXT NOT NULL REFERENCES people (id)
    ) STRICT`,
  ],
  // Which command renewed which person's token (#462 part 3), so
  // `renew_person` sent again after a lost answer gives back a token at the
  // generation the directory records rather than raise it again and end the
  // token the first call made. As for an add, no token is kept: it is
  // computed.
  [
    `CREATE TABLE people_renewed (
      command_id TEXT PRIMARY KEY CHECK (length(command_id) > 0),
      person TEXT NOT NULL REFERENCES people (id)
    ) STRICT`,
  ],
  // What the deployment's owner lets each person do (#470 part 4): beside
  // how many workspaces they may make, whether a topology in one they made
  // may raise the limits on sending, no for everyone until the owner says
  // yes. An add keeps the allowance it was sent with beside its command id,
  // which a retry is compared with; an add from before kept none, so its
  // columns are left empty, and a retry of it is given back whatever it is
  // sent with, since what it was sent with is not known: an add answered by
  // a directory from before, just after a deploy, is stored by it with no
  // allowance under its id. A change of allowance
  // keeps its command id with what it set, so a retry that arrives after a
  // later change undoes nothing.
  [
    "ALTER TABLE people ADD COLUMN raises_limits INTEGER NOT NULL DEFAULT 0 CHECK (raises_limits IN (0, 1))",
    "ALTER TABLE people_added ADD COLUMN workspaces INTEGER CHECK (workspaces IS NULL OR workspaces >= 0)",
    "ALTER TABLE people_added ADD COLUMN raises_limits INTEGER CHECK (raises_limits IS NULL OR raises_limits IN (0, 1))",
    `CREATE TABLE allowances_set (
      command_id TEXT PRIMARY KEY CHECK (length(command_id) > 0),
      person TEXT NOT NULL REFERENCES people (id),
      workspaces INTEGER CHECK (workspaces IS NULL OR workspaces >= 0),
      raises_limits INTEGER CHECK (raises_limits IS NULL OR raises_limits IN (0, 1)),
      CHECK (workspaces IS NOT NULL OR raises_limits IS NOT NULL)
    ) STRICT`,
  ],
  // A person's claim of a name before their first apply there (#470 part
  // 5): the claim's id, which a release must name, when it was made or last
  // renewed, and whether it was released. A row from before, and a row the
  // deployment owner's note wrote before their apply, hold no time, and read
  // as a claim long lapsed.
  [
    "ALTER TABLE workspaces ADD COLUMN claim_id TEXT CHECK (claim_id IS NULL OR length(claim_id) > 0)",
    "ALTER TABLE workspaces ADD COLUMN claimed_at INTEGER CHECK (claimed_at IS NULL OR claimed_at >= 0)",
    "ALTER TABLE workspaces ADD COLUMN released INTEGER NOT NULL DEFAULT 0 CHECK (released IN (0, 1))",
    "CREATE INDEX workspaces_by_maker ON workspaces (maker) WHERE maker IS NOT NULL",
  ],
  BROWSER_TABLES,
  PASSKEY_TABLES,
  // #634 step 2. Hints are keyed by immutable person id, including people
  // outside the directory. A membership report can be empty at revision zero.
  // Compare with empty text directly. SQLite length stops at a leading NUL.
  [
    `CREATE TABLE inbox_membership (
      person TEXT NOT NULL CHECK (person <> ''),
      workspace TEXT NOT NULL REFERENCES workspaces(name),
      PRIMARY KEY (person, workspace)
    ) STRICT`,
    "CREATE INDEX inbox_by_workspace ON inbox_membership (workspace, person)",
    `CREATE TABLE inbox_report (
      workspace TEXT PRIMARY KEY REFERENCES workspaces(name),
      state TEXT NOT NULL,
      revision INTEGER,
      CHECK ((state IN ('pending', 'absent') AND revision IS NULL)
          OR (state = 'reported' AND revision IS NOT NULL AND revision >= 0))
    ) STRICT`,
    "CREATE INDEX inbox_pending ON inbox_report (workspace) WHERE state = 'pending'",
    `CREATE TABLE inbox_fill (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      after_name TEXT,
      retry_after TEXT,
      scanned INTEGER NOT NULL CHECK (scanned IN (0, 1))
    ) STRICT`,
  ],
  PUSH_TABLES,
];

/**
 * How long a claim not opened and not released counts against its maker's
 * number and holds its name against anyone else (#470 part 5): far longer
 * than an apply runs, so a lost release or a lost opened mark costs a place
 * only this long.
 */
export const CLAIM_HOLDS_MS: number = 10 * 60 * 1000;

/**
 * Who made a workspace's first apply, which the mark after it carries (#470
 * part 5): the deployment's owner, or the person whose claim it waited for.
 */
export type FirstApply = { readonly by: "owner" } | { readonly by: "person"; readonly person: string };

/**
 * What a claim of a name gives (#470 part 5). `claimed` says the claim is
 * held under the id it was sent with, so the workspace's object releases it
 * if no topology is applied; `go_on` says the name is opened already, by the
 * claimant or, where the workspace's storage holds a topology, by anyone,
 * so the apply goes on with nothing to release. The refusals write nothing:
 * `not_allowed` for a person the directory does not hold, removed, or
 * allowed none, answered `route_unknown` as before; `allowance_reached`
 * where the claim would take them past their number; `name_taken` where
 * someone else holds the name.
 */
export type WorkspaceClaim =
  | { readonly kind: "claimed" }
  | { readonly kind: "go_on" }
  | { readonly kind: "refused"; readonly code: "not_allowed" | "allowance_reached" | "name_taken" };

/**
 * The deployment's directory of its people (#420): one Durable Object for
 * the whole deployment, beside the workspaces, backed by its own SQLite and
 * got by {@link DIRECTORY_NAME}.
 *
 * It holds each person the deployment's owner added: an id it makes and
 * never gives twice, and never one equal to `OWNER_PERSON_ID`, since the core
 * compares a person's id as text; the name shown; a generation, which removal
 * and renewal raise so that every token issued before reads as nobody;
 * whether they were removed; how many workspaces they may make, and whether
 * a topology in one they made may raise the limits on sending. A person's token
 * is computed from their id and generation, never stored. Push signing and
 * subscription material stays in the directory.
 *
 * Workspace objects reach it by RPC. Membership reports are internal
 * discovery hints. Its `fetch` answers 404 `route_unknown`.
 */
export class DirectoryObject extends DurableObject {
  readonly storage: DurableObjectStorageAdapter;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.storage = new DurableObjectStorageAdapter(ctx.storage);
  }

  // Only scheduling hints survive between requests. No mail, counts or access decisions.
  readonly #inboxes = new Map<string, { readonly progress: Progress | undefined }>();
  readonly #reports = new InboxReports();

  async browserInbox(request: Request): Promise<Response> {
    const { browserSession } = await import("../browser-sign-in/directory-sign-in.ts");
    const { serveInbox } = await import("../browser-inbox/browser-inbox.ts");
    return serveInbox(request, {
      session: () => this.#open(() => browserSession({ sql: this.ctx.storage.sql, env: this.env }, request)),
      candidates: async (person) => ({
        ...(await this.#openWithProgress(async (tx) => {
          const value = await inboxCandidates(tx, person);
          return { value, unfinished: !value.settled };
        })),
        owner: person === this.env.OWNER_PERSON_ID,
      }),
      turns: this.#inboxes,
      reports: this.#reports,
      workspaces: this.env.WORKSPACE,
    });
  }

  override async fetch(_request: Request): Promise<Response> {
    return routeUnknown();
  }

  // Load the sign-in code only on a browser call. Importing the library
  // eagerly made unrelated requests pay for its initialization.
  // Internal RPC only. Keep the library's SQL calls inside the same storage
  // transaction as the directory checks, including the link consumption and
  // session insert.
  async issueBrowserLink(request: Request): Promise<Response> {
    const { issue } = await import("../browser-sign-in/directory-sign-in.ts");
    return this.#open(async () => {
      const token = await issue({ sql: this.ctx.storage.sql, env: this.env }, request);
      return token ? new Response(token.reveal()) : new Response(null, { status: 401 });
    });
  }

  async redeemBrowserLink(request: Request): Promise<Response> {
    const { redeem } = await import("../browser-sign-in/directory-sign-in.ts");
    return this.#open(async () => {
      const cookie = await redeem({ sql: this.ctx.storage.sql, env: this.env }, request);
      return cookie
        ? new Response(null, { headers: { "set-cookie": cookie.reveal() } })
        : new Response(null, { status: 401 });
    });
  }

  async authenticationOptions(request: Request): Promise<Response> {
    const { authenticationOptions } = await import("../browser-sign-in/passkey-sign-in.ts");
    return this.#open(() => authenticationOptions({ sql: this.ctx.storage.sql, env: this.env }, request));
  }

  async signInWithPasskey(request: Request): Promise<Response> {
    const { authenticationBody, authenticate } = await import("../browser-sign-in/passkey-sign-in.ts");
    const body = await authenticationBody(request);
    if (!body) return new Response(null, { status: 400 });
    return this.#open(() => authenticate({ sql: this.ctx.storage.sql, env: this.env }, { request, body }));
  }

  async passkeyForm(request: Request): Promise<{ readonly person: string; readonly proof: string } | undefined> {
    const { browserSession } = await import("../browser-sign-in/directory-sign-in.ts");
    const { digest } = await import("../browser-sign-in/browser-sign-in.ts");
    return this.#open(async () => {
      const session = await browserSession({ sql: this.ctx.storage.sql, env: this.env }, request);
      if (!session) return undefined;
      const proof = await digest(
        new Secret(JSON.stringify(["manage-passkeys", new URL(request.url).origin, session.id])),
      );
      return { person: session.person, proof };
    });
  }

  async registrationOptions(request: Request): Promise<Response> {
    const { registrationOptions } = await import("../browser-sign-in/passkeys.ts");
    return this.#open(() => registrationOptions({ sql: this.ctx.storage.sql, env: this.env }, request));
  }

  async registerPasskey(request: Request): Promise<Response> {
    const { registrationBody, registerPasskey } = await import("../browser-sign-in/passkeys.ts");
    const body = await registrationBody(request);
    if (!body) return new Response(null, { status: 400 });
    return this.#open(() => registerPasskey({ sql: this.ctx.storage.sql, env: this.env }, { request, body }));
  }

  async listPasskeys(request: Request): Promise<readonly { readonly id: string; readonly name: string }[] | undefined> {
    const { listPasskeys } = await import("../browser-sign-in/passkeys.ts");
    return this.#open(() => listPasskeys({ sql: this.ctx.storage.sql, env: this.env }, request));
  }

  async removePasskey(request: Request, id: string): Promise<boolean> {
    const { removePasskey } = await import("../browser-sign-in/passkeys.ts");
    return this.#open(() => removePasskey({ sql: this.ctx.storage.sql, env: this.env }, { request, id }));
  }

  // Only a scheduling hint. Eviction starts discovery over. Bound the number of
  // interrupted searches, and never trust a cached admission on the next call.
  readonly #searches = new Map<string, { readonly progress: Progress | undefined }>();

  async browserWorkspaces(request: Request): Promise<
    | {
        readonly person: string;
        readonly workspaces: readonly string[];
        readonly unconfirmed: readonly string[];
        readonly retry: boolean;
      }
    | undefined
  > {
    const { browserSession } = await import("../browser-sign-in/directory-sign-in.ts");
    const current = () => this.#open(() => browserSession({ sql: this.ctx.storage.sql, env: this.env }, request));
    const session = await current();
    if (!session) return undefined;
    // Reserve this turn before any directory or workspace read. A later
    // request supersedes it even if that request has no progress to keep.
    const progressBefore =
      new URL(request.url).search === "?retry=1" ? this.#searches.get(session.id)?.progress : undefined;
    const turn = { progress: progressBefore };
    this.#searches.delete(session.id);
    const oldest = this.#searches.keys().next();
    if (this.#searches.size >= 64 && !oldest.done) this.#searches.delete(oldest.value);
    this.#searches.set(session.id, turn);
    const start = progressBefore ?? { admitted: [], pending: await this.notedWorkspaces(), unconfirmed: [] };
    const progress = await discover(start, async (name) =>
      this.env.WORKSPACE.getByName(name).admitsViewer(session.person),
    );
    const valid = (await current())?.id === session.id;
    if (this.#searches.get(session.id) !== turn) return undefined;
    this.#searches.delete(session.id);
    if (!valid) return undefined;
    const retry = progress.pending.length > 0;
    if (retry) this.#searches.set(session.id, { progress });
    return { person: session.person, workspaces: progress.admitted, unconfirmed: progress.unconfirmed, retry };
  }

  async startPage(request: Request): Promise<PageReader | undefined> {
    const { browserSession, pageReader } = await import("../browser-sign-in/directory-sign-in.ts");
    return this.#open(async () => {
      const directory = { sql: this.ctx.storage.sql, env: this.env };
      const session = await browserSession(directory, request);
      return session ? pageReader(directory, session.id) : undefined;
    });
  }

  async currentPage(id: string): Promise<PageReader | undefined> {
    const { pageReader } = await import("../browser-sign-in/directory-sign-in.ts");
    return this.#open(() => pageReader({ sql: this.ctx.storage.sql, env: this.env }, id));
  }

  async browserTree(request: Request): Promise<Response> {
    const { browserSession } = await import("../browser-sign-in/directory-sign-in.ts");
    const { renderTree } = await import("../browser-inbox/render-tree.ts");
    return renderTree(request, {
      session: () => this.#open(() => browserSession({ sql: this.ctx.storage.sql, env: this.env }, request)),
      reports: this.#reports,
      workspaces: this.env.WORKSPACE,
    });
  }

  async browserViewer(request: Request): Promise<string | undefined> {
    const { viewer } = await import("../browser-sign-in/directory-sign-in.ts");
    return this.#open(() => viewer({ sql: this.ctx.storage.sql, env: this.env }, request));
  }

  /** The person the directory holds under `id`, or absent for an id it never gave. */
  async person(id: string): Promise<DirectoryPerson | undefined> {
    return this.#open(async (tx) => {
      const [row] = await tx.query("SELECT generation, removed, workspaces, raises_limits FROM people WHERE id = ?", [
        id,
      ]);
      return row === undefined ? undefined : personOf(row);
    });
  }

  /** The workspace the directory noted under `name`, or absent for one it never noted. */
  async workspace(name: string): Promise<DirectoryWorkspace | undefined> {
    return this.#open(async (tx) => {
      const [row] = await tx.query("SELECT maker, opened FROM workspaces WHERE name = ?", [name]);
      return row === undefined ? undefined : workspaceOf(row);
    });
  }

  /**
   * Only the workspace's own snapshot supplies its name. Return the revision
   * now held here, including on a retry after a lost acknowledgement.
   * A routing hint never changes who made the workspace or who may read it.
   */
  async receiveMembership({ workspace, revision, people }: MembershipReport): Promise<number> {
    if (typeof workspace !== "string" || !workspaceId(workspace).ok) throw new Error("Invalid membership workspace");
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("Invalid membership revision");
    if (!Array.isArray(people)) throw new Error("Invalid membership list");
    for (const person of people) {
      if (typeof person !== "string" || !isPersonId(person)) throw new Error("Invalid membership person id");
    }
    return this.#open(async (tx) => {
      const [known] = await tx.query(
        "SELECT revision FROM workspaces LEFT JOIN inbox_report ON workspace = name WHERE name = ?",
        [workspace],
      );
      if (known === undefined) {
        await tx.exec("INSERT INTO workspaces (name) VALUES (?)", [workspace]);
      } else if (known.revision !== null) {
        const held = known.revision;
        if (typeof held !== "number" || !Number.isSafeInteger(held) || held < 0)
          throw new Error("Invalid stored membership revision");
        if (held >= revision) return held;
      }

      const additions = new Set<string>(people);
      for (const { person } of await tx.query("SELECT person FROM inbox_membership WHERE workspace = ?", [workspace])) {
        if (typeof person !== "string") throw new Error("Invalid stored membership id");
        if (!additions.delete(person))
          await tx.exec("DELETE FROM inbox_membership WHERE workspace = ? AND person = ?", [workspace, person]);
      }
      for (const person of additions)
        await tx.exec("INSERT INTO inbox_membership (workspace, person) VALUES (?, ?)", [workspace, person]);
      await tx.exec(
        `INSERT INTO inbox_report (workspace, state, revision) VALUES (?, 'reported', ?)
         ON CONFLICT (workspace) DO UPDATE SET state = 'reported', revision = excluded.revision`,
        [workspace, revision],
      );
      return revision;
    });
  }

  /**
   * Notes the workspace `name`, made by the deployment's owner, unless it is
   * noted already, whose maker it keeps: who made a workspace is a fact, and
   * a second note changes it only to mark it opened, where `topology` says
   * one was applied there, which no note takes back. Safe to call again,
   * which is how a note an owner's apply could not write is written by the
   * next call that notes. An absent `topology` is a workspace object from
   * before part 3c of #420, which noted the name alone, while a deploy
   * settles: it says nothing of whether a topology is applied, so the note
   * leaves the mark as it is and the next note from a newer object fills it.
   * Its arguments stay positional, past the bound of two, since a workspace
   * object from before `now` was added calls it so while a deploy settles,
   * and an object in their place would read as a name that is not one.
   */
  async noteWorkspace(name: string, topology?: NotedTopology, now?: number): Promise<void> {
    checkWorkspaceName(name);
    switch (topology) {
      case "applied":
        await this.noteOpened(name);
        return;
      case undefined:
        await this.#note(name, (tx) =>
          tx.exec("INSERT INTO workspaces (name) VALUES (?) ON CONFLICT (name) DO NOTHING", [name]),
        );
        return;
      case "none":
        if (now === undefined) {
          await this.#note(name, (tx) =>
            tx.exec("INSERT INTO workspaces (name) VALUES (?) ON CONFLICT (name) DO NOTHING", [name]),
          );
          return;
        }
        checkTime(now);
        await this.#note(name, (tx) => this.#noteNone(tx, { name, now }));
        return;
      default:
        // Over RPC a caller may send any value the types would refuse, which throws here.
        return unreachable(topology);
    }
  }

  /**
   * Marks the workspace `name` opened, noting it first where it is not noted,
   * as {@link noteWorkspace} would: called once an apply there was answered
   * 200, or by a note made where a topology was applied already, so the
   * mark says a topology is there. Safe to call again. A mark clears a
   * release. The mark after a first apply carries who applied (#470 part
   * 5): where the row is not opened yet, it becomes theirs, the person's
   * whose claim it waited for, or no one's for the deployment's owner, so
   * an owner's apply in a name a person's claim still held is never noted as
   * that person's; a row opened keeps its maker, and so does every row the
   * mark of a note finds.
   */
  async noteOpened(name: string, first?: FirstApply): Promise<void> {
    checkWorkspaceName(name);
    if (first === undefined) {
      await this.#note(name, (tx) =>
        tx.exec(
          "INSERT INTO workspaces (name, opened) VALUES (?, 1) ON CONFLICT (name) DO UPDATE SET opened = 1, released = 0",
          [name],
        ),
      );
      return;
    }
    const maker = first.by === "owner" ? null : first.person;
    if (maker !== null && maker.length === 0) throw new Error("A workspace's maker is not an empty id");
    await this.#note(name, (tx) =>
      tx.exec(
        "INSERT INTO workspaces (name, maker, opened) VALUES (?, ?, 1) ON CONFLICT (name) DO UPDATE SET maker = CASE WHEN opened = 0 THEN excluded.maker ELSE maker END, opened = 1, released = 0",
        [name, maker],
      ),
    );
  }

  /**
   * Claims the name `name` for the person `person`'s first apply there
   * (#470 part 5), in one transaction, so the count, the age and the write
   * agree. `topology` is what the workspace's own storage held, read before
   * the call: where it is `applied`, the claim does what a note with
   * `applied` does and goes on, whoever asks, so a live workspace whose
   * opened mark was lost is never judged as a lapsed claim. Otherwise the
   * person must be held, not removed, and allowed a number above 0. Their
   * count is every workspace opened with them as its maker, closed ones
   * included, and each of their claims not opened, not released and less
   * than {@link CLAIM_HOLDS_MS} old, leaving out their own row for this
   * name, so a retry, or a second apply of theirs to the same name, is not
   * taken for another workspace; their own row opened goes on before the
   * count, so a number lowered since refuses no apply in a workspace they
   * made. Then the name: no row, or one not opened
   * and older than {@link CLAIM_HOLDS_MS}, someone else's or the owner's,
   * is written as theirs, under `claimId` at `now`; their own row not
   * opened is renewed, its release taken back; any other row is
   * `name_taken`.
   */
  async claimWorkspace(given: {
    readonly name: string;
    readonly person: string;
    readonly claimId: string;
    readonly topology: NotedTopology;
    readonly now: number;
  }): Promise<WorkspaceClaim> {
    const { name, person, claimId, topology, now } = given;
    checkWorkspaceName(name);
    checkTime(now);
    if (claimId.length === 0 || !claimId.isWellFormed()) {
      throw new Error("A name is claimed only under a claim id that is not empty and is well formed");
    }
    if (topology === "applied") {
      await this.noteOpened(name);
      return { kind: "go_on" };
    }
    if (topology !== "none") return unreachable(topology);
    return this.#open(async (tx) => {
      const [held] = await tx.query("SELECT generation, removed, workspaces, raises_limits FROM people WHERE id = ?", [
        person,
      ]);
      const allowed = held === undefined ? undefined : personOf(held);
      if (allowed === undefined || allowed.removed || allowed.workspaces === 0) {
        return { kind: "refused", code: "not_allowed" };
      }
      // A name they opened goes on before the count, so a number lowered
      // since does not refuse an apply in a workspace they made.
      const [row] = await tx.query("SELECT maker, opened, claimed_at, released FROM workspaces WHERE name = ?", [name]);
      const noted = row === undefined ? undefined : workspaceOf(row);
      if (noted?.maker === person && noted.opened) return { kind: "go_on" };
      const counted = await countOf(tx, {
        sql: "SELECT count(*) AS n FROM workspaces WHERE maker = ? AND name <> ? AND (opened = 1 OR (released = 0 AND claimed_at > ?))",
        params: [person, name, now - CLAIM_HOLDS_MS],
      });
      if (counted >= allowed.workspaces) return { kind: "refused", code: "allowance_reached" };
      if (row !== undefined && noted !== undefined && noted.maker !== person && (noted.opened || !lapsed(row, now))) {
        return { kind: "refused", code: "name_taken" };
      }
      await tx.exec(
        "INSERT INTO workspaces (name, maker, opened, claim_id, claimed_at, released) VALUES (?, ?, 0, ?, ?, 0) ON CONFLICT (name) DO UPDATE SET maker = excluded.maker, claim_id = excluded.claim_id, claimed_at = excluded.claimed_at, released = 0",
        [name, person, claimId, now],
      );
      await notePending(tx, name);
      return { kind: "claimed" };
    });
  }

  /**
   * Releases the claim `claimId` of `name` (#470 part 5), once the core
   * refused the apply it was made for and no topology is applied: the row
   * stops counting against its maker, and is kept, since the name stays
   * theirs until someone else takes it over. Only while the row still
   * holds that claim's id and is not opened, so no release takes away a
   * later claim, nor a workspace an apply of theirs opened. Safe to call
   * again.
   */
  async releaseClaim(given: { readonly name: string; readonly claimId: string }): Promise<void> {
    checkWorkspaceName(given.name);
    await this.#open((tx) =>
      tx.exec("UPDATE workspaces SET released = 1 WHERE name = ? AND claim_id = ? AND opened = 0", [
        given.name,
        given.claimId,
      ]),
    );
  }

  /**
   * Adds a person at generation 1 under an id the directory makes: `p-` and a
   * random UUID, taken again in the one case it equals `OWNER_PERSON_ID` or
   * an id already given. The deployment owner's `add_person` calls it,
   * having parsed the name at the boundary, with the command's id: a second
   * call with the same id adds nobody and gives back the person the first
   * made, at the generation the directory records now, so the same add
   * answered twice gives the same token, and says whether that person was
   * removed since, so no token is given for them (#462 part 4). A call with
   * no id records nothing,
   * as tests make people. The person may make `workspaces` workspaces and
   * raise the limits as `raisesLimits` says, no where it is absent (#470);
   * the add's command id keeps both, and a retry gives them back as
   * `sentWith` for the caller to compare with what it was sent. Throws for
   * an empty name, or one that is not well formed, which SQLite would keep
   * as U+FFFD and so give back as another name, for an empty command id,
   * and for a number of workspaces outside 0 to {@link PERSON_WORKSPACES_MAX}.
   */
  async addPerson(person: {
    readonly name: string;
    readonly workspaces: number;
    readonly raisesLimits?: RaisesLimits;
    readonly commandId?: string;
  }): Promise<AddedPerson> {
    if (person.name.length === 0 || !person.name.isWellFormed()) {
      throw new Error("A person is added only under a name that is not empty and is well formed");
    }
    checkWorkspaces(person.workspaces);
    const sentWith: Allowance = { workspaces: person.workspaces, raisesLimits: person.raisesLimits ?? "no" };
    const { commandId } = person;
    if (commandId !== undefined && (commandId.length === 0 || !commandId.isWellFormed())) {
      throw new Error("A person is added only under a command id that is not empty and is well formed");
    }
    return this.#open(async (tx) => {
      if (commandId !== undefined) {
        const [earlier] = await tx.query(
          "SELECT people.id AS id, people.name AS name, people.generation AS generation, people.removed AS removed, people_added.workspaces AS workspaces, people_added.raises_limits AS raises_limits FROM people_added JOIN people ON people.id = people_added.person WHERE people_added.command_id = ?",
          [commandId],
        );
        if (earlier !== undefined) {
          // Both columns are empty for an add recorded before #470 part 4, or both hold a value.
          if (earlier.workspaces === null && earlier.raises_limits === null) return addedOf(earlier);
          return { ...addedOf(earlier), sentWith: allowanceOf(earlier) };
        }
      }
      for (;;) {
        const id = `p-${crypto.randomUUID()}`;
        if (id === this.env.OWNER_PERSON_ID) continue;
        if ((await tx.query("SELECT 1 FROM people WHERE id = ?", [id])).length > 0) continue;
        const raises = sentWith.raisesLimits === "yes" ? 1 : 0;
        await tx.exec(
          "INSERT INTO people (id, name, generation, removed, workspaces, raises_limits) VALUES (?, ?, 1, 0, ?, ?)",
          [id, person.name, sentWith.workspaces, raises],
        );
        await tx.exec(
          "INSERT INTO browser_user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, datetime('now'), datetime('now'))",
          [id, id, `${id}@people.invalid`],
        );
        if (commandId !== undefined) {
          await tx.exec(
            "INSERT INTO people_added (command_id, person, workspaces, raises_limits) VALUES (?, ?, ?, ?)",
            [commandId, id, sentWith.workspaces, raises],
          );
        }
        return { id, name: person.name, generation: 1, removed: false, sentWith };
      }
    });
  }

  /**
   * Raises a person's generation by one, so every token issued before reads
   * as nobody, and gives back the person at the new generation, for the
   * deployment owner's `renew_person`. A second call with the same command id
   * raises nothing and gives back the person at the generation the directory
   * records, as an add's retry does: the same token while nothing raised it
   * since, and the newest if a later renewal did, so a retry never gives a
   * token that reads as nobody; one whose command id renewed
   * another person is `command_id_reused`. A person the directory does not
   * hold is `person_unknown`, and one removed is `person_removed`, the retry
   * of a renewal made before the removal included: renewing a removed
   * person's id lets nobody back in, and the host reads a removed person's
   * token as nobody whatever its generation.
   */
  async renewPerson(given: { readonly person: string; readonly commandId: string }): Promise<RenewedPerson> {
    const { person, commandId } = given;
    if (commandId.length === 0 || !commandId.isWellFormed()) {
      throw new Error("A token is renewed only under a command id that is not empty and is well formed");
    }
    return this.#open(async (tx) => {
      const [row] = await tx.query("SELECT id, name, generation, removed FROM people WHERE id = ?", [person]);
      if (row === undefined) return { kind: "refused", code: "person_unknown" };
      const held = generationOf(row);
      if (held.removed) return { kind: "refused", code: "person_removed" };
      const { id, name } = addedOf(row);
      const [earlier] = await tx.query("SELECT person FROM people_renewed WHERE command_id = ?", [commandId]);
      if (earlier !== undefined) {
        if (earlier.person !== id) return { kind: "refused", code: "command_id_reused" };
        // The current generation, not the one this renewal made: a later
        // renewal may have raised it since, and a token at an earlier
        // generation would read as nobody.
        return { kind: "renewed", id, name, generation: held.generation };
      }
      const generation = await this.#raiseGeneration(tx, { id, generation: held.generation });
      await tx.exec("INSERT INTO people_renewed (command_id, person) VALUES (?, ?)", [commandId, id]);
      return { kind: "renewed", id, name, generation };
    });
  }

  /**
   * Sets what the person may do, for the deployment owner's `set_allowance`
   * (#470): the number of workspaces they may make, whether their topologies
   * may raise the limits, or both, leaving what is absent as it is, and
   * gives back the allowance as it then is. A second call with the same
   * command id sets nothing and gives back the allowance as it is now, so a
   * retry that arrives after a later change undoes nothing; one whose
   * command id set another person's, or other values, is
   * `command_id_reused`. A person the directory does not hold is
   * `person_unknown`, and one removed is `person_removed`, the retry of a
   * change made before the removal included, since nothing of theirs can use
   * an allowance. Throws for an empty command id, for a change that names
   * neither, and for a number outside 0 to {@link PERSON_WORKSPACES_MAX}.
   */
  async setAllowance(given: {
    readonly person: string;
    readonly workspaces?: number;
    readonly raisesLimits?: RaisesLimits;
    readonly commandId: string;
  }): Promise<SetAllowance> {
    const { person, workspaces, raisesLimits, commandId } = given;
    if (commandId.length === 0 || !commandId.isWellFormed()) {
      throw new Error("An allowance is set only under a command id that is not empty and is well formed");
    }
    if (workspaces === undefined && raisesLimits === undefined) {
      throw new Error("An allowance is set only where it names the workspaces, whether the limits are raised, or both");
    }
    if (workspaces !== undefined) checkWorkspaces(workspaces);
    const raises = raisesLimits === undefined ? null : raisesLimits === "yes" ? 1 : 0;
    return this.#open(async (tx) => {
      const [row] = await tx.query(
        "SELECT id, name, generation, removed, workspaces, raises_limits FROM people WHERE id = ?",
        [person],
      );
      if (row === undefined) return { kind: "refused", code: "person_unknown" };
      if (generationOf(row).removed) return { kind: "refused", code: "person_removed" };
      const { id, name } = addedOf(row);
      const [earlier] = await tx.query(
        "SELECT person, workspaces, raises_limits FROM allowances_set WHERE command_id = ?",
        [commandId],
      );
      if (earlier !== undefined) {
        const same =
          earlier.person === id && earlier.workspaces === (workspaces ?? null) && earlier.raises_limits === raises;
        if (!same) return { kind: "refused", code: "command_id_reused" };
        return { kind: "set", id, name, allowance: allowanceOf(row) };
      }
      const now = allowanceOf(row);
      const allowance: Allowance = {
        workspaces: workspaces ?? now.workspaces,
        raisesLimits: raisesLimits ?? now.raisesLimits,
      };
      await tx.exec("UPDATE people SET workspaces = ?, raises_limits = ? WHERE id = ?", [
        allowance.workspaces,
        allowance.raisesLimits === "yes" ? 1 : 0,
        id,
      ]);
      await tx.exec("INSERT INTO allowances_set (command_id, person, workspaces, raises_limits) VALUES (?, ?, ?, ?)", [
        commandId,
        id,
        workspaces ?? null,
        raises,
      ]);
      return { kind: "set", id, name, allowance };
    });
  }

  /** Every person the directory holds, removed ones included, in the order they were added. */
  async people(): Promise<readonly ListedPerson[]> {
    return this.#open(async (tx) => {
      const rows = await tx.query("SELECT id, name, removed, workspaces, raises_limits FROM people ORDER BY rowid", []);
      return rows.map(listedPersonOf);
    });
  }

  /**
   * Marks the person `id` removed and raises their generation, so that from
   * then on no token of theirs reads as them and no topology counts them as
   * an owner (#462 part 4), and answers them as `person list` shows them;
   * absent for an id the directory never gave, which changes nothing.
   * Marking one removed already changes nothing, the generation included,
   * so a removal cut off and sent again finds them as it left them. The mark
   * is what refuses a removed person: one removed before removal raised the
   * generation (#462 part 3) keeps the generation they had, and removing
   * them again skips them, so for them only the mark holds.
   */
  async removePerson(id: string): Promise<ListedPerson | undefined> {
    return this.#open(async (tx) => {
      const [held] = await tx.query("SELECT generation, removed FROM people WHERE id = ?", [id]);
      const person = held === undefined ? undefined : generationOf(held);
      if (person !== undefined && !person.removed) {
        await tx.exec("DELETE FROM browser_link WHERE subject = ?", [id]);
        await tx.exec("DELETE FROM browser_user WHERE id = ?", [id]);
        await tx.exec("UPDATE people SET removed = 1 WHERE id = ?", [id]);
        await this.#raiseGeneration(tx, { id, generation: person.generation });
      }
      const [row] = await tx.query("SELECT id, name, removed, workspaces, raises_limits FROM people WHERE id = ?", [
        id,
      ]);
      return row === undefined ? undefined : listedPersonOf(row);
    });
  }

  /**
   * Every workspace the directory noted, by name, whoever made it and
   * whether or not marked opened: those a removal asks to take over, since
   * one applied to before the mark existed reads not opened.
   */
  async notedWorkspaces(): Promise<readonly string[]> {
    return this.#open(async (tx) => {
      const rows = await tx.query("SELECT name FROM workspaces ORDER BY name", []);
      return rows.map(({ name }) => {
        if (typeof name !== "string")
          throw new Error("A workspace's row in the directory holds a name that is not one");
        return name;
      });
    });
  }

  /**
   * The workspaces the directory noted whose maker is someone other than
   * the deployment's owner, by name: those `person list` shows, since the
   * owner's own are no one else's cost: those a person's first apply made,
   * and names a first apply of theirs claimed that are not opened.
   */
  async othersWorkspaces(): Promise<readonly ListedWorkspace[]> {
    return this.#open(async (tx) => {
      const rows = await tx.query(
        "SELECT name, maker, opened FROM workspaces WHERE maker IS NOT NULL ORDER BY name",
        [],
      );
      return rows.map((row) => {
        const { name } = row;
        if (typeof name !== "string")
          throw new Error("A workspace's row in the directory holds a name that is not one");
        return { name, ...workspaceOf(row) };
      });
    });
  }

  // The deployment owner's note before their first apply in a name (#470 part
  // 5): it renews the time of a row with no maker, which is the owner's, and
  // takes over a row not opened whose time has lapsed, another person's
  // included, so it reads as the owner's; a row opened, or another person's claim still
  // held, it leaves as it is.
  async #noteNone(tx: StorageTransaction, given: { readonly name: string; readonly now: number }): Promise<void> {
    const { name, now } = given;
    const [row] = await tx.query("SELECT maker, opened, claimed_at, released FROM workspaces WHERE name = ?", [name]);
    if (row === undefined) {
      await tx.exec("INSERT INTO workspaces (name, claimed_at) VALUES (?, ?)", [name, now]);
      return;
    }
    const noted = workspaceOf(row);
    if (noted.opened) return;
    if (noted.maker !== undefined && !lapsed(row, now)) return;
    await tx.exec("UPDATE workspaces SET maker = NULL, claim_id = NULL, claimed_at = ?, released = 0 WHERE name = ?", [
      now,
      name,
    ]);
  }

  /**
   * Raises the person's generation by one and gives the new one: every token
   * signed at an earlier generation then reads as nobody. Renewal and removal
   * both raise it here, each in the transaction that decides to.
   */
  async #raiseGeneration(
    tx: StorageTransaction,
    person: { readonly id: string; readonly generation: number },
  ): Promise<number> {
    const generation = person.generation + 1;
    await tx.exec("UPDATE people SET generation = ? WHERE id = ?", [generation, person.id]);
    // A renewal ends the old credential's records. On removal this is the
    // second pass, after the directory no longer admits the person.
    await tx.exec("DELETE FROM browser_link WHERE subject = ?", [person.id]);
    await tx.exec("DELETE FROM browser_session WHERE userId = ?", [person.id]);
    await tx.exec("DELETE FROM browser_challenge WHERE subject = ?", [person.id]);
    await tx.exec("DELETE FROM browser_passkey WHERE userId = ?", [person.id]);
    return generation;
  }

  // An insert behind the scan cursor must join the same durable queue.
  async #note(name: string, work: (tx: StorageTransaction) => Promise<void>): Promise<void> {
    await this.#open(async (tx) => {
      await work(tx);
      await notePending(tx, name);
    });
  }

  // Brings the schema up to date in the same transaction as the work.
  async #open<T>(work: (tx: StorageTransaction) => Promise<T>): Promise<T> {
    return this.#openWithProgress(async (tx) => {
      const value = await work(tx);
      return { value, unfinished: await needsFill(tx) };
    });
  }

  // Candidate selection already checked progress in the same transaction.
  async #openWithProgress<T>(work: (tx: StorageTransaction) => Promise<{ value: T; unfinished: boolean }>): Promise<T> {
    const { value, unfinished } = await this.storage.transaction(async (tx) => {
      await openDirectorySchema(tx, SCHEMA_STEPS);
      return work(tx);
    });
    // Arm separately. A failed alarm write must not roll back the request.
    if (unfinished) {
      try {
        if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + NEXT_MS);
      } catch (error) {
        logFault("arming directory membership discovery", error);
      }
    }
    return value;
  }

  override async alarm(): Promise<void> {
    const batch = await this.storage.transaction(async (tx, native) => {
      await openDirectorySchema(tx, SCHEMA_STEPS);
      if (!(await needsFill(tx))) return;
      await native.setAlarm(Date.now() + RETRY_MS);
      return takeBatch(tx);
    });
    if (!batch) return;
    const absent = await probeBatch(batch.names, (name) => this.env.WORKSPACE.getByName(name).prepareMembership());
    await this.storage.transaction(async (tx, native) => {
      for (const name of absent) {
        await tx.exec("UPDATE inbox_report SET state='absent' WHERE workspace=? AND state='pending'", [name]);
      }
      if (!(await needsFill(tx))) await native.deleteAlarm();
      else if (batch.next) await native.setAlarm(Date.now() + NEXT_MS);
    });
  }
}

/** Apply the steps this server knows, refusing a directory from a later release. */
export async function openDirectorySchema(
  tx: StorageTransaction,
  steps: readonly (readonly string[])[],
): Promise<void> {
  await tx.exec(
    "CREATE TABLE IF NOT EXISTS directory_schema_steps (step INTEGER PRIMARY KEY, statements TEXT NOT NULL) STRICT",
    [],
  );
  const recorded = await tx.query("SELECT step, statements FROM directory_schema_steps ORDER BY step", []);
  if (recorded.length > steps.length) {
    throw new Error("The directory records schema steps this code does not have");
  }
  for (const [index, statements] of steps.entries()) {
    const text = JSON.stringify(statements);
    const row = recorded[index];
    if (row === undefined) {
      for (const statement of statements) await tx.exec(statement, []);
      await tx.exec("INSERT INTO directory_schema_steps (step, statements) VALUES (?, ?)", [index + 1, text]);
    } else if (row.step !== index + 1 || row.statements !== text) {
      throw new Error(`The directory's schema step ${index + 1} differs from the step recorded`);
    }
  }
}

function personOf(row: StorageRow): DirectoryPerson {
  return { ...generationOf(row), ...allowanceOf(row) };
}

function generationOf(row: StorageRow): Pick<DirectoryPerson, "generation" | "removed"> {
  const { generation, removed } = row;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) {
    throw new Error("A person's row in the directory holds a generation that is not one");
  }
  if (removed !== 0 && removed !== 1)
    throw new Error("A person's row in the directory holds a removal that is not one");
  return { generation, removed: removed === 1 };
}

function addedOf(row: StorageRow): Omit<AddedPerson, "sentWith"> {
  const { id, name } = row;
  if (typeof id !== "string") throw new Error("A person's row in the directory holds an id that is not one");
  if (typeof name !== "string") throw new Error("A person's row in the directory holds a name that is not one");
  return { id, name, ...generationOf(row) };
}

function allowanceOf(row: StorageRow): Allowance {
  const { workspaces, raises_limits } = row;
  if (typeof workspaces !== "number" || !Number.isSafeInteger(workspaces) || workspaces < 0) {
    throw new Error("A person's row in the directory holds a number of workspaces that is not one");
  }
  if (raises_limits !== 0 && raises_limits !== 1) {
    throw new Error("A person's row in the directory holds a yes or no to raising the limits that is not one");
  }
  return { workspaces, raisesLimits: raises_limits === 1 ? "yes" : "no" };
}

// The bound a boundary parser holds the owner to, kept here too, since a
// number past it means the caller skipped the parser.
function checkWorkspaces(workspaces: number): void {
  if (!Number.isSafeInteger(workspaces) || workspaces < 0 || workspaces > PERSON_WORKSPACES_MAX) {
    throw new Error(`A person may make 0 to ${PERSON_WORKSPACES_MAX} workspaces`);
  }
}

function listedPersonOf(row: StorageRow): ListedPerson {
  const { id, name, removed } = row;
  if (typeof id !== "string" || typeof name !== "string") {
    throw new Error("A person's row in the directory holds an id or a name that is not one");
  }
  if (removed !== 0 && removed !== 1)
    throw new Error("A person's row in the directory holds a removal that is not one");
  return { id, name, removed: removed === 1, allowance: allowanceOf(row) };
}

function workspaceOf(row: StorageRow): DirectoryWorkspace {
  const { maker, opened } = row;
  if (opened !== 0 && opened !== 1) {
    throw new Error("A workspace's row in the directory holds an opened mark that is not one");
  }
  if (maker === null) return { opened: opened === 1 };
  if (typeof maker !== "string" || maker.length === 0) {
    throw new Error("A workspace's row in the directory holds a maker that is not one");
  }
  return { maker, opened: opened === 1 };
}

// Whether a row's claim no longer holds its name: released, after the apply
// it was made for was refused, older than CLAIM_HOLDS_MS, or with no time,
// as a row from before claims had one.
function lapsed(row: StorageRow, now: number): boolean {
  const { claimed_at, released } = row;
  if (released !== 0 && released !== 1) {
    throw new Error("A workspace's row in the directory holds a release mark that is not 0 or 1");
  }
  if (released === 1 || claimed_at === null) return true;
  if (typeof claimed_at !== "number" || !Number.isSafeInteger(claimed_at)) {
    throw new Error("A workspace's row in the directory holds a claim time that is not one");
  }
  return claimed_at <= now - CLAIM_HOLDS_MS;
}

async function countOf(
  tx: StorageTransaction,
  given: { readonly sql: string; readonly params: readonly SqlValue[] },
): Promise<number> {
  const [row] = await tx.query(given.sql, given.params);
  const n = row?.n;
  if (typeof n !== "number") throw new Error("A count in the directory read as no number");
  return n;
}

function checkTime(now: number): void {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error("A claim is made only at a time in milliseconds");
}

// SQLite would keep a name that is not well formed as U+FFFD, and so note
// another workspace than the one named.
function checkWorkspaceName(name: string): void {
  if (name.length === 0 || !name.isWellFormed()) {
    throw new Error("A workspace is noted only under a name that is not empty and is well formed");
  }
}
