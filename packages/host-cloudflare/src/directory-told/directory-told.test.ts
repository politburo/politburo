import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { DIRECTORY_NAME } from "../directory-object/directory-object.ts";
import { worker } from "../worker/worker.ts";
import { DIRECTORY_HEADER, DIRECTORY_MISSING, directoryMissingFor, withDirectoryMissing } from "./directory-told.ts";

// A deployment whose own configuration lacks the directory's class (#420):
// it works as one did before there was a directory, and its owner alone is
// told the class is missing. The test configuration has the class, so a
// deployment without it is the Worker given an `env` with no `DIRECTORY`.
// The smoke run's own test runs every step on such a deployment.

const ORIGIN = "https://politburo.invalid";
const { DIRECTORY: _directory, ...withoutDirectory } = env;
// A person token's shape, with a code nobody signed: on a deployment with no
// directory, no person token is checked at all.
const A_PERSON_TOKEN = `pbp1.p-00000000-0000-4000-8000-000000000000.1.${"0".repeat(64)}`;
// A deployment from a checkout leaves `HOST_VERSION` unset, so no other part changes the answer's headers first.
const { HOST_VERSION: _version, ...withNeither } = withoutDirectory;
const TEAM = { topology: "build", teams: { payments: { lead: { role: "lead" } } } };

function ownerToken(): string {
  if (env.OWNER_TOKEN === undefined) throw new Error("The test configuration sets OWNER_TOKEN");
  return env.OWNER_TOKEN;
}

function request(path: string, authorization?: string, body: unknown = {}): Request {
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(authorization === undefined ? {} : { authorization }) },
    body: JSON.stringify(body),
  });
}

type Told = { readonly status: number; readonly body: unknown; readonly directory: string | null };

async function told(answer: Promise<Response>): Promise<Told> {
  const response = await answer;
  return { status: response.status, body: await response.json(), directory: response.headers.get(DIRECTORY_HEADER) };
}

function applyBuild(workspace: string, authorization: string): Request {
  return request(`/w/${workspace}/v1/apply_topology`, authorization, {
    commandId: "apply",
    topology: "build",
    baseVersion: 0,
    document: TEAM,
  });
}

describe("a deployment with no directory", () => {
  it("serves the owner as before, and tells the owner the class is missing", async () => {
    const applied = await told(worker.fetch(applyBuild("directory-none", `Owner ${ownerToken()}`), withoutDirectory));

    expect(applied.status).toBe(200);
    expect(applied.directory).toBe(DIRECTORY_MISSING);
  });

  it("tells the owner of a deployment with no host version too, whose answer's headers cannot change", async () => {
    // The object's answer reaches the Worker with immutable headers; only a host version set first used to copy it.
    const applied = await told(worker.fetch(applyBuild("directory-unversioned", `Owner ${ownerToken()}`), withNeither));

    expect(applied.status).toBe(200);
    expect(applied.directory).toBe(DIRECTORY_MISSING);
  });

  it("tells the owner who presents the owner token under the Person scheme, which is the owner's", async () => {
    const answer = await told(
      worker.fetch(
        request("/w/directory-person-scheme/v1/no_such_operation", `Person ${ownerToken()}`),
        withoutDirectory,
      ),
    );

    expect(answer.directory).toBe(DIRECTORY_MISSING);
  });

  it("tells nobody else: a wrong token, a session's token, a person's credential, or none", async () => {
    const path = "/w/directory-others/v1/no_such_operation";
    await worker.fetch(request(path, `Owner ${ownerToken()}`), withoutDirectory);

    const answers = [
      await told(worker.fetch(request(path, `Owner ${ownerToken().slice(0, -1)}x`), withoutDirectory)),
      await told(worker.fetch(request(path, `Bearer ${ownerToken()}`), withoutDirectory)),
      await told(worker.fetch(request(path, "Bearer pb1.session.not-a-real-one"), withoutDirectory)),
      await told(worker.fetch(request(path, `Person ${A_PERSON_TOKEN}`), withoutDirectory)),
      await told(worker.fetch(request(path), withoutDirectory)),
      await told(worker.fetch(request("/elsewhere"), withoutDirectory)),
    ];

    expect(answers.map((answer) => answer.directory)).toEqual([null, null, null, null, null, null]);
  });

  it("reads a person's credential as nobody, as it did before there was a directory", async () => {
    // The owner opens the workspace, so the person meets the core and not a workspace never opened.
    await worker.fetch(request("/w/directory-person/v1/no_such_operation", `Owner ${ownerToken()}`), withoutDirectory);
    const answer = await told(
      worker.fetch(applyBuild("directory-person", `Person ${A_PERSON_TOKEN}`), withoutDirectory),
    );

    expect(answer).toEqual({ status: 401, body: { error: { code: "caller_unidentified" } }, directory: null });
  });
});

describe("a deployment with the directory", () => {
  it("tells the owner nothing of it", async () => {
    const applied = await told(exports.default.fetch(applyBuild("directory-held", `Owner ${ownerToken()}`)));

    expect(applied.status).toBe(200);
    expect(applied.directory).toBeNull();
  });

  it("tells nobody where the owner set-up identifies nobody, even without the binding", async () => {
    const short = "too-short";
    const broken = { ...withoutDirectory, OWNER_TOKEN: short };

    expect(await directoryMissingFor({ request: request("/w/a/v1/receive", `Owner ${short}`), env: broken })).toBe(
      false,
    );
    // The same request with the token set up is told, so it is the set-up that tells nobody.
    expect(
      await directoryMissingFor({
        request: request("/w/a/v1/receive", `Owner ${ownerToken()}`),
        env: withoutDirectory,
      }),
    ).toBe(true);
  });
});

describe("withDirectoryMissing", () => {
  it("returns the answer itself when there is nothing to tell", () => {
    const answer = new Response("{}", { status: 200 });

    expect(withDirectoryMissing(answer, false)).toBe(answer);
  });

  it("copies an answer whose headers cannot change, keeping its status, headers and body", async () => {
    // An answer from a Durable Object's `fetch` has immutable headers, as a workspace's does.
    const answer = await directoryAnswer();
    expect(() => answer.headers.set("x-probe", "1")).toThrow();

    const copied = withDirectoryMissing(answer, true);

    expect(copied.status).toBe(404);
    expect(copied.headers.get("content-type")).toBe(answer.headers.get("content-type"));
    expect(copied.headers.get(DIRECTORY_HEADER)).toBe(DIRECTORY_MISSING);
    expect(await copied.json()).toEqual({ error: { code: "route_unknown" } });
  });
});

describe("the directory's class", () => {
  it("answers every request 404 route_unknown, since nothing reaches it over HTTP", async () => {
    const answer = await directoryAnswer();

    expect(answer.status).toBe(404);
    expect(await answer.json()).toEqual({ error: { code: "route_unknown" } });
  });
});

async function directoryAnswer(): Promise<Response> {
  if (env.DIRECTORY === undefined) throw new Error("The test configuration binds DIRECTORY");
  return env.DIRECTORY.get(env.DIRECTORY.idFromName(DIRECTORY_NAME)).fetch(request("/anything"));
}
