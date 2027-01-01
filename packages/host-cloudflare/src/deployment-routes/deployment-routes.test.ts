import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  DEPLOYMENT_OPERATIONS,
  isPersonName,
  listedPeopleAnswer,
  PERSON_NAME_MAX_LENGTH,
  PERSON_WORKSPACES_MAX,
  REQUEST_BODY_MAX_BYTES,
  removalAnswer,
  SESSION_LINK_HEADER,
  Secret,
  type TopologyName,
  topologyName,
  type WorkspaceRemoval,
} from "@politburo/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DIRECTORY_MISSING_NOTE } from "../directory-missing/directory-missing.ts";
import { DIRECTORY_NAME, type DirectoryObject, type RenewedPerson } from "../directory-object/directory-object.ts";
import { PersonTokenKey } from "../person-token/person-token.ts";
import { worker } from "../worker/worker.ts";
import { USAGE_DAY, type WorkspaceObject, type WorkspaceUsage } from "../workspace-object/workspace-object.ts";
import { removalOf, USAGE_ASKED_MAX, USAGE_WAIT_MS, type UsageSource, usageOf } from "./deployment-routes.ts";

// The deployment's own operations (#462 part 2), served by the Worker at
// `/d/v1/<operation>` for its owner alone, through the Worker's own fetch.

const ORIGIN = "https://politburo.invalid";
const { DIRECTORY: _directory, ...withoutDirectory } = env;

function ownerToken(): string {
  if (env.OWNER_TOKEN === undefined) throw new Error("The test configuration sets OWNER_TOKEN");
  return env.OWNER_TOKEN;
}

const AS_OWNER = `Owner ${ownerToken()}`;

function topologyNamed(text: string): TopologyName {
  const named = topologyName(text);
  if (!named.ok) throw new Error(`${text} is not a topology's name`);
  return named.value;
}

// A person's id in the directory's shape that it never gave.
const NOBODY = "p-00000000-0000-4000-8000-000000000000";

function ownerPersonId(): string {
  if (env.OWNER_PERSON_ID === undefined) throw new Error("The test configuration sets OWNER_PERSON_ID");
  return env.OWNER_PERSON_ID;
}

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

// Alarm storage creates private platform tables that application SQL
// cannot read. Enumerate every application table, including future ones.
const APPLICATION_TABLES = "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB '_cf_*'";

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
  it("refuses an invite in the name without storing it or spending the command id", async () => {
    const invite = `pbsi_a.${"0".repeat(64)}`;
    expect(await addPerson(`prefix ${invite}`, "invite-name")).toEqual({
      status: 400,
      body: { error: { code: "standing_invite_in_text", field: "name" } },
    });
    const short = invite.slice(0, -1);
    expect(addedOf(await addPerson(short, "invite-name")).name).toBe(short);
  });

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

  it("sent again with the same command id for a person removed since, refuses and signs no token", async () => {
    const first = addedOf(await addPerson("Gone", "add-gone"));
    await sql("UPDATE people SET removed = 1 WHERE id = ?", [first.person]);

    expect(await addPerson("Gone", "add-gone")).toEqual({ status: 409, body: { error: { code: "person_removed" } } });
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

    const tables = await sql(APPLICATION_TABLES);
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

function renewPerson(person: string, commandId: string, authorization: string = AS_OWNER): Promise<Answer> {
  return call({ path: "/d/v1/renew_person", authorization, body: { person, commandId } });
}

/** A workspace with topology `build` applied by the owner and `person` bound as its owner. */
async function boundIn(workspace: string, person: string): Promise<void> {
  const applied = await call({
    path: `/w/${workspace}/v1/apply_topology`,
    authorization: AS_OWNER,
    body: {
      commandId: "apply",
      topology: "build",
      baseVersion: 0,
      document: { topology: "build", teams: { t: { lead: { role: "lead" } } } },
    },
  });
  expect(applied.status).toBe(200);
  const bound = await call({
    path: `/w/${workspace}/v1/bind_role`,
    authorization: AS_OWNER,
    body: { commandId: `bind-${person}`, topology: "build", person, role: "owner" },
  });
  expect(bound.status).toBe(200);
}

/** What `list_positions` answers a token in `workspace`: 200 for a person served, `caller_unidentified` for nobody. */
async function listedAs(workspace: string, token: string): Promise<Answer> {
  return call({
    path: `/w/${workspace}/v1/list_positions`,
    authorization: `Person ${token}`,
    body: { topology: "build", after: 0 },
  });
}

describe("renew_person", () => {
  it("answers a new token for the same person, after which every earlier token reads as nobody", async () => {
    const added = addedOf(await addPerson("Nell", "add-nell"));
    await boundIn("nell-bound", added.person);
    expect((await listedAs("nell-bound", added.token)).status).toBe(200);

    const renewed = addedOf(await renewPerson(added.person, "renew-nell"));

    expect(renewed.person).toBe(added.person);
    expect(renewed.name).toBe("Nell");
    expect(renewed.token).not.toBe(added.token);
    expect(await (await keyOf()).verify(new Secret(renewed.token))).toEqual({ person: added.person, generation: 2 });
    expect((await listedAs("nell-bound", renewed.token)).status).toBe(200);
    expect(await listedAs("nell-bound", added.token)).toEqual({
      status: 401,
      body: { error: { code: "caller_unidentified" } },
    });
  });

  it("renews a person by their id whatever name the directory keeps, one the rule on names refuses today too", async () => {
    // A name kept under an earlier rule stays the person's: renewing takes the id alone and never judges it.
    const added = addedOf(await addPerson("Kit", "add-kit"));
    const kept = "Kit\u202e;\n";
    expect(isPersonName(kept)).toBe(false);
    await sql("UPDATE people SET name = ? WHERE id = ?", [kept, added.person]);

    const renewed = addedOf(await renewPerson(added.person, "renew-kit"));

    expect([renewed.person, renewed.name]).toEqual([added.person, kept]);
    expect(await (await keyOf()).verify(new Secret(renewed.token))).toEqual({ person: added.person, generation: 2 });
  });

  it("with no DEPLOYMENT_SECRET, raises nothing, so every token of theirs still works, and answers the fault logged", async () => {
    const added = addedOf(await addPerson("Noa", "add-noa"));
    const { DEPLOYMENT_SECRET: _secret, ...withoutSecret } = env;
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const answer = await call(
      { path: "/d/v1/renew_person", authorization: AS_OWNER, body: { person: added.person, commandId: "renew-noa" } },
      withoutSecret,
    );

    expect(answer).toEqual({ status: 500, body: { error: { code: "fault" } } });
    expect(String(logged.mock.calls[0]?.[0])).toContain("the deployment's routes");
    expect(await sql("SELECT generation FROM people WHERE id = ?", [added.person])).toEqual([{ generation: 1 }]);
    expect(await sql("SELECT count(*) AS n FROM people_renewed WHERE command_id = 'renew-noa'")).toEqual([{ n: 0 }]);
  });

  it("sent again with the same command id, renews nothing more and answers the same token", async () => {
    const added = addedOf(await addPerson("Oz", "add-oz"));
    const first = addedOf(await renewPerson(added.person, "renew-oz"));
    const again = addedOf(await renewPerson(added.person, "renew-oz"));

    expect(again).toEqual(first);
    expect(await sql("SELECT generation FROM people WHERE id = ?", [added.person])).toEqual([{ generation: 2 }]);
  });

  it("sent again with an earlier renewal's command id after a later renewal, answers the newest token, which works", async () => {
    const added = addedOf(await addPerson("Vic", "add-vic"));
    await boundIn("vic-bound", added.person);
    addedOf(await renewPerson(added.person, "renew-vic-1"));
    const later = addedOf(await renewPerson(added.person, "renew-vic-2"));

    const again = addedOf(await renewPerson(added.person, "renew-vic-1"));

    expect(again).toEqual(later);
    expect((await listedAs("vic-bound", again.token)).status).toBe(200);
    expect(await sql("SELECT generation FROM people WHERE id = ?", [added.person])).toEqual([{ generation: 3 }]);
  });

  it("run again with a new command id, renews again and ends the token before", async () => {
    const added = addedOf(await addPerson("Pax", "add-pax"));
    await boundIn("pax-bound", added.person);
    const first = addedOf(await renewPerson(added.person, "renew-pax-1"));
    const second = addedOf(await renewPerson(added.person, "renew-pax-2"));

    expect(await (await keyOf()).verify(new Secret(second.token))).toEqual({ person: added.person, generation: 3 });
    expect((await listedAs("pax-bound", first.token)).status).toBe(401);
    expect((await listedAs("pax-bound", second.token)).status).toBe(200);
  });

  it("refuses a person who was removed, the retry of a renewal made before the removal too, and raises nothing", async () => {
    const added = addedOf(await addPerson("Quill", "add-quill"));
    const before = addedOf(await renewPerson(added.person, "renew-quill-before"));
    await sql("UPDATE people SET removed = 1 WHERE id = ?", [added.person]);

    for (const commandId of ["renew-quill-after", "renew-quill-before"]) {
      expect(await renewPerson(added.person, commandId)).toEqual({
        status: 409,
        body: { error: { code: "person_removed" } },
      });
    }
    expect(await sql("SELECT generation FROM people WHERE id = ?", [added.person])).toEqual([{ generation: 2 }]);
    expect(before.person).toBe(added.person);
  });

  it("refuses a person the directory does not hold, and a command id that renewed another person", async () => {
    const rory = addedOf(await addPerson("Rory", "add-rory"));
    const sol = addedOf(await addPerson("Sol", "add-sol"));
    addedOf(await renewPerson(rory.person, "renew-shared"));

    expect(await renewPerson("p-00000000-0000-4000-8000-00000000dead", "renew-nobody")).toEqual({
      status: 404,
      body: { error: { code: "person_unknown" } },
    });
    expect(await renewPerson(sol.person, "renew-shared")).toEqual({
      status: 409,
      body: { error: { code: "command_id_reused" } },
    });
    expect(await sql("SELECT generation FROM people WHERE id = ?", [sol.person])).toEqual([{ generation: 1 }]);
  });

  it("refuses a body with a key more or less, or a person that is not a person's id", async () => {
    const added = addedOf(await addPerson("Tam", "add-tam"));
    for (const body of [
      { person: added.person },
      { commandId: "renew-tam" },
      { person: added.person, commandId: "renew-tam", name: "Tam" },
      { person: "owner", commandId: "renew-tam" },
      { person: added.person, commandId: "-renew" },
    ]) {
      expect(await call({ path: "/d/v1/renew_person", authorization: AS_OWNER, body })).toEqual({
        status: 400,
        body: { error: { code: "request_invalid" } },
      });
    }
    expect(await sql("SELECT generation FROM people WHERE id = ?", [added.person])).toEqual([{ generation: 1 }]);
  });

  it("keeps the new token nowhere: no row of the directory and no log holds it", async () => {
    const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn")];
    const added = addedOf(await addPerson("Uma", "add-uma"));

    const renewed = addedOf(await renewPerson(added.person, "renew-uma"));

    const tables = await sql(APPLICATION_TABLES);
    if (!Array.isArray(tables)) throw new Error("No tables read");
    for (const table of tables) {
      const rows = await sql(`SELECT * FROM "${String(Reflect.get(table, "name"))}"`);
      expect(JSON.stringify(rows)).not.toContain(renewed.token.split(".").at(-1));
    }
    for (const log of logs) expect(JSON.stringify(log.mock.calls)).not.toContain(renewed.token);
  });
});

function setAllowance(body: Record<string, unknown>, authorization: string = AS_OWNER): Promise<Answer> {
  return call({ path: "/d/v1/set_allowance", authorization, body });
}

// Later removal tests page through every known name. Remove these
// fixtures and their dependent rows together, keeping foreign keys on.
async function clearMadeWorkspaces(): Promise<void> {
  await runInDurableObject(directory(), (instance: DirectoryObject) =>
    instance.storage.transaction(async (tx) => {
      const made = "SELECT name FROM workspaces WHERE maker IS NOT NULL";
      await tx.exec(`DELETE FROM inbox_membership WHERE workspace IN (${made})`, []);
      await tx.exec(`DELETE FROM inbox_report WHERE workspace IN (${made})`, []);
      await tx.exec("DELETE FROM workspaces WHERE maker IS NOT NULL", []);
    }),
  );
}

function allowanceOf(person: string): Promise<unknown> {
  return sql("SELECT workspaces, raises_limits FROM people WHERE id = ?", [person]);
}

describe("a person's allowance (#470 part 4)", () => {
  it("is given with add_person, none where absent, and a retry with another allowance is refused while one after a change is not", async () => {
    const none = addedOf(await addPerson("Ivo", "add-ivo"));
    const body = { name: "Juno", commandId: "add-juno", workspaces: 3, raisesLimits: "yes" };
    const juno = addedOf(await call({ path: "/d/v1/add_person", authorization: AS_OWNER, body }));

    expect(await allowanceOf(none.person)).toEqual([{ workspaces: 0, raises_limits: 0 }]);
    expect(await allowanceOf(juno.person)).toEqual([{ workspaces: 3, raises_limits: 1 }]);
    for (const other of [
      { workspaces: 2 },
      { raisesLimits: "no" },
      { workspaces: undefined, raisesLimits: undefined },
    ]) {
      const sent = JSON.parse(JSON.stringify({ ...body, ...other }));
      expect(await call({ path: "/d/v1/add_person", authorization: AS_OWNER, body: sent })).toEqual({
        status: 409,
        body: { error: { code: "command_id_reused" } },
      });
    }
    expect(await setAllowance({ person: juno.person, workspaces: 1, commandId: "allow-juno" })).toMatchObject({
      status: 200,
    });
    expect(addedOf(await call({ path: "/d/v1/add_person", authorization: AS_OWNER, body }))).toEqual(juno);
    expect(await allowanceOf(juno.person)).toEqual([{ workspaces: 1, raises_limits: 1 }]);
    expect(await sql("SELECT count(*) AS n FROM people WHERE name = 'Juno'")).toEqual([{ n: 1 }]);
  });

  it("gives back an add with an allowance that a directory from before stored just after a deploy, at once and when sent again", async () => {
    // A directory from before #470 part 4 answers with no allowance beside the person, and keeps none under the id.
    const older = { ...env };
    const stub = {
      addPerson: async (given: Parameters<DirectoryObject["addPerson"]>[0]) => {
        const added = await directory().addPerson({ name: given.name, workspaces: given.workspaces });
        await sql("INSERT INTO people_added (command_id, person) VALUES (?, ?)", [String(given.commandId), added.id]);
        return { id: added.id, name: added.name, generation: added.generation, removed: added.removed };
      },
    };
    Object.defineProperty(older, "DIRECTORY", { value: { idFromName: () => DIRECTORY_NAME, get: () => stub } });
    const body = { name: "Window", commandId: "add-window", workspaces: 3, raisesLimits: "yes" };

    const first = addedOf(await call({ path: "/d/v1/add_person", authorization: AS_OWNER, body }, older));
    const again = addedOf(await call({ path: "/d/v1/add_person", authorization: AS_OWNER, body }));

    expect(again).toEqual(first);
    expect(await sql("SELECT workspaces, raises_limits FROM people_added WHERE command_id = 'add-window'")).toEqual([
      { workspaces: null, raises_limits: null },
    ]);
    expect(await sql("SELECT count(*) AS n FROM people WHERE name = 'Window'")).toEqual([{ n: 1 }]);
  });

  it("refuses an add whose allowance is past its bound or not one, and adds nobody", async () => {
    for (const [index, allowance] of [
      { workspaces: PERSON_WORKSPACES_MAX + 1 },
      { workspaces: -1 },
      { workspaces: 1.5 },
      { workspaces: "3" },
      { raisesLimits: "maybe" },
      { raisesLimits: true },
    ].entries()) {
      expect(
        await call({
          path: "/d/v1/add_person",
          authorization: AS_OWNER,
          body: { name: "Kai", commandId: `add-kai-${index}`, ...allowance },
        }),
      ).toEqual({ status: 400, body: { error: { code: "request_invalid" } } });
    }
    expect(await sql("SELECT count(*) AS n FROM people WHERE name = 'Kai'")).toEqual([{ n: 0 }]);
    const most = addedOf(
      await call({
        path: "/d/v1/add_person",
        authorization: AS_OWNER,
        body: { name: "Kai", commandId: "add-kai-most", workspaces: PERSON_WORKSPACES_MAX },
      }),
    );
    expect(await allowanceOf(most.person)).toEqual([{ workspaces: PERSON_WORKSPACES_MAX, raises_limits: 0 }]);
  });

  it("is set by set_allowance, which answers it as it then is and changes only what it names", async () => {
    const lyle = addedOf(await addPerson("Lyle", "add-lyle"));

    expect(await setAllowance({ person: lyle.person, workspaces: 4, commandId: "allow-lyle-4" })).toEqual({
      status: 200,
      body: { person: lyle.person, name: "Lyle", workspaces: 4, raisesLimits: "no" },
    });
    expect(await setAllowance({ person: lyle.person, raisesLimits: "yes", commandId: "allow-lyle-yes" })).toEqual({
      status: 200,
      body: { person: lyle.person, name: "Lyle", workspaces: 4, raisesLimits: "yes" },
    });
    expect(await setAllowance({ person: lyle.person, workspaces: 2, commandId: "allow-lyle-2" })).toMatchObject({
      status: 200,
    });
    // The allow of 4 sent again, after the allow of 2, answers the allowance now and undoes nothing.
    expect(await setAllowance({ person: lyle.person, workspaces: 4, commandId: "allow-lyle-4" })).toEqual({
      status: 200,
      body: { person: lyle.person, name: "Lyle", workspaces: 2, raisesLimits: "yes" },
    });
    expect(await allowanceOf(lyle.person)).toEqual([{ workspaces: 2, raises_limits: 1 }]);
  });

  it("refuses a person the directory does not hold, one removed, and a command id that set another's", async () => {
    const mae = addedOf(await addPerson("Mae", "add-mae"));
    const ned = addedOf(await addPerson("Ned", "add-ned"));
    expect(await setAllowance({ person: mae.person, workspaces: 1, commandId: "allow-mae" })).toMatchObject({
      status: 200,
    });

    expect(await setAllowance({ person: NOBODY, workspaces: 1, commandId: "allow-nobody" })).toEqual({
      status: 404,
      body: { error: { code: "person_unknown" } },
    });
    expect(await setAllowance({ person: ned.person, workspaces: 1, commandId: "allow-mae" })).toEqual({
      status: 409,
      body: { error: { code: "command_id_reused" } },
    });
    await sql("UPDATE people SET removed = 1, generation = 2 WHERE id = ?", [ned.person]);
    expect(await setAllowance({ person: ned.person, workspaces: 1, commandId: "allow-ned" })).toEqual({
      status: 409,
      body: { error: { code: "person_removed" } },
    });
    expect(await allowanceOf(ned.person)).toEqual([{ workspaces: 0, raises_limits: 0 }]);
  });

  it("refuses a body that names neither, has a key more, or a value that is not one", async () => {
    const oak = addedOf(await addPerson("Oak", "add-oak"));
    for (const body of [
      { person: oak.person, commandId: "allow-oak" },
      { person: oak.person, commandId: "allow-oak", workspaces: 1, name: "Oak" },
      { person: oak.person, commandId: "allow-oak", workspaces: PERSON_WORKSPACES_MAX + 1 },
      { person: oak.person, commandId: "allow-oak", raisesLimits: "maybe" },
      { person: "owner", commandId: "allow-oak", workspaces: 1 },
      { person: oak.person, commandId: "-allow", workspaces: 1 },
      { person: oak.person, workspaces: 1 },
    ]) {
      expect(await setAllowance(body)).toEqual({ status: 400, body: { error: { code: "request_invalid" } } });
    }
    expect(await allowanceOf(oak.person)).toEqual([{ workspaces: 0, raises_limits: 0 }]);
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
        { person: kept.person, name: "Gil", removed: false, workspaces: 0, raisesLimits: "no" },
        { person: removed.person, name: "Hal", removed: true, workspaces: 0, raisesLimits: "no" },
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
    // Settle first apply before the next fixture clears this name.
    await runDurableObjectAlarm(env.WORKSPACE.getByName("ivy-made"));
    expect(JSON.stringify(body)).not.toContain("secret-topology-name");
    expect(body).not.toHaveProperty("stoppedShort");
  });

  it(`names every workspace, asks at most ${USAGE_ASKED_MAX} what they use, and says it stopped short of the rest`, async () => {
    const maker = addedOf(await addPerson("Jo", "add-jo"));
    await clearMadeWorkspaces();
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
    await clearMadeWorkspaces();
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
    renewPerson: (given: Parameters<DirectoryObject["renewPerson"]>[0]) =>
      thrown<RenewedPerson>(() => directory().renewPerson(given)),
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

  it("is asked once more, logged as a notice, and the renewal raises the generation once", async () => {
    const added = addedOf(await addPerson("Ren", "add-ren"));
    const told = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const faults = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const answer = await call(
      { path: "/d/v1/renew_person", authorization: AS_OWNER, body: { person: added.person, commandId: "renew-ren" } },
      failingDirectory([reset()]),
    );

    expect(addedOf(answer).person).toBe(added.person);
    expect(String(told.mock.calls[0]?.[0])).toContain("cut off during renew_person; asking it once more");
    expect(faults).not.toHaveBeenCalled();
    expect(await sql("SELECT generation FROM people WHERE id = ?", [added.person])).toEqual([{ generation: 2 }]);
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

describe("removing a person (#462 part 4)", () => {
  // A workspace whose one owner is `person`, the deployment's owner having bound them and then left.
  async function ownedBy(workspace: string, person: string): Promise<void> {
    const at = (operation: string, body: unknown) =>
      call({ path: `/w/${workspace}/v1/${operation}`, authorization: AS_OWNER, body });
    const role = (who: string, commandId: string) => ({ commandId, topology: "t", person: who, role: "owner" });
    expect(
      (
        await at("apply_topology", {
          commandId: "apply",
          topology: "t",
          baseVersion: 0,
          document: { topology: "t", teams: {} },
        })
      ).status,
    ).toBe(200);
    expect((await at("bind_role", role(person, "bind"))).status).toBe(200);
    expect((await at("unbind_role", role(ownerPersonId(), "leave"))).status).toBe(200);
  }

  const preview = (person: string) =>
    call({ path: "/d/v1/preview_removal", authorization: AS_OWNER, body: { person } });
  const remove = (person: string, commandId: string) =>
    call({ path: "/d/v1/remove_person", authorization: AS_OWNER, body: { person, commandId } });
  const ofWorkspace = (answer: Answer, workspace: string) =>
    removalAnswer.parse(answer.body).workspaces.find((each) => each.workspace === workspace);

  it("previews the topology the deployment's owner would take, and changes nothing", async () => {
    const nia = addedOf(await addPerson("Nia", "add-nia"));
    await ownedBy("nia-ws", nia.person);

    const previewed = await preview(nia.person);

    expect(previewed.status).toBe(200);
    expect(removalAnswer.parse(previewed.body)).toMatchObject({ person: nia.person, name: "Nia" });
    expect(ofWorkspace(previewed, "nia-ws")).toEqual({
      workspace: "nia-ws",
      takeOvers: [{ topology: "t", from: nia.person, reason: "removed" }],
    });
    expect(await sql("SELECT removed FROM people WHERE id = ?", [nia.person])).toEqual([{ removed: 0 }]);
    expect(
      (
        await call({
          path: "/w/nia-ws/v1/list_positions",
          authorization: `Person ${nia.token}`,
          body: { topology: "t", after: 0 },
        })
      ).status,
    ).toBe(200);
  });

  it("marks the person removed, so their token reads as nobody, and gives the deployment's owner their topology once", async () => {
    const ola = addedOf(await addPerson("Ola", "add-ola"));
    await ownedBy("ola-ws", ola.person);

    const removed = await remove(ola.person, "remove-ola");

    expect(removed.status).toBe(200);
    expect(ofWorkspace(removed, "ola-ws")).toEqual({
      workspace: "ola-ws",
      takeOvers: [{ topology: "t", from: ola.person, reason: "removed" }],
    });
    expect(removalAnswer.parse(removed.body).unanswered).toEqual([]);
    expect(await sql("SELECT removed FROM people WHERE id = ?", [ola.person])).toEqual([{ removed: 1 }]);
    expect(
      (
        await call({
          path: "/w/ola-ws/v1/list_positions",
          authorization: `Person ${ola.token}`,
          body: { topology: "t", after: 0 },
        })
      ).status,
    ).toBe(401);
    // Sent again, it finds the person removed and the topology the deployment's owner's: nothing moves twice.
    const again = await remove(ola.person, "remove-ola-again");
    expect(again.status).toBe(200);
    expect(ofWorkspace(again, "ola-ws")).toEqual({ workspace: "ola-ws", takeOvers: [] });
  });

  it("leaves a topology where another owner can still sign in", async () => {
    const pia = addedOf(await addPerson("Pia", "add-pia"));
    const quin = addedOf(await addPerson("Quin", "add-quin"));
    await ownedBy("pia-ws", pia.person);
    expect(
      (
        await call({
          path: "/w/pia-ws/v1/bind_role",
          authorization: `Person ${pia.token}`,
          body: { commandId: "bind-quin", topology: "t", person: quin.person, role: "owner" },
        })
      ).status,
    ).toBe(200);

    expect(ofWorkspace(await preview(pia.person), "pia-ws")).toEqual({
      workspace: "pia-ws",
      takeOvers: [],
      bindingsLeft: [{ topology: "t", role: "owner", owners: [quin.person] }],
    });
    expect(ofWorkspace(await remove(pia.person, "remove-pia"), "pia-ws")).toEqual({
      workspace: "pia-ws",
      takeOvers: [],
    });
  });

  it("closes a workspace the person made where no owner can still sign in, makes no takeover there, and closes it once (#470 part 3)", async () => {
    const rio = addedOf(await addPerson("Rio", "add-rio"));
    await ownedBy("rio-made", rio.person);
    await ownedBy("rio-joined", rio.person);
    const sol = addedOf(await addPerson("Sol", "add-sol"));
    await sql("UPDATE workspaces SET maker = ? WHERE name = 'rio-made'", [rio.person]);
    await sql("UPDATE workspaces SET maker = ? WHERE name = 'rio-joined'", [sol.person]);
    const closes = { workspace: "rio-made", takeOvers: [], closes: { positionsHeard: 0 } };

    expect(ofWorkspace(await preview(rio.person), "rio-made")).toEqual({
      ...closes,
      bindingsLeft: [{ topology: "t", role: "owner", owners: [] }],
    });
    const removed = await remove(rio.person, "remove-rio");

    expect(ofWorkspace(removed, "rio-made")).toEqual(closes);
    // A workspace someone else made is taken over, as before.
    expect(ofWorkspace(removed, "rio-joined")).toEqual({
      workspace: "rio-joined",
      takeOvers: [{ topology: "t", from: rio.person, reason: "removed" }],
    });
    const closedLog = await runInDurableObject(env.WORKSPACE.getByName("rio-made"), (instance: WorkspaceObject) =>
      instance.storage.transaction((tx) =>
        tx.query("SELECT type FROM events WHERE type IN ('WorkspaceClosed', 'RoleReassigned')", []),
      ),
    );
    expect(closedLog).toEqual([{ type: "WorkspaceClosed" }]);
    // Sent again under a new id, it finds the workspace closed already and closes nothing more.
    expect(ofWorkspace(await remove(rio.person, "remove-rio-again"), "rio-made")).toEqual(closes);
    const again = await runInDurableObject(env.WORKSPACE.getByName("rio-made"), (instance: WorkspaceObject) =>
      instance.storage.transaction((tx) => tx.query("SELECT type FROM events WHERE type = 'WorkspaceClosed'", [])),
    );
    expect(again).toHaveLength(1);
  });

  it("asks only the workspaces after the request's after, in the preview and the removal", async () => {
    const rae = addedOf(await addPerson("Rae", "add-rae"));
    await ownedBy("rae-1-ws", rae.person);
    await ownedBy("rae-2-ws", rae.person);

    const previewed = await call({
      path: "/d/v1/preview_removal",
      authorization: AS_OWNER,
      body: { person: rae.person, after: "rae-1-ws" },
    });
    expect(ofWorkspace(previewed, "rae-1-ws")).toBeUndefined();
    expect(ofWorkspace(previewed, "rae-2-ws")?.takeOvers).toHaveLength(1);

    const removed = await call({
      path: "/d/v1/remove_person",
      authorization: AS_OWNER,
      body: { person: rae.person, commandId: "remove-rae", after: "rae-1-ws" },
    });
    expect(ofWorkspace(removed, "rae-1-ws")).toBeUndefined();
    expect(ofWorkspace(removed, "rae-2-ws")?.takeOvers).toHaveLength(1);
    // The first page, asked after, still finds its topology to take.
    expect(ofWorkspace(await remove(rae.person, "remove-rae-first"), "rae-1-ws")?.takeOvers).toHaveLength(1);
  });

  it("answers 404 person_unknown for a person the directory never gave, and refuses the deployment's owner's id, which no person has", async () => {
    const before = await sql("SELECT id, removed FROM people ORDER BY id");

    expect(await preview(NOBODY)).toEqual({ status: 404, body: { error: { code: "person_unknown" } } });
    expect(await remove(NOBODY, "remove-nobody")).toEqual({ status: 404, body: { error: { code: "person_unknown" } } });
    expect(await remove(ownerPersonId(), "remove-owner")).toEqual({
      status: 400,
      body: { error: { code: "request_invalid" } },
    });
    expect(await sql("SELECT id, removed FROM people ORDER BY id")).toEqual(before);
  });

  it("refuses a body with a key more or less, or a person or command id that is not one", async () => {
    for (const [path, body] of [
      ["/d/v1/preview_removal", {}],
      ["/d/v1/preview_removal", { person: NOBODY, extra: 1 }],
      ["/d/v1/remove_person", { person: NOBODY }],
      ["/d/v1/remove_person", { person: "not-a-person", commandId: "x" }],
      ["/d/v1/remove_person", { person: NOBODY, commandId: "" }],
      ["/d/v1/preview_removal", { person: NOBODY, after: "" }],
      ["/d/v1/remove_person", { person: NOBODY, commandId: "x", after: 1 }],
    ] as const) {
      expect(await call({ path, authorization: AS_OWNER, body })).toEqual({
        status: 400,
        body: { error: { code: "request_invalid" } },
      });
    }
  });
});

describe("removalOf", () => {
  const PERSON = { id: NOBODY, name: "Rae", removed: true };
  const NOTHING: WorkspaceRemoval = { kind: "takes_over", takeOvers: [] };
  const names = (count: number) => Array.from({ length: count }, (_, index) => `w-${String(index).padStart(3, "0")}`);

  it(`asks ${USAGE_ASKED_MAX} workspaces a page, names the last as next where more remain, and pages through them all`, async () => {
    const asked: string[] = [];
    const ask = async (workspace: string) => {
      asked.push(workspace);
      return NOTHING;
    };

    const atBound = await removalOf({ person: PERSON, workspaces: names(USAGE_ASKED_MAX), ask });
    expect(atBound.workspaces).toHaveLength(USAGE_ASKED_MAX);
    expect(atBound).not.toHaveProperty("next");

    asked.length = 0;
    const all = names(2 * USAGE_ASKED_MAX + 1);
    // Given out of order: a page asks in order of name all the same.
    const shuffled = [...all].reverse();
    const first = await removalOf({ person: PERSON, workspaces: shuffled, ask });
    expect(asked).toEqual(all.slice(0, USAGE_ASKED_MAX));
    expect(first.next).toBe(all[USAGE_ASKED_MAX - 1]);

    const second = await removalOf({ person: PERSON, workspaces: shuffled, after: first.next ?? "", ask });
    expect(second.workspaces.map(({ workspace }) => workspace)).toEqual(
      all.slice(USAGE_ASKED_MAX, 2 * USAGE_ASKED_MAX),
    );
    expect(second.next).toBe(all[2 * USAGE_ASKED_MAX - 1]);

    const third = await removalOf({ person: PERSON, workspaces: shuffled, after: second.next ?? "", ask });
    expect(third.workspaces.map(({ workspace }) => workspace)).toEqual(all.slice(2 * USAGE_ASKED_MAX));
    expect(third).not.toHaveProperty("next");
    expect(asked).toEqual(all);
  });

  it("asks only the workspaces after the one named, by code unit, whether or not that one is still noted", async () => {
    const ask = async () => NOTHING;
    const page = await removalOf({ person: PERSON, workspaces: ["B", "a", "b", "c"], after: "a-gone", ask });

    expect(page.workspaces.map(({ workspace }) => workspace)).toEqual(["b", "c"]);
  });

  it("names a workspace that threw, or did not answer within the wait, as unanswered, and keeps the rest", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    try {
      const answering = removalOf({
        person: PERSON,
        workspaces: ["w-down", "w-late", "w-ok"],
        ask: (workspace) => {
          if (workspace === "w-down") return Promise.reject(new Error("broken"));
          const after = workspace === "w-late" ? USAGE_WAIT_MS + 1 : USAGE_WAIT_MS - 1;
          return new Promise((resolve) =>
            setTimeout(
              () =>
                resolve({
                  kind: "takes_over",
                  takeOvers: [{ topology: topologyNamed("t"), from: NOBODY, reason: "removed" }],
                }),
              after,
            ),
          );
        },
      });
      await vi.advanceTimersByTimeAsync(USAGE_WAIT_MS + 1);

      expect(await answering).toEqual({
        person: NOBODY,
        name: "Rae",
        workspaces: [{ workspace: "w-ok", takeOvers: [{ topology: "t", from: NOBODY, reason: "removed" }] }],
        unanswered: ["w-down", "w-late"],
      });
      expect(logged).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers a workspace the removal closes with its count of positions heard, and no takeover", async () => {
    const page = await removalOf({
      person: PERSON,
      workspaces: ["w-closes", "w-takes"],
      ask: async (workspace) => (workspace === "w-closes" ? { kind: "closes", positionsHeard: 2 } : NOTHING),
    });

    expect(page.workspaces).toEqual([
      { workspace: "w-closes", takeOvers: [], closes: { positionsHeard: 2 } },
      { workspace: "w-takes", takeOvers: [] },
    ]);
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
  it.each(DEPLOYMENT_OPERATIONS)("refuses a standing invite in the session link on %s", async (operation) => {
    const given = request({ path: `/d/v1/${operation}`, authorization: AS_OWNER });
    given.headers.set(SESSION_LINK_HEADER, `https://example.org/pbsi_a.${"a".repeat(64)}`);
    const response = await worker.fetch(given, env);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: { code: "standing_invite_in_text", field: SESSION_LINK_HEADER } });
  });

  it("answers a person's token as a path the Worker does not serve, and adds nobody", async () => {
    const guest = addedOf(await addPerson("Kim", "add-kim"));
    const asGuest = `Person ${guest.token}`;
    const before = await sql("SELECT count(*) AS n FROM people");

    for (const path of [
      "/d/v1/add_person",
      "/d/v1/list_people",
      "/d/v1/preview_removal",
      "/d/v1/remove_person",
      "/d/v1/renew_person",
      "/d/v1/set_allowance",
      "/d/v1/no_such",
    ]) {
      expect(
        await call({
          path,
          authorization: asGuest,
          body: path.endsWith("add_person")
            ? { name: "Lee", commandId: `guest-${path.length}` }
            : path.endsWith("set_allowance")
              ? { person: guest.person, workspaces: 5, raisesLimits: "yes", commandId: "guest-allow" }
              : { person: guest.person, commandId: `guest-${path.length}` },
        }),
      ).toEqual({ status: 404, body: { error: { code: "route_unknown" } } });
    }
    expect(await sql("SELECT count(*) AS n FROM people")).toEqual(before);
    expect(await sql("SELECT removed, workspaces, raises_limits FROM people WHERE id = ?", [guest.person])).toEqual([
      { removed: 0, workspaces: 0, raises_limits: 0 },
    ]);
  });

  it("answers no credential, and a wrong owner token, the same", async () => {
    for (const authorization of [undefined, "Owner not-the-owner-token", "Bearer x"]) {
      expect(
        await call({ path: "/d/v1/list_people", ...(authorization === undefined ? {} : { authorization }) }),
      ).toEqual({ status: 404, body: { error: { code: "route_unknown" } } });
    }
  });

  it("answers the owner 404 for an operation it does not serve, and 405 for a method other than POST", async () => {
    expect(await call({ path: "/d/v1/no_such", authorization: AS_OWNER })).toEqual({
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
    const bodies: Readonly<Record<string, unknown>> = {
      "/d/v1/add_person": { name: "Mo", commandId: "mo" },
      "/d/v1/list_people": {},
      "/d/v1/preview_removal": { person: NOBODY },
      "/d/v1/remove_person": { person: NOBODY, commandId: "mo" },
      "/d/v1/renew_person": { person: "p-00000000-0000-4000-8000-000000000001", commandId: "mo" },
    };
    for (const [path, body] of Object.entries(bodies)) {
      const answer = await call({ path, authorization: AS_OWNER, body }, withoutDirectory);
      expect(answer).toEqual({
        status: 409,
        body: { error: { code: "directory_missing", message: DIRECTORY_MISSING_NOTE } },
      });
    }
  });
});
