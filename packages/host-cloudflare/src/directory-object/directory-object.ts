import { DurableObject } from "cloudflare:workers";
import { type Storage, type StorageRow, type StorageTransaction, unreachable } from "@politburo/core";
import { DurableObjectStorageAdapter } from "../durable-object-storage/durable-object-storage.ts";
import { routeUnknown } from "../host-answer/host-answer.ts";

/** The name the deployment's one directory is got by. */
export const DIRECTORY_NAME = "deployment";

/** A person the directory holds, as identity reads them: their generation, and whether they were removed. */
export type DirectoryPerson = { readonly generation: number; readonly removed: boolean };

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

/** A person just added: the id the directory made, and the generation their first token names. */
export type AddedPerson = { readonly id: string; readonly generation: number };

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
];

/**
 * The deployment's directory of its people (#420): one Durable Object for
 * the whole deployment, beside the workspaces, backed by its own SQLite and
 * got by {@link DIRECTORY_NAME}.
 *
 * It holds each person the deployment's owner added: an id it makes and
 * never gives twice, and never one equal to `OWNER_PERSON_ID`, since the core
 * compares a person's id as text; the name shown; a generation, which removal
 * and renewal will raise so that every token issued before reads as nobody;
 * whether they were removed; and how many workspaces they may make. Nothing
 * secret: a person's token is computed from their id and generation, never
 * stored.
 *
 * The workspaces' objects reach it by RPC, and only for a person's request,
 * never a session's. Its `fetch` answers 404 `route_unknown`: nothing reaches
 * it over HTTP.
 */
export class DirectoryObject extends DurableObject {
  readonly storage: Storage;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.storage = new DurableObjectStorageAdapter(ctx.storage);
  }

  override async fetch(_request: Request): Promise<Response> {
    return routeUnknown();
  }

  /** The person the directory holds under `id`, or absent for an id it never gave. */
  async person(id: string): Promise<DirectoryPerson | undefined> {
    return this.#open(async (tx) => {
      const [row] = await tx.query("SELECT generation, removed FROM people WHERE id = ?", [id]);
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
   * Notes the workspace `name`, made by the deployment's owner, unless it is
   * noted already, whose maker it keeps: who made a workspace is a fact, and
   * a second note changes it only to mark it opened, where `topology` says
   * one was applied there, which no note takes back. Safe to call again,
   * which is how a note an owner's apply could not write is written by the
   * next call that notes. An absent `topology` is a workspace object from
   * before part 3c of #420, which noted the name alone, while a deploy
   * settles: it says nothing of whether a topology is applied, so the note
   * leaves the mark as it is and the next note from a newer object fills it.
   */
  async noteWorkspace(name: string, topology?: NotedTopology): Promise<void> {
    checkWorkspaceName(name);
    switch (topology) {
      case "applied":
        await this.noteOpened(name);
        return;
      case undefined:
      case "none":
        await this.#open((tx) =>
          tx.exec("INSERT INTO workspaces (name) VALUES (?) ON CONFLICT (name) DO NOTHING", [name]),
        );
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
   * mark says a topology is there. Safe to call again.
   */
  async noteOpened(name: string): Promise<void> {
    checkWorkspaceName(name);
    await this.#open((tx) =>
      tx.exec("INSERT INTO workspaces (name, opened) VALUES (?, 1) ON CONFLICT (name) DO UPDATE SET opened = 1", [
        name,
      ]),
    );
  }

  /**
   * Adds a person at generation 1 under an id the directory makes: `p-` and a
   * random UUID, taken again in the one case it equals `OWNER_PERSON_ID` or
   * an id already given. The deployment owner's `person add` will call it,
   * having parsed the name at the boundary; until then only tests do. Throws
   * for an empty name, or one that is not well formed, which SQLite would
   * keep as U+FFFD and so give back as another name.
   */
  async addPerson(person: { readonly name: string; readonly workspaces: number }): Promise<AddedPerson> {
    if (person.name.length === 0 || !person.name.isWellFormed()) {
      throw new Error("A person is added only under a name that is not empty and is well formed");
    }
    return this.#open(async (tx) => {
      for (;;) {
        const id = `p-${crypto.randomUUID()}`;
        if (id === this.env.OWNER_PERSON_ID) continue;
        if ((await tx.query("SELECT 1 FROM people WHERE id = ?", [id])).length > 0) continue;
        await tx.exec("INSERT INTO people (id, name, generation, removed, workspaces) VALUES (?, ?, 1, 0, ?)", [
          id,
          person.name,
          person.workspaces,
        ]);
        return { id, generation: 1 };
      }
    });
  }

  // Brings the schema up to date in the same transaction as the work.
  async #open<T>(work: (tx: StorageTransaction) => Promise<T>): Promise<T> {
    return this.storage.transaction(async (tx) => {
      await tx.exec(
        "CREATE TABLE IF NOT EXISTS directory_schema_steps (step INTEGER PRIMARY KEY, statements TEXT NOT NULL) STRICT",
        [],
      );
      const recorded = await tx.query("SELECT step, statements FROM directory_schema_steps ORDER BY step", []);
      if (recorded.length > SCHEMA_STEPS.length) {
        throw new Error("The directory records schema steps this code does not have");
      }
      for (const [index, statements] of SCHEMA_STEPS.entries()) {
        const text = JSON.stringify(statements);
        const row = recorded[index];
        if (row === undefined) {
          for (const statement of statements) await tx.exec(statement, []);
          await tx.exec("INSERT INTO directory_schema_steps (step, statements) VALUES (?, ?)", [index + 1, text]);
        } else if (row.step !== index + 1 || row.statements !== text) {
          throw new Error(`The directory's schema step ${index + 1} differs from the step recorded`);
        }
      }
      return work(tx);
    });
  }
}

function personOf(row: StorageRow): DirectoryPerson {
  const { generation, removed } = row;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) {
    throw new Error("A person's row in the directory holds a generation that is not one");
  }
  if (removed !== 0 && removed !== 1)
    throw new Error("A person's row in the directory holds a removal that is not one");
  return { generation, removed: removed === 1 };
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

// SQLite would keep a name that is not well formed as U+FFFD, and so note
// another workspace than the one named.
function checkWorkspaceName(name: string): void {
  if (name.length === 0 || !name.isWellFormed()) {
    throw new Error("A workspace is noted only under a name that is not empty and is well formed");
  }
}
