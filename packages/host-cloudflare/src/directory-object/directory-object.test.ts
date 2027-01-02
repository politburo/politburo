import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { PERSON_WORKSPACES_MAX, Secret } from "@politburo/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PersonTokenKey } from "../person-token/person-token.ts";
import { CLAIM_HOLDS_MS, type DirectoryObject } from "./directory-object.ts";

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
    expect(await stub.person(added.id)).toEqual({ generation: 1, removed: false, workspaces: 2, raisesLimits: "no" });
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

    expect(await stub.person(added.id)).toEqual({ generation: 4, removed: true, workspaces: 0, raisesLimits: "no" });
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

    expect(await stub.removePerson(ada.id)).toEqual({
      id: ada.id,
      name: "Ada",
      removed: true,
      allowance: { workspaces: 0, raisesLimits: "no" },
    });
    expect(await stub.removePerson(ada.id)).toEqual({
      id: ada.id,
      name: "Ada",
      removed: true,
      allowance: { workspaces: 0, raisesLimits: "no" },
    });
    expect(await stub.removePerson("p-never-given")).toBeUndefined();
    await evictDurableObject(stub);

    // Raised once: the removal sent again changes nothing, so a token is never signed at a generation it skipped.
    expect(await stub.person(ada.id)).toEqual({ generation: 2, removed: true, workspaces: 0, raisesLimits: "no" });
    expect(await stub.person(ben.id)).toEqual({ generation: 1, removed: false, workspaces: 0, raisesLimits: "no" });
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
    expect(columns.map((column) => column.name)).toEqual([
      "id",
      "name",
      "generation",
      "removed",
      "workspaces",
      "raises_limits",
    ]);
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
    await expect(
      sql(
        stub,
        "INSERT INTO people (id, name, generation, removed, workspaces, raises_limits) VALUES ('p-r2', 'P', 1, 0, 0, 2)",
      ),
    ).rejects.toThrow("CHECK constraint failed");
    // Inside the object: a throw over RPC is also reported as uncaught there, which fails the run.
    await runInDurableObject(stub, (instance: DirectoryObject) =>
      instance.addPerson({ name: "Bob", workspaces: PERSON_WORKSPACES_MAX }),
    );
    for (const workspaces of [-1, PERSON_WORKSPACES_MAX + 1, 1.5]) {
      await expect(
        runInDurableObject(stub, (instance: DirectoryObject) => instance.addPerson({ name: "Bob", workspaces })),
      ).rejects.toThrow(`A person may make 0 to ${PERSON_WORKSPACES_MAX} workspaces`);
    }
    expect(await sql(stub, "SELECT id, workspaces FROM people WHERE name IN ('P', 'Bob')")).toEqual([
      { id: "p-at-bounds", workspaces: 0 },
      { id: expect.stringMatching(/^p-/), workspaces: PERSON_WORKSPACES_MAX },
    ]);
  });

  it("adds a person with the allowance it is sent, none where absent, and gives back on a retry the allowance the add was sent with (#470 part 4)", async () => {
    const stub = newDirectory();
    const plain = await stub.addPerson({ name: "Plain", workspaces: 0 });
    const allowed = await stub.addPerson({
      name: "Allowed",
      workspaces: 3,
      raisesLimits: "yes",
      commandId: "add-allowed",
    });

    expect(await stub.person(plain.id)).toEqual({ generation: 1, removed: false, workspaces: 0, raisesLimits: "no" });
    expect(await stub.person(allowed.id)).toEqual({
      generation: 1,
      removed: false,
      workspaces: 3,
      raisesLimits: "yes",
    });
    expect(allowed.sentWith).toEqual({ workspaces: 3, raisesLimits: "yes" });
    await stub.setAllowance({ person: allowed.id, workspaces: 1, raisesLimits: "no", commandId: "allow-after-add" });
    // The retry finds its person, and what its add was sent with, not the allowance now.
    expect(await stub.addPerson({ name: "Allowed", workspaces: 0, commandId: "add-allowed" })).toEqual({
      id: allowed.id,
      name: "Allowed",
      generation: 1,
      removed: false,
      sentWith: { workspaces: 3, raisesLimits: "yes" },
    });
    expect(await stub.person(allowed.id)).toEqual({ generation: 1, removed: false, workspaces: 1, raisesLimits: "no" });
  });

  it("sets what it is sent and leaves the rest, and a retry under the same id gives the allowance now and undoes no later change (#470 part 4)", async () => {
    const stub = newDirectory();
    const ada = await stub.addPerson({ name: "Ada", workspaces: 0 });

    expect(await stub.setAllowance({ person: ada.id, workspaces: 5, commandId: "allow-5" })).toEqual({
      kind: "set",
      id: ada.id,
      name: "Ada",
      allowance: { workspaces: 5, raisesLimits: "no" },
    });
    expect(await stub.setAllowance({ person: ada.id, raisesLimits: "yes", commandId: "allow-yes" })).toEqual({
      kind: "set",
      id: ada.id,
      name: "Ada",
      allowance: { workspaces: 5, raisesLimits: "yes" },
    });
    await stub.setAllowance({ person: ada.id, workspaces: 3, commandId: "allow-3" });
    // The allow of 5 arriving late, after the allow of 3, changes nothing.
    expect(await stub.setAllowance({ person: ada.id, workspaces: 5, commandId: "allow-5" })).toEqual({
      kind: "set",
      id: ada.id,
      name: "Ada",
      allowance: { workspaces: 3, raisesLimits: "yes" },
    });
    expect(await stub.person(ada.id)).toEqual({ generation: 1, removed: false, workspaces: 3, raisesLimits: "yes" });
    expect(await stub.people()).toEqual([
      { id: ada.id, name: "Ada", removed: false, allowance: { workspaces: 3, raisesLimits: "yes" } },
    ]);
  });

  it("refuses an allowance under an id that set another's or other values, for a person it never gave, and for one removed (#470 part 4)", async () => {
    const stub = newDirectory();
    const ada = await stub.addPerson({ name: "Ada", workspaces: 0 });
    const ben = await stub.addPerson({ name: "Ben", workspaces: 0 });
    await stub.setAllowance({ person: ada.id, workspaces: 2, commandId: "allow-ada" });

    const refused = (code: string) => ({ kind: "refused", code });
    expect(await stub.setAllowance({ person: ben.id, workspaces: 2, commandId: "allow-ada" })).toEqual(
      refused("command_id_reused"),
    );
    expect(await stub.setAllowance({ person: ada.id, workspaces: 4, commandId: "allow-ada" })).toEqual(
      refused("command_id_reused"),
    );
    expect(
      await stub.setAllowance({ person: ada.id, workspaces: 2, raisesLimits: "no", commandId: "allow-ada" }),
    ).toEqual(refused("command_id_reused"));
    expect(await stub.setAllowance({ person: "p-never", workspaces: 1, commandId: "allow-never" })).toEqual(
      refused("person_unknown"),
    );
    await stub.removePerson(ada.id);
    expect(await stub.setAllowance({ person: ada.id, workspaces: 2, commandId: "allow-ada" })).toEqual(
      refused("person_removed"),
    );
    expect(await stub.setAllowance({ person: ada.id, raisesLimits: "yes", commandId: "allow-gone" })).toEqual(
      refused("person_removed"),
    );
    expect(await stub.person(ben.id)).toEqual({ generation: 1, removed: false, workspaces: 0, raisesLimits: "no" });
    expect(await sql(stub, "SELECT command_id FROM allowances_set ORDER BY command_id")).toEqual([
      { command_id: "allow-ada" },
    ]);
  });

  it("sets no allowance that names nothing, under an empty command id, or past its bound (#470 part 4)", async () => {
    const stub = newDirectory();
    const ada = await stub.addPerson({ name: "Ada", workspaces: 0 });
    const setting = (given: Parameters<DirectoryObject["setAllowance"]>[0]) =>
      // Inside the object: a throw over RPC is also reported as uncaught there, which fails the run.
      runInDurableObject(stub, (instance: DirectoryObject) => instance.setAllowance(given));

    await expect(setting({ person: ada.id, commandId: "allow-nothing" })).rejects.toThrow("names the workspaces");
    await expect(setting({ person: ada.id, workspaces: 1, commandId: "" })).rejects.toThrow("not empty");
    await expect(
      setting({ person: ada.id, workspaces: PERSON_WORKSPACES_MAX + 1, commandId: "allow-101" }),
    ).rejects.toThrow(`A person may make 0 to ${PERSON_WORKSPACES_MAX} workspaces`);
    await expect(setting({ person: ada.id, workspaces: -1, commandId: "allow-minus" })).rejects.toThrow(
      `A person may make 0 to ${PERSON_WORKSPACES_MAX} workspaces`,
    );
    expect(await setting({ person: ada.id, workspaces: PERSON_WORKSPACES_MAX, commandId: "allow-100" })).toMatchObject({
      allowance: { workspaces: PERSON_WORKSPACES_MAX },
    });
    expect(await sql(stub, "SELECT command_id FROM allowances_set")).toEqual([{ command_id: "allow-100" }]);
  });

  it("reads the people a directory held before #470 part 4 as allowed nothing, and an add of theirs sent again as sent with no allowance it kept, whatever it is sent with", async () => {
    // The first four steps as a directory from before this one recorded them, read from one opened now.
    const opened = newDirectory();
    await opened.people();
    const steps = await sql(
      opened,
      "SELECT step, statements FROM directory_schema_steps WHERE step <= 4 ORDER BY step",
    );
    expect(steps).toHaveLength(4);
    const older = newDirectory();
    await runInDurableObject(older, (instance: DirectoryObject) =>
      instance.storage.transaction(async (tx) => {
        await tx.exec(
          "CREATE TABLE directory_schema_steps (step INTEGER PRIMARY KEY, statements TEXT NOT NULL) STRICT",
          [],
        );
        for (const { step, statements } of steps) {
          if (typeof step !== "number" || typeof statements !== "string") throw new Error("a step row is not one");
          const parsed: unknown = JSON.parse(statements);
          if (!Array.isArray(parsed)) throw new Error("a step's statements are not a list");
          for (const statement of parsed) await tx.exec(String(statement), []);
          await tx.exec("INSERT INTO directory_schema_steps (step, statements) VALUES (?, ?)", [step, statements]);
        }
        await tx.exec(
          "INSERT INTO people (id, name, generation, removed, workspaces) VALUES ('p-old', 'Old', 1, 0, 0)",
          [],
        );
        await tx.exec("INSERT INTO people_added (command_id, person) VALUES ('add-old', 'p-old')", []);
      }),
    );

    expect(await older.person("p-old")).toEqual({ generation: 1, removed: false, workspaces: 0, raisesLimits: "no" });
    expect(await older.people()).toEqual([
      { id: "p-old", name: "Old", removed: false, allowance: { workspaces: 0, raisesLimits: "no" } },
    ]);
    for (const sent of [{ workspaces: 0 }, { workspaces: 3, raisesLimits: "yes" }] satisfies readonly {
      readonly workspaces: number;
      readonly raisesLimits?: "yes" | "no";
    }[]) {
      expect(await older.addPerson({ name: "Old", ...sent, commandId: "add-old" })).toEqual({
        id: "p-old",
        name: "Old",
        generation: 1,
        removed: false,
      });
    }
    expect(await sql(older, "SELECT max(step) AS step FROM directory_schema_steps")).toEqual([{ step: 10 }]);
  });
});

describe("a person's claim of a workspace's name (#470 part 5)", () => {
  const NOW = 1_000_000_000;
  const claim = (stub: Stub, name: string, person: string, claimId = `claim-${name}`, now = NOW) =>
    stub.claimWorkspace({ name, person, claimId, topology: "none", now });
  // A row of the person's elsewhere, as a claim or an opened workspace leaves it.
  const rowOf = (stub: Stub, row: { name: string; maker: string; opened: 0 | 1; at: number; released?: 0 | 1 }) =>
    sql(
      stub,
      "INSERT INTO workspaces (name, maker, opened, claim_id, claimed_at, released) VALUES (?, ?, ?, 'earlier', ?, ?)",
      [row.name, row.maker, row.opened, row.at, row.released ?? 0],
    );

  it("claims a name nobody holds for a person allowed one, as its maker, not opened", async () => {
    const stub = newDirectory();
    const person = await stub.addPerson({ name: "Ada", workspaces: 1 });

    expect(await claim(stub, "ada", person.id)).toEqual({ kind: "claimed" });
    expect(await stub.workspace("ada")).toEqual({ maker: person.id, opened: false });
  });

  it("refuses as not allowed a person it never gave, one removed, and one allowed none, writing nothing", async () => {
    const stub = newDirectory();
    const none = await stub.addPerson({ name: "None", workspaces: 0 });
    const removed = await stub.addPerson({ name: "Gone", workspaces: 1 });
    await stub.removePerson(removed.id);

    const answers = [
      await claim(stub, "w", "p-00000000-0000-4000-8000-000000000000"),
      await claim(stub, "w", removed.id),
      await claim(stub, "w", none.id),
    ];

    expect(answers).toEqual(Array(3).fill({ kind: "refused", code: "not_allowed" }));
    expect(await stub.workspace("w")).toBeUndefined();
  });

  it("counts each workspace opened by the person, and each claim held, released or lapsed ones aside, at the bound and one inside it", async () => {
    const cases = [
      { row: { opened: 1, at: NOW - 10 * CLAIM_HOLDS_MS }, answer: "allowance_reached" },
      { row: { opened: 0, at: NOW - CLAIM_HOLDS_MS + 1 }, answer: "allowance_reached" },
      { row: { opened: 0, at: NOW - CLAIM_HOLDS_MS }, answer: "claimed" },
      { row: { opened: 0, at: NOW, released: 1 }, answer: "claimed" },
    ] as const;
    for (const { row, answer } of cases) {
      const stub = newDirectory();
      const person = await stub.addPerson({ name: "Ben", workspaces: 1 });
      await rowOf(stub, { name: "earlier", maker: person.id, ...row });

      const claimed = await claim(stub, "next", person.id);

      expect({ row, claimed }).toEqual({
        row,
        claimed: answer === "claimed" ? { kind: "claimed" } : { kind: "refused", code: answer },
      });
    }
  });

  it("does not count the person's own row for the same name, so a retry and a second apply go on", async () => {
    const stub = newDirectory();
    const person = await stub.addPerson({ name: "Cy", workspaces: 1 });

    expect(await claim(stub, "cy", person.id, "first")).toEqual({ kind: "claimed" });
    expect(await claim(stub, "cy", person.id, "second")).toEqual({ kind: "claimed" });
    await stub.noteOpened("cy", { by: "person", person: person.id });
    expect(await claim(stub, "cy", person.id, "third")).toEqual({ kind: "go_on" });
    expect(await stub.workspace("cy")).toEqual({ maker: person.id, opened: true });
  });

  it("keeps the maker of a row opened already when it is marked opened again by another first apply", async () => {
    const stub = newDirectory();
    const person = await stub.addPerson({ name: "Ez", workspaces: 1 });
    await stub.noteOpened("ez", { by: "person", person: person.id });

    await stub.noteOpened("ez", { by: "owner" });
    await stub.noteOpened("ez", { by: "person", person: "p-00000000-0000-4000-8000-00000000000f" });

    expect(await stub.workspace("ez")).toEqual({ maker: person.id, opened: true });
  });

  it("goes on in a name the person opened, though a lowered number is reached by their others", async () => {
    const stub = newDirectory();
    const person = await stub.addPerson({ name: "Di", workspaces: 1 });
    await rowOf(stub, { name: "other", maker: person.id, opened: 1, at: NOW });
    await rowOf(stub, { name: "own", maker: person.id, opened: 1, at: NOW });

    expect(await claim(stub, "own", person.id)).toEqual({ kind: "go_on" });
    expect(await claim(stub, "next", person.id)).toEqual({ kind: "refused", code: "allowance_reached" });
  });

  it("refuses a name another holds, by an opened workspace or a claim inside its time, and takes over one lapsed at the bound or released", async () => {
    const cases = [
      { row: { opened: 1, at: NOW - 10 * CLAIM_HOLDS_MS }, answer: "name_taken" },
      { row: { opened: 0, at: NOW - CLAIM_HOLDS_MS + 1 }, answer: "name_taken" },
      { row: { opened: 0, at: NOW - CLAIM_HOLDS_MS }, answer: "claimed" },
      { row: { opened: 0, at: NOW, released: 1 }, answer: "claimed" },
    ] as const;
    for (const { row, answer } of cases) {
      const stub = newDirectory();
      const holder = await stub.addPerson({ name: "Holder", workspaces: 1 });
      const other = await stub.addPerson({ name: "Other", workspaces: 1 });
      await rowOf(stub, { name: "shared", maker: holder.id, ...row });

      const claimed = await claim(stub, "shared", other.id);

      expect({ row, claimed, maker: (await stub.workspace("shared"))?.maker }).toEqual({
        row,
        claimed: answer === "claimed" ? { kind: "claimed" } : { kind: "refused", code: answer },
        maker: answer === "claimed" ? other.id : holder.id,
      });
    }
  });

  it("refuses a name the deployment's owner noted inside its time, and takes it over once that lapses", async () => {
    const stub = newDirectory();
    const person = await stub.addPerson({ name: "Dee", workspaces: 1 });
    await stub.noteWorkspace("owners", "none", NOW);

    expect(await claim(stub, "owners", person.id, "c", NOW + CLAIM_HOLDS_MS - 1)).toEqual({
      kind: "refused",
      code: "name_taken",
    });
    expect(await claim(stub, "owners", person.id, "c", NOW + CLAIM_HOLDS_MS)).toEqual({ kind: "claimed" });
  });

  it("goes on, whoever asks, where the workspace holds a topology applied, marking it opened", async () => {
    const stub = newDirectory();
    const person = await stub.addPerson({ name: "Eve", workspaces: 0 });

    expect(
      await stub.claimWorkspace({ name: "live", person: person.id, claimId: "c", topology: "applied", now: NOW }),
    ).toEqual({ kind: "go_on" });
    expect(await stub.workspace("live")).toEqual({ opened: true });
  });

  it("releases only the claim it names, and never a workspace opened", async () => {
    const stub = newDirectory();
    const person = await stub.addPerson({ name: "Fay", workspaces: 1 });
    await claim(stub, "fay", person.id, "first");
    await claim(stub, "fay", person.id, "second");

    await stub.releaseClaim({ name: "fay", claimId: "first" });
    expect(await claim(stub, "other", person.id)).toEqual({ kind: "refused", code: "allowance_reached" });
    await stub.releaseClaim({ name: "fay", claimId: "second" });
    expect(await claim(stub, "other", person.id)).toEqual({ kind: "claimed" });

    await stub.noteOpened("other", { by: "person", person: person.id });
    await stub.releaseClaim({ name: "other", claimId: "claim-other" });
    expect(await stub.workspace("other")).toEqual({ maker: person.id, opened: true });
    expect(await claim(stub, "third", person.id)).toEqual({ kind: "refused", code: "allowance_reached" });
  });

  it("lets the owner's note take over a person's claim once it lapses, and leaves one inside its time", async () => {
    const stub = newDirectory();
    const person = await stub.addPerson({ name: "Gil", workspaces: 1 });
    await claim(stub, "gil", person.id);

    await stub.noteWorkspace("gil", "none", NOW + CLAIM_HOLDS_MS - 1);
    expect(await stub.workspace("gil")).toEqual({ maker: person.id, opened: false });
    await stub.noteWorkspace("gil", "none", NOW + CLAIM_HOLDS_MS);
    expect(await stub.workspace("gil")).toEqual({ opened: false });
  });
});

it("preserves nonempty role holder ids and requires a known workspace for both hints and reports", async () => {
  const stub = newDirectory();
  await stub.notedWorkspaces();
  await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    sql.exec("INSERT INTO workspaces(name) VALUES ('known')");
    const add = (person: string, workspace: string) =>
      sql.exec("INSERT INTO inbox_membership(person, workspace) VALUES (?, ?)", person, workspace);
    expect(() => add("one", "unknown")).toThrow("FOREIGN KEY");
    expect(() => sql.exec("INSERT INTO inbox_report(workspace, state) VALUES ('unknown','pending')")).toThrow(
      "FOREIGN KEY",
    );
    expect(() => add("", "known")).toThrow("CHECK");
    const id = "\u0000a";
    add(id, "known");
    expect(sql.exec("SELECT person FROM inbox_membership WHERE workspace = 'known'").one().person).toBe(id);
  });
});

it("indexes viewer and reverse lookups and keeps a zero revision distinct from an unanswered name", async () => {
  const stub = newDirectory();
  await stub.notedWorkspaces();
  await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    expect(
      sql.exec("SELECT name FROM pragma_table_info('inbox_membership') WHERE pk > 0 ORDER BY pk").toArray(),
    ).toEqual([{ name: "person" }, { name: "workspace" }]);
    expect(sql.exec("SELECT name FROM pragma_index_info('inbox_by_workspace') ORDER BY seqno").toArray()).toEqual([
      { name: "workspace" },
      { name: "person" },
    ]);
    expect(
      sql.exec("SELECT partial FROM pragma_index_list('inbox_report') WHERE name = 'inbox_pending'").one().partial,
    ).toBe(1);
    sql.exec("INSERT INTO workspaces(name) VALUES ('a'), ('b'), ('c')");
    sql.exec("INSERT INTO inbox_membership(person, workspace) VALUES ('one','a'), ('one','b'), ('two','a')");
    expect(() => sql.exec("INSERT INTO inbox_membership VALUES ('one','a')")).toThrow("UNIQUE");
    expect(
      sql.exec("SELECT workspace FROM inbox_membership WHERE person = 'one' ORDER BY workspace").toArray(),
    ).toEqual([{ workspace: "a" }, { workspace: "b" }]);
    expect(
      sql
        .exec("SELECT person FROM inbox_membership INDEXED BY inbox_by_workspace WHERE workspace = 'a' ORDER BY person")
        .toArray(),
    ).toEqual([{ person: "one" }, { person: "two" }]);
    const report = (status: string | null, revision: number | null) =>
      sql.exec("INSERT INTO inbox_report(workspace, state, revision) VALUES ('a', ?, ?)", status, revision);
    expect(() => report(null, 0)).toThrow("NOT NULL");
    for (const [status, revision] of [
      ["reported", null],
      ["reported", -1],
      ["pending", 0],
      ["absent", 1],
      ["unknown", null],
    ] as const)
      expect(() => report(status, revision)).toThrow("CHECK");
    report("reported", 0);
    sql.exec("INSERT INTO inbox_report(workspace, state) VALUES ('b','pending'), ('c','absent')");
    expect(
      sql
        .exec(
          "SELECT workspace FROM inbox_report INDEXED BY inbox_pending WHERE state = 'pending' AND workspace > 'a' ORDER BY workspace LIMIT 1",
        )
        .toArray(),
    ).toEqual([{ workspace: "b" }]);
    expect(sql.exec("SELECT revision FROM inbox_report WHERE workspace = 'a'").one().revision).toBe(0);
    sql.exec("UPDATE inbox_report SET revision = 42 WHERE workspace = 'a'");
    expect(sql.exec("SELECT revision FROM inbox_report WHERE workspace = 'a'").one().revision).toBe(42);
    expect(() => report("reported", 43)).toThrow("UNIQUE");
    const fill = (id: number, scanned: number | null) =>
      sql.exec(
        "INSERT INTO inbox_fill(singleton, after_name, retry_after, scanned) VALUES (?, 'c', NULL, ?)",
        id,
        scanned,
      );
    expect(() => fill(0, 0)).toThrow("CHECK");
    expect(() => fill(2, 0)).toThrow("CHECK");
    expect(() => fill(1, 2)).toThrow("CHECK");
    expect(() => fill(1, null)).toThrow("NOT NULL");
    fill(1, 0);
    expect(sql.exec("SELECT retry_after FROM inbox_fill").one().retry_after).toBeNull();
    sql.exec("UPDATE inbox_fill SET retry_after = 'b'");
    expect(() => fill(1, 1)).toThrow("UNIQUE");
    expect(sql.exec("SELECT * FROM inbox_fill").one()).toEqual({
      singleton: 1,
      after_name: "c",
      retry_after: "b",
      scanned: 0,
    });
  });
});
