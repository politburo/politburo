import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Secret } from "@politburo/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PersonTokenKey } from "../person-token/person-token.ts";
import type { DirectoryObject } from "./directory-object.ts";

type Stub = DurableObjectStub<DirectoryObject>;

function newDirectory(): Stub {
  if (env.DIRECTORY === undefined) throw new Error("The test configuration binds DIRECTORY");
  return env.DIRECTORY.get(env.DIRECTORY.newUniqueId());
}

function sql(stub: Stub, statement: string, params: readonly (string | number)[] = []) {
  return runInDurableObject(stub, (instance: DirectoryObject) =>
    instance.storage.transaction((tx) => tx.query(statement, params)),
  );
}

afterEach(() => vi.restoreAllMocks());

// What `crypto.randomUUID` gives, from a UUID's text: the spy's return type is the platform's template type.
function uuid(text: string): `${string}-${string}-${string}-${string}-${string}` {
  const [a = "", b = "", c = "", d = "", e = ""] = text.split("-");
  return `${a}-${b}-${c}-${d}-${e}`;
}

describe("the deployment's directory", () => {
  it("adds a person at generation 1 under an id it makes, and reads them back after an eviction", async () => {
    const stub = newDirectory();

    const added = await stub.addPerson({ name: "Alice", workspaces: 2 });
    await evictDurableObject(stub);

    expect(added.generation).toBe(1);
    expect(added.id).toMatch(/^p-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(await stub.person(added.id)).toEqual({ generation: 1, removed: false });
    expect(await sql(stub, "SELECT id, name, generation, removed, workspaces FROM people")).toEqual([
      { id: added.id, name: "Alice", generation: 1, removed: 0, workspaces: 2 },
    ]);
  });

  it("gives two people two ids", async () => {
    const stub = newDirectory();

    const [first, second] = [
      await stub.addPerson({ name: "A", workspaces: 0 }),
      await stub.addPerson({ name: "A", workspaces: 0 }),
    ];

    expect(first.id).not.toBe(second.id);
  });

  it("holds no one under an id it never gave", async () => {
    const stub = newDirectory();
    await stub.addPerson({ name: "Alice", workspaces: 0 });

    expect(await stub.person("p-00000000-0000-4000-8000-000000000000")).toBeUndefined();
    expect(await stub.person(env.OWNER_PERSON_ID ?? "owner")).toBeUndefined();
  });

  it("reads a person's later generation and their removal as the table holds them", async () => {
    const stub = newDirectory();
    const added = await stub.addPerson({ name: "Alice", workspaces: 0 });

    await sql(stub, "UPDATE people SET generation = 4, removed = 1 WHERE id = ?", [added.id]);

    expect(await stub.person(added.id)).toEqual({ generation: 4, removed: true });
  });

  it("takes another id when the one drawn is the owner's person id or one already given", async () => {
    const stub = newDirectory();
    const given = await stub.addPerson({ name: "First", workspaces: 0 });
    const owner = "p-11111111-1111-4111-8111-111111111111";
    const draws = [owner, given.id, "p-22222222-2222-4222-8222-222222222222"].map((id) => id.slice(2));
    await runInDurableObject(stub, (instance: DirectoryObject) => {
      // The test's owner id has no drawn id's shape, so this instance is given one that has.
      Object.defineProperty(instance, "env", { value: { ...env, OWNER_PERSON_ID: owner } });
      vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
        const next = draws.shift();
        if (next === undefined) throw new Error("drew more ids than the test gives");
        return uuid(next);
      });
    });

    const added = await stub.addPerson({ name: "Second", workspaces: 0 });

    expect(added.id).toBe("p-22222222-2222-4222-8222-222222222222");
    expect(draws).toEqual([]);
  });

  it("adds no one under an empty name or one that is not well formed, which SQLite would give back as another", async () => {
    const stub = newDirectory();

    // Inside the object: a throw over RPC is also reported as uncaught there, which fails the run.
    for (const name of ["", "Al\uD800ice"]) {
      await expect(
        runInDurableObject(stub, (instance: DirectoryObject) => instance.addPerson({ name, workspaces: 0 })),
      ).rejects.toThrow("not empty and is well formed");
    }
    const added = await stub.addPerson({ name: "A", workspaces: 0 });
    expect(await sql(stub, "SELECT id, name FROM people")).toEqual([{ id: added.id, name: "A" }]);
  });

  it("refuses to open when a schema step it records differs from the code's", async () => {
    const stub = newDirectory();
    await stub.addPerson({ name: "Alice", workspaces: 0 });
    await sql(stub, "UPDATE directory_schema_steps SET statements = '[]' WHERE step = 1");

    // Inside the object: a throw over RPC is also reported as uncaught there, which fails the run.
    await expect(runInDurableObject(stub, (instance: DirectoryObject) => instance.person("p-anyone"))).rejects.toThrow(
      "differs from the step recorded",
    );
  });

  it("refuses to open when it records a step the code does not have", async () => {
    const stub = newDirectory();
    await stub.addPerson({ name: "Alice", workspaces: 0 });
    const [last] = await sql(stub, "SELECT max(step) AS step FROM directory_schema_steps");
    await sql(stub, "INSERT INTO directory_schema_steps (step, statements) VALUES (?, '[]')", [Number(last?.step) + 1]);

    // Inside the object: a throw over RPC is also reported as uncaught there, which fails the run.
    await expect(runInDurableObject(stub, (instance: DirectoryObject) => instance.person("p-anyone"))).rejects.toThrow(
      "does not have",
    );
  });

  it("marks a person removed and raises their generation once, keeping their name, the same when asked again, and nobody for an id it never gave", async () => {
    const stub = newDirectory();
    const ada = await stub.addPerson({ name: "Ada", workspaces: 0 });
    const ben = await stub.addPerson({ name: "Ben", workspaces: 0 });

    expect(await stub.removePerson(ada.id)).toEqual({ id: ada.id, name: "Ada", removed: true });
    expect(await stub.removePerson(ada.id)).toEqual({ id: ada.id, name: "Ada", removed: true });
    expect(await stub.removePerson("p-never-given")).toBeUndefined();
    await evictDurableObject(stub);

    // Raised once: the removal sent again changes nothing, so a token is never signed at a generation it skipped.
    expect(await stub.person(ada.id)).toEqual({ generation: 2, removed: true });
    expect(await stub.person(ben.id)).toEqual({ generation: 1, removed: false });
    expect(await sql(stub, "SELECT count(*) AS n FROM people")).toEqual([{ n: 2 }]);
  });

  it("lists every workspace it noted, by name, whoever made it and whether opened", async () => {
    const stub = newDirectory();

    expect(await stub.notedWorkspaces()).toEqual([]);
    await stub.noteWorkspace("zeta-ws", "none");
    await stub.noteOpened("alpha-ws");
    await sql(stub, "INSERT INTO workspaces (name, maker) VALUES ('made-ws', 'p-ben')");

    expect(await stub.notedWorkspaces()).toEqual(["alpha-ws", "made-ws", "zeta-ws"]);
  });

  it("notes a workspace once, made by the owner, keeps a maker noted before, and reads it after an eviction", async () => {
    const stub = newDirectory();

    expect(await stub.workspace("build-ws")).toBeUndefined();
    await stub.noteWorkspace("build-ws", "none");
    await stub.noteWorkspace("build-ws", "none");
    await sql(stub, "INSERT INTO workspaces (name, maker) VALUES ('made-ws', 'p-ben')");
    await stub.noteWorkspace("made-ws", "none");
    await evictDurableObject(stub);

    expect(await stub.workspace("build-ws")).toEqual({ opened: false });
    expect(await stub.workspace("made-ws")).toEqual({ maker: "p-ben", opened: false });
    expect(await stub.workspace("other-ws")).toBeUndefined();
    expect(await sql(stub, "SELECT name, maker, opened FROM workspaces ORDER BY name")).toEqual([
      { name: "build-ws", maker: null, opened: 0 },
      { name: "made-ws", maker: "p-ben", opened: 0 },
    ]);
  });

  it("marks a workspace opened, noting it where it was not, keeps its maker, and a note after leaves the mark", async () => {
    const stub = newDirectory();

    await stub.noteOpened("first-ws");
    await sql(stub, "INSERT INTO workspaces (name, maker) VALUES ('made-ws', 'p-ben')");
    await stub.noteOpened("made-ws");
    await stub.noteOpened("made-ws");
    await stub.noteWorkspace("made-ws", "none");
    await stub.noteWorkspace("noted-ws", "none");
    await evictDurableObject(stub);

    expect(await stub.workspace("first-ws")).toEqual({ opened: true });
    expect(await stub.workspace("made-ws")).toEqual({ maker: "p-ben", opened: true });
    expect(await stub.workspace("noted-ws")).toEqual({ opened: false });
  });

  it("marks a workspace opened by a note that says a topology is applied there, which a later note does not take back", async () => {
    const stub = newDirectory();

    await stub.noteWorkspace("noted-ws", "none");
    await stub.noteWorkspace("noted-ws", "applied");
    await stub.noteWorkspace("noted-ws", "none");
    await stub.noteWorkspace("new-ws", "applied");
    await sql(stub, "INSERT INTO workspaces (name, maker) VALUES ('made-ws', 'p-ben')");
    await stub.noteWorkspace("made-ws", "applied");

    expect(await stub.workspace("noted-ws")).toEqual({ opened: true });
    expect(await stub.workspace("new-ws")).toEqual({ opened: true });
    expect(await stub.workspace("made-ws")).toEqual({ maker: "p-ben", opened: true });
  });

  it("takes a note of the name alone, as a workspace object from before #420 part 3c sends it, and leaves the mark as it is", async () => {
    const stub = newDirectory();
    // Over RPC, as host-v0.1.1's workspace object calls it while a deploy settles.
    const older = (instance: DirectoryObject, name: string): Promise<void> =>
      Reflect.apply(instance.noteWorkspace, instance, [name]);

    await runInDurableObject(stub, (instance: DirectoryObject) => older(instance, "old-ws"));
    await stub.noteWorkspace("opened-ws", "applied");
    await runInDurableObject(stub, (instance: DirectoryObject) => older(instance, "opened-ws"));

    expect(await stub.workspace("old-ws")).toEqual({ opened: false });
    expect(await stub.workspace("opened-ws")).toEqual({ opened: true });

    await stub.noteWorkspace("old-ws", "applied");
    expect(await stub.workspace("old-ws")).toEqual({ opened: true });
  });

  it("refuses a note that names neither a topology applied nor none, and writes nothing", async () => {
    const stub = newDirectory();

    await expect(
      runInDurableObject(stub, (instance: DirectoryObject) =>
        // Over RPC a caller may send what the types refuse, as JSON would carry it.
        instance.noteWorkspace("build-ws", JSON.parse('"opened"')),
      ),
    ).rejects.toThrow();
    expect(await stub.workspace("build-ws")).toBeUndefined();
  });

  it("notes no workspace under an empty name or one that is not well formed", async () => {
    const stub = newDirectory();
    expect(await stub.workspace("build-ws")).toBeUndefined();

    for (const name of ["", "ws-\uD800"]) {
      await expect(
        runInDurableObject(stub, (instance: DirectoryObject) => instance.noteWorkspace(name, "none")),
      ).rejects.toThrow("well formed");
      await expect(runInDurableObject(stub, (instance: DirectoryObject) => instance.noteOpened(name))).rejects.toThrow(
        "well formed",
      );
    }
    expect(await sql(stub, "SELECT name FROM workspaces")).toEqual([]);
  });

  it("keeps nothing secret: no part of a person's token is in any value of any table, and no column holds a hash or a key", async () => {
    // Signed under the deployment's own secret, so a token the directory signed and kept would be this one.
    if (env.DEPLOYMENT_SECRET === undefined) throw new Error("The test configuration sets DEPLOYMENT_SECRET");
    const stub = newDirectory();
    const added = await stub.addPerson({ name: "Alice", workspaces: 1 });
    const token = await (await PersonTokenKey.derive(new Secret(env.DEPLOYMENT_SECRET))).sign({
      person: added.id,
      generation: added.generation,
    });
    const code = token.reveal().slice(token.reveal().lastIndexOf(".") + 1);

    const tables = await sql(
      stub,
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'",
    );
    const values: string[] = [];
    for (const table of tables) {
      for (const row of await sql(stub, `SELECT * FROM "${String(table.name)}"`)) {
        values.push(...Object.values(row).map((value) => String(value)));
      }
    }
    const runs = Array.from({ length: code.length - 15 }, (_, at) => code.slice(at, at + 16));
    const holds = (text: string): boolean => values.some((value) => value.includes(text));

    expect(tables.map((table) => table.name)).toContain("people");
    // The same search finds what is stored.
    expect(holds(added.id)).toBe(true);
    expect(runs.length).toBeGreaterThan(0);
    expect(runs.filter(holds)).toEqual([]);
    // A token's hash, or a key, is no run of the code: the people table's columns are what keep those out.
    const columns = await sql(stub, "SELECT name FROM pragma_table_info('people') ORDER BY cid");
    expect(columns.map((column) => column.name)).toEqual(["id", "name", "generation", "removed", "workspaces"]);
  });

  it("keeps each bound of its people at the bound and refuses one past it", async () => {
    const stub = newDirectory();
    await stub.addPerson({ name: "Alice", workspaces: 0 });
    const insert = (id: string, generation: number, removed: number, workspaces: number) =>
      sql(stub, "INSERT INTO people (id, name, generation, removed, workspaces) VALUES (?, 'P', ?, ?, ?)", [
        id,
        generation,
        removed,
        workspaces,
      ]);

    await insert("p-at-bounds", 1, 1, 0);
    await expect(insert("p-generation-0", 0, 0, 0)).rejects.toThrow("CHECK constraint failed");
    await expect(insert("p-removed-2", 1, 2, 0)).rejects.toThrow("CHECK constraint failed");
    await expect(insert("p-removed-minus-1", 1, -1, 0)).rejects.toThrow("CHECK constraint failed");
    await expect(insert("p-workspaces-minus-1", 1, 0, -1)).rejects.toThrow("CHECK constraint failed");
    // Inside the object: a throw over RPC is also reported as uncaught there, which fails the run.
    await expect(
      runInDurableObject(stub, (instance: DirectoryObject) => instance.addPerson({ name: "Bob", workspaces: -1 })),
    ).rejects.toThrow("CHECK constraint failed");
    expect(await sql(stub, "SELECT id FROM people WHERE name IN ('P', 'Bob')")).toEqual([{ id: "p-at-bounds" }]);
  });
});
