import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { listedPeopleAnswer, PERSON_NAME_MAX_LENGTH, REQUEST_BODY_MAX_BYTES, Secret } from "@politburo/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DIRECTORY_MISSING_NOTE } from "../directory-missing/directory-missing.ts";
import { DIRECTORY_NAME, type DirectoryObject } from "../directory-object/directory-object.ts";
import { PersonTokenKey } from "../person-token/person-token.ts";
import { worker } from "../worker/worker.ts";
import { USAGE_DAY, type WorkspaceObject, type WorkspaceUsage } from "../workspace-object/workspace-object.ts";
import { USAGE_ASKED_MAX, type UsageSource, usageOf } from "./deployment-routes.ts";

// The deployment's own operations (#462 part 2), served by the Worker at
// `/d/v1/<operation>` for its owner alone, through the Worker's own fetch.

const ORIGIN = "https://politburo.invalid";
const { DIRECTORY: _directory, ...withoutDirectory } = env;

function ownerToken(): string {
  if (env.OWNER_TOKEN === undefined) throw new Error("The test configuration sets OWNER_TOKEN");
  return env.OWNER_TOKEN;
}

const AS_OWNER = `Owner ${ownerToken()}`;

function request(given: {
  readonly path: string;
  readonly authorization?: string;
  readonly body?: unknown;
  readonly method?: string;
}): Request {
  const { path, authorization, body = {}, method = "POST" } = given;
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: { "content-type": "application/json", ...(authorization === undefined ? {} : { authorization }) },
    ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
  });
}

type Answer = { readonly status: number; readonly body: unknown };

async function call(given: Parameters<typeof request>[0], withEnv: Cloudflare.Env = env): Promise<Answer> {
  const response = await worker.fetch(request(given), withEnv);
  const body: unknown = await response.json();
  // A result comes under `result`, as the core's boundary answers; a refusal under `error`.
  const result: unknown = typeof body === "object" && body !== null ? Reflect.get(body, "result") : undefined;
  return { status: response.status, body: response.status === 200 ? result : body };
}

function addPerson(name: string, commandId: string, authorization: string = AS_OWNER): Promise<Answer> {
  return call({ path: "/d/v1/add_person", authorization, body: { name, commandId: commandId } });
}

function directory(): DurableObjectStub<DirectoryObject> {
  if (env.DIRECTORY === undefined) throw new Error("The test configuration has the directory");
  return env.DIRECTORY.get(env.DIRECTORY.idFromName(DIRECTORY_NAME));
}

// Asks the directory a question first, which brings its schema up to date, so
// a test that reads a table before any request reaches it runs on its own.
async function sql(statement: string, params: readonly (string | number)[] = []): Promise<unknown> {
  await directory().people();
  return runInDurableObject(directory(), (instance: DirectoryObject) =>
    instance.storage.transaction((tx) => tx.query(statement, params)),
  );
}

async function keyOf(): Promise<PersonTokenKey> {
  if (env.DEPLOYMENT_SECRET === undefined) throw new Error("The test configuration sets DEPLOYMENT_SECRET");
  return PersonTokenKey.derive(new Secret(env.DEPLOYMENT_SECRET));
}

type Added = { readonly person: string; readonly name: string; readonly token: string };

function addedOf(answer: Answer): Added {
  expect(answer.status).toBe(200);
  const { body } = answer;
  if (typeof body !== "object" || body === null) throw new Error("add_person answered no object");
  const person: unknown = Reflect.get(body, "person");
  const name: unknown = Reflect.get(body, "name");
  const token: unknown = Reflect.get(body, "token");
  if (typeof person !== "string" || typeof name !== "string" || typeof token !== "string") {
    throw new Error("add_person answered no person, name and token");
  }
  return { person, name, token };
}

afterEach(() => vi.restoreAllMocks());

describe("add_person", () => {
  it("adds a person and answers a token that names them at their first generation", async () => {
    const added = addedOf(await addPerson("Ada", "add-ada"));

    expect(added.name).toBe("Ada");
    expect(added.person).toMatch(/^p-/);
    expect(await (await keyOf()).verify(new Secret(added.token))).toEqual({
      person: added.person,
      generation: 1,
    });
  });

  it("sent again with the same command id, adds nobody and answers the same token", async () => {
    const first = addedOf(await addPerson("Brook", "add-brook"));
    const again = addedOf(await addPerson("Brook", "add-brook"));

    expect(again).toEqual(first);
    expect(await sql("SELECT count(*) AS n FROM people WHERE name = 'Brook'")).toEqual([{ n: 1 }]);
  });

  it("sent again with the same command id and another name, answers the person the first call made, by the first name", async () => {
    const first = addedOf(await addPerson("Bryn", "add-bryn"));
    const again = addedOf(await addPerson("Someone Else", "add-bryn"));

    expect(again).toEqual(first);
    expect(await sql("SELECT count(*) AS n FROM people WHERE name = 'Someone Else'")).toEqual([{ n: 0 }]);
  });

  it("sent again with the same command id, signs the generation the directory holds now, not the first", async () => {
    const first = addedOf(await addPerson("Gen", "add-gen"));
    await sql("UPDATE people SET generation = 2 WHERE id = ?", [first.person]);

    const again = addedOf(await addPerson("Gen", "add-gen"));

    expect(await (await keyOf()).verify(new Secret(again.token))).toEqual({ person: first.person, generation: 2 });
  });

  it("with no DEPLOYMENT_SECRET, stores nobody, and answers the fault logged as the Worker's others are", async () => {
    const { DEPLOYMENT_SECRET: _secret, ...withoutSecret } = env;
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const answer = await call(
      { path: "/d/v1/add_person", authorization: AS_OWNER, body: { name: "Nil", commandId: "add-nil" } },
      withoutSecret,
    );

    expect(answer).toEqual({ status: 500, body: { error: { code: "fault" } } });
    expect(String(logged.mock.calls[0]?.[0])).toContain("the deployment's routes");
    expect(await sql("SELECT count(*) AS n FROM people_added WHERE command_id = 'add-nil'")).toEqual([{ n: 0 }]);
    expect(await sql("SELECT count(*) AS n FROM people WHERE name = 'Nil'")).toEqual([{ n: 0 }]);
  });

  it("run a second time, with a new command id, adds a second person with a token of their own", async () => {
    const first = addedOf(await addPerson("Cyd", "add-cyd-1"));
    const second = addedOf(await addPerson("Cyd", "add-cyd-2"));

    expect(second.person).not.toBe(first.person);
    expect(second.token).not.toBe(first.token);
    expect(await sql("SELECT count(*) AS n FROM people WHERE name = 'Cyd'")).toEqual([{ n: 2 }]);
  });

  it("keeps the token nowhere: no row of the directory and no log holds it", async () => {
    const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn")];

    const added = addedOf(await addPerson("Dee", "add-dee"));

    const tables = await sql("SELECT name FROM sqlite_schema WHERE type = 'table'");
    if (!Array.isArray(tables)) throw new Error("No tables read");
    for (const table of tables) {
      const rows = await sql(`SELECT * FROM "${String(Reflect.get(table, "name"))}"`);
      expect(JSON.stringify(rows)).not.toContain(added.token);
      expect(JSON.stringify(rows)).not.toContain(added.token.split(".").at(-1));
    }
    for (const log of logs) expect(JSON.stringify(log.mock.calls)).not.toContain(added.token);
  });

  it("takes a name at its bound, and refuses one past it", async () => {
    const atBound = "n".repeat(PERSON_NAME_MAX_LENGTH);

    expect(addedOf(await addPerson(atBound, "add-at-bound")).name).toBe(atBound);
    expect(await addPerson(`${atBound}n`, "add-past-bound")).toEqual({
      status: 400,
      body: { error: { code: "request_invalid" } },
    });
  });

  it("refuses a name that is blank, holds a control character or is not well formed, and adds nobody", async () => {
    const before = await sql("SELECT count(*) AS n FROM people");

    for (const [name, commandId] of [
      ["", "blank-1"],
      ["   ", "blank-2"],
      ["Eve\u001b[2J", "control"],
      ["Eve\nMallory", "newline"],
      ["\ud800", "lone-surrogate"],
    ] as const) {
      expect(await addPerson(name, commandId)).toEqual({ status: 400, body: { error: { code: "request_invalid" } } });
    }
    expect(await sql("SELECT count(*) AS n FROM people")).toEqual(before);
  });

  it("refuses a body with a key more or less, or a command id that is not an id", async () => {
    for (const body of [
      { name: "Fay" },
      { commandId: "add-fay" },
      { name: "Fay", commandId: "add-fay", workspace: "build" },
      { name: "Fay", commandId: "-add-fay" },
      { name: "Fay", commandId: "a".repeat(65) },
      { name: 7, commandId: "add-fay" },
      ["Fay", "add-fay"],
    ]) {
      expect(await call({ path: "/d/v1/add_person", authorization: AS_OWNER, body })).toEqual({
        status: 400,
        body: { error: { code: "request_invalid" } },
      });
    }
    expect(addedOf(await addPerson("Fay", "a".repeat(64))).name).toBe("Fay");
  });
});

describe("list_people", () => {
  it("shows each person the directory holds, a removed one marked so", async () => {
    const kept = addedOf(await addPerson("Gil", "add-gil"));
    const removed = addedOf(await addPerson("Hal", "add-hal"));
    await sql("UPDATE people SET removed = 1 WHERE id = ?", [removed.person]);

    const listed = await call({ path: "/d/v1/list_people", authorization: AS_OWNER });

    expect(listed.status).toBe(200);
    expect(listed.body).toMatchObject({
      people: expect.arrayContaining([
        { person: kept.person, name: "Gil", removed: false },
        { person: removed.person, name: "Hal", removed: true },
      ]),
    });
    expect(JSON.stringify(listed.body)).not.toContain(kept.token);
  });

  it("shows a workspace someone else made with its maker, whether open, its positions heard from and a day's writes, and not the owner's own", async () => {
    const maker = addedOf(await addPerson("Ivy", "add-ivy"));
    const applied = await call({
      path: "/w/ivy-made/v1/apply_topology",
      authorization: AS_OWNER,
      body: {
        commandId: "apply",
        topology: "secret-topology-name",
        baseVersion: 0,
        document: { topology: "secret-topology-name", teams: { t: { lead: { role: "lead" } } } },
      },
    });
    expect(applied.status).toBe(200);
    await sql("UPDATE workspaces SET maker = ? WHERE name = 'ivy-made'", [maker.person]);
    await call({
      path: "/w/owners-own/v1/apply_topology",
      authorization: AS_OWNER,
      body: { commandId: "apply", topology: "b", baseVersion: 0, document: { topology: "b", teams: {} } },
    });

    const listed = await call({ path: "/d/v1/list_people", authorization: AS_OWNER });

    expect(listed.status).toBe(200);
    const { body } = listed;
    if (typeof body !== "object" || body === null) throw new Error("list_people answered no object");
    const workspaces: unknown = Reflect.get(body, "workspaces");
    expect(workspaces).toEqual([
      {
        workspace: "ivy-made",
        maker: maker.person,
        opened: true,
        usage: { positionsHeard: 0, writtenInDay: expect.any(Number) },
      },
    ]);
    const read = listedPeopleAnswer.parse(body);
    expect(read.workspaces[0]?.usage?.writtenInDay).toBeGreaterThan(0);
    expect(JSON.stringify(body)).not.toContain("secret-topology-name");
    expect(body).not.toHaveProperty("stoppedShort");
  });

  it(`names every workspace, asks at most ${USAGE_ASKED_MAX} what they use, and says it stopped short of the rest`, async () => {
    const maker = addedOf(await addPerson("Jo", "add-jo"));
    await sql("DELETE FROM workspaces WHERE maker IS NOT NULL");
    for (let index = 0; index < USAGE_ASKED_MAX; index++) {
      await sql("INSERT INTO workspaces (name, maker) VALUES (?, ?)", [
        `jo-${String(index).padStart(3, "0")}`,
        maker.person,
      ]);
    }

    const atBound = await call({ path: "/d/v1/list_people", authorization: AS_OWNER });
    expect(atBound.body).not.toHaveProperty("stoppedShort");
    expect(Reflect.get(Object(atBound.body), "workspaces")).toHaveLength(USAGE_ASKED_MAX);

    await sql("INSERT INTO workspaces (name, maker) VALUES ('jo-zzz', ?)", [maker.person]);
    const pastBound = await call({ path: "/d/v1/list_people", authorization: AS_OWNER });
    const past = listedPeopleAnswer.parse(pastBound.body).workspaces;
    expect(past).toHaveLength(USAGE_ASKED_MAX + 1);
    expect(past.filter((each) => each.usage !== undefined)).toHaveLength(USAGE_ASKED_MAX);
    expect(past.at(-1)).toEqual({ workspace: "jo-zzz", maker: maker.person, opened: false });
    expect(pastBound.body).toMatchObject({ stoppedShort: { asked: USAGE_ASKED_MAX, of: USAGE_ASKED_MAX + 1 } });
    await sql("DELETE FROM workspaces WHERE maker IS NOT NULL");
  });

  it("refuses a body that is not an empty object", async () => {
    expect(await call({ path: "/d/v1/list_people", authorization: AS_OWNER, body: { all: true } })).toEqual({
      status: 400,
      body: { error: { code: "request_invalid" } },
    });
  });
});

// A directory of the test's own, whose calls throw what `failures` gives
// until it runs out, and then are the deployment's own directory's.
function failingDirectory(failures: unknown[]): Cloudflare.Env {
  const thrown = async <T>(answer: () => Promise<T>): Promise<T> => {
    const failure = failures.shift();
    if (failure !== undefined) throw failure;
    return answer();
  };
  const stub = {
    addPerson: (given: Parameters<DirectoryObject["addPerson"]>[0]) => thrown(() => directory().addPerson(given)),
    people: () => thrown(() => directory().people()),
    othersWorkspaces: () => thrown(() => directory().othersWorkspaces()),
  };
  const withFake = { ...env };
  Object.defineProperty(withFake, "DIRECTORY", { value: { idFromName: () => DIRECTORY_NAME, get: () => stub } });
  return withFake;
}

function reset(): Error {
  return Object.assign(new Error("Durable Object reset because its code was updated."), { retryable: true });
}

describe("a directory that is reset", () => {
  it("is asked once more, logged as a notice, and the add is answered once", async () => {
    const told = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const faults = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const answer = await call(
      { path: "/d/v1/add_person", authorization: AS_OWNER, body: { name: "Reset", commandId: "add-reset" } },
      failingDirectory([reset()]),
    );

    expect(addedOf(answer).name).toBe("Reset");
    expect(String(told.mock.calls[0]?.[0])).toContain("cut off during add_person; asking it once more");
    expect(faults).not.toHaveBeenCalled();
    expect(await sql("SELECT count(*) AS n FROM people_added WHERE command_id = 'add-reset'")).toEqual([{ n: 1 }]);
  });

  it("reset again is answered 503 host_unavailable, logged as a notice and not a fault", async () => {
    const told = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const faults = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const answer = await call(
      { path: "/d/v1/list_people", authorization: AS_OWNER, body: {} },
      failingDirectory([reset(), reset()]),
    );

    expect(answer.status).toBe(503);
    expect(answer.body).toMatchObject({ error: { code: "host_unavailable" } });
    expect(String(told.mock.calls[1]?.[0])).toContain("the deployment's directory could not answer");
    expect(faults).not.toHaveBeenCalled();
  });

  it("is a fault, answered 500 and asked once only, when its error is not marked retryable", async () => {
    const faults = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failures: unknown[] = [new Error("a schema step that differs"), reset()];

    const answer = await call(
      { path: "/d/v1/list_people", authorization: AS_OWNER, body: {} },
      failingDirectory(failures),
    );

    expect(answer).toEqual({ status: 500, body: { error: { code: "fault" } } });
    expect(String(faults.mock.calls[0]?.[0])).toContain("the deployment's routes");
    expect(failures).toHaveLength(1);
  });
});

describe("a workspace's usage", () => {
  function workspace(name: string): DurableObjectStub<WorkspaceObject> {
    return env.WORKSPACE.getByName(name);
  }

  it("counts the positions it heard from, one row of last_heard each", async () => {
    await call({
      path: "/w/heard-from/v1/apply_topology",
      authorization: AS_OWNER,
      body: { commandId: "apply", topology: "h", baseVersion: 0, document: { topology: "h", teams: {} } },
    });
    await runInDurableObject(workspace("heard-from"), (instance: WorkspaceObject) =>
      instance.storage.transaction(async (tx) => {
        await tx.query(
          "INSERT INTO last_heard (position_id, generation, heard_at) VALUES ('a', 1, 0), ('b', 1, 0)",
          [],
        );
      }),
    );

    expect((await workspace("heard-from").usage(Date.now())).positionsHeard).toBe(2);
  });

  it("counts an event written within the day before the time asked, and not one written a day or more before", async () => {
    await call({
      path: "/w/day-old/v1/apply_topology",
      authorization: AS_OWNER,
      body: { commandId: "apply", topology: "d", baseVersion: 0, document: { topology: "d", teams: {} } },
    });
    const rows = await runInDurableObject(workspace("day-old"), (instance: WorkspaceObject) =>
      instance.storage.transaction((tx) => tx.query("SELECT count(*) AS n, max(recorded_at) AS last FROM events", [])),
    );
    const n = Number(rows[0]?.n);
    const last = Number(rows[0]?.last);

    expect((await workspace("day-old").usage(last + USAGE_DAY - 1)).writtenInDay).toBeGreaterThan(0);
    expect((await workspace("day-old").usage(last + USAGE_DAY - 1)).writtenInDay).toBeLessThanOrEqual(n);
    expect((await workspace("day-old").usage(last + USAGE_DAY)).writtenInDay).toBe(0);
  });
});

describe("usageOf", () => {
  const USAGE: WorkspaceUsage = { positionsHeard: 2, writtenInDay: 9 };

  function answeringAfter(ms: number): UsageSource {
    return {
      getByName: () => ({
        usage: () => new Promise<WorkspaceUsage>((resolve) => setTimeout(() => resolve(USAGE), ms)),
      }),
    };
  }

  it("takes an answer that comes within the wait, and gives up on one that comes after it", async () => {
    vi.useFakeTimers();
    try {
      const inTime = usageOf({ source: answeringAfter(999), workspace: "w", now: 0, waitMs: 1_000 });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await inTime).toEqual(USAGE);

      const late = usageOf({ source: answeringAfter(1_001), workspace: "w", now: 0, waitMs: 1_000 });
      await vi.advanceTimersByTimeAsync(1_001);
      expect(await late).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up on a workspace that throws, and logs the fault", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const throwing: UsageSource = { getByName: () => ({ usage: () => Promise.reject(new Error("broken")) }) };

    expect(await usageOf({ source: throwing, workspace: "w", now: 0, waitMs: 1_000 })).toBeUndefined();
    expect(logged).toHaveBeenCalled();
  });
});

describe("who reaches the deployment's routes", () => {
  it("answers a person's token as a path the Worker does not serve, and adds nobody", async () => {
    const guest = addedOf(await addPerson("Kim", "add-kim"));
    const asGuest = `Person ${guest.token}`;
    const before = await sql("SELECT count(*) AS n FROM people");

    for (const path of ["/d/v1/add_person", "/d/v1/list_people", "/d/v1/no_such"]) {
      expect(
        await call({ path, authorization: asGuest, body: { name: "Lee", commandId: `guest-${path.length}` } }),
      ).toEqual({ status: 404, body: { error: { code: "route_unknown" } } });
    }
    expect(await sql("SELECT count(*) AS n FROM people")).toEqual(before);
  });

  it("answers no credential, and a wrong owner token, the same", async () => {
    for (const authorization of [undefined, "Owner not-the-owner-token", "Bearer x"]) {
      expect(
        await call({ path: "/d/v1/list_people", ...(authorization === undefined ? {} : { authorization }) }),
      ).toEqual({ status: 404, body: { error: { code: "route_unknown" } } });
    }
  });

  it("answers the owner 404 for an operation it does not serve, and 405 for a method other than POST", async () => {
    expect(await call({ path: "/d/v1/remove_person", authorization: AS_OWNER })).toEqual({
      status: 404,
      body: { error: { code: "route_unknown" } },
    });
    expect(await call({ path: "/d/v1/list_people", authorization: AS_OWNER, method: "GET" })).toEqual({
      status: 405,
      body: { error: { code: "method_not_allowed" } },
    });
    const response = await worker.fetch(
      request({ path: "/d/v1/list_people", authorization: AS_OWNER, method: "GET" }),
      env,
    );
    expect(response.headers.get("allow")).toBe("POST");
  });

  it("takes a JSON content type with parameters, in any case, and refuses any other", async () => {
    const asked = (contentType: string): Promise<Response> =>
      worker.fetch(
        new Request(`${ORIGIN}/d/v1/list_people`, {
          method: "POST",
          headers: { "content-type": contentType, authorization: AS_OWNER },
          body: "{}",
        }),
        env,
      );

    expect((await asked("Application/JSON; charset=utf-8")).status).toBe(200);
    const refused = await asked("text/plain");
    expect([refused.status, await refused.json()]).toEqual([
      415,
      { error: { code: "request_content_type_unsupported" } },
    ]);
  });

  it(`takes a body of ${REQUEST_BODY_MAX_BYTES} bytes, and refuses one a byte longer`, async () => {
    const padded = (bytes: number): Promise<Response> =>
      worker.fetch(
        new Request(`${ORIGIN}/d/v1/list_people`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: AS_OWNER },
          body: `{}${" ".repeat(bytes - 2)}`,
        }),
        env,
      );

    expect((await padded(REQUEST_BODY_MAX_BYTES)).status).toBe(200);
    const past = await padded(REQUEST_BODY_MAX_BYTES + 1);
    expect([past.status, await past.json()]).toEqual([413, { error: { code: "request_body_too_large" } }]);
  });

  it("answers the owner a fault, logged, where OWNER_PERSON_ID is missing, and anyone else as a path it does not serve", async () => {
    const { OWNER_PERSON_ID: _id, ...withoutOwnerId } = env;
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

    for (const path of ["/d/v1/add_person", "/d/v1/list_people"]) {
      const body = path.endsWith("add_person") ? { name: "Mo", commandId: "mo-no-owner-id" } : {};
      expect(await call({ path, authorization: AS_OWNER, body }, withoutOwnerId)).toEqual({
        status: 500,
        body: { error: { code: "fault" } },
      });
      expect(await call({ path, body }, withoutOwnerId)).toEqual({
        status: 404,
        body: { error: { code: "route_unknown" } },
      });
    }
    expect(String(logged.mock.calls[0]?.[0])).toContain("the deployment's routes");
    expect(String(logged.mock.calls[0]?.[1])).toContain("OWNER_PERSON_ID");
    expect(await sql("SELECT count(*) AS n FROM people_added WHERE command_id = 'mo-no-owner-id'")).toEqual([{ n: 0 }]);
  });

  it("refuses the owner, on a deployment with no directory, with the words the smoke run says", async () => {
    for (const path of ["/d/v1/add_person", "/d/v1/list_people"]) {
      const answer = await call(
        { path, authorization: AS_OWNER, body: path.endsWith("add_person") ? { name: "Mo", commandId: "mo" } : {} },
        withoutDirectory,
      );
      expect(answer).toEqual({
        status: 409,
        body: { error: { code: "directory_missing", message: DIRECTORY_MISSING_NOTE } },
      });
    }
  });
});
