import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FAULT_POINTER } from "../host-answer/host-answer.ts";
import { worker } from "../worker/worker.ts";
import { HOST_VERSION_HEADER, hostVersionFor, withHostVersion } from "./host-version.ts";

// The version told to the owner alone (#375), through the Worker as a client
// meets it, and through `hostVersionFor` for the settings the test
// configuration does not give.

const ORIGIN = "https://politburo.invalid";

function ownerToken(): string {
  if (env.OWNER_TOKEN === undefined) throw new Error("The test configuration sets OWNER_TOKEN");
  return env.OWNER_TOKEN;
}

function deploymentSecret(): string {
  if (env.DEPLOYMENT_SECRET === undefined) throw new Error("The test configuration sets DEPLOYMENT_SECRET");
  return env.DEPLOYMENT_SECRET;
}

function request(path: string, authorization?: string): Request {
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(authorization === undefined ? {} : { authorization }) },
    body: JSON.stringify({}),
  });
}

async function versionTold(path: string, authorization?: string): Promise<readonly [number, string | null]> {
  const response = await exports.default.fetch(request(path, authorization));
  await response.arrayBuffer();
  return [response.status, response.headers.get(HOST_VERSION_HEADER)];
}

afterEach(() => vi.restoreAllMocks());

describe("the host's version", () => {
  it("is told to the owner, on an answer from the core and on one the Worker gives itself", async () => {
    expect(await versionTold("/w/version-alpha/v1/no_such_operation", `Owner ${ownerToken()}`)).toEqual([
      404,
      "0.9.1-test.1",
    ]);
    expect(await versionTold("/elsewhere", `owner ${ownerToken()}`)).toEqual([404, "0.9.1-test.1"]);
  });

  it("is told to nobody else: a wrong token, the token as a bearer token, a session's token, or no credential", async () => {
    const path = "/w/version-beta/v1/no_such_operation";
    // The owner opens the workspace, so the others meet the core and not a workspace never opened.
    await versionTold(path, `Owner ${ownerToken()}`);

    const told = [
      await versionTold(path, `Owner ${ownerToken().slice(0, -1)}x`),
      await versionTold(path, `Bearer ${ownerToken()}`),
      await versionTold(path, "Bearer pb1.session.not-a-real-one"),
      await versionTold(path),
      await versionTold("/elsewhere"),
    ];

    expect(told.map(([, version]) => version)).toEqual([null, null, null, null, null]);
  });

  it("is told to nobody where the deployment names none, as one from source does", async () => {
    const { HOST_VERSION: _named, ...unset } = env;
    const answer = new Response("{}", { status: 200 });

    const version = await hostVersionFor({ request: request("/w/a/v1/receive", `Owner ${ownerToken()}`), env: unset });

    expect(version).toBeUndefined();
    expect(withHostVersion(answer, version)).toBe(answer);
  });

  it("is told to nobody by the Worker where the deployment names none, which answers the owner as it did before", async () => {
    const { HOST_VERSION: _named, ...unset } = env;
    const answers = async (named: Cloudflare.Env) =>
      Promise.all(
        ["/w/version-unset/v1/no_such_operation", "/elsewhere"].map(async (path) => {
          const response = await worker.fetch(request(path, `Owner ${ownerToken()}`), named);
          return [response.status, response.headers.get(HOST_VERSION_HEADER), await response.text()];
        }),
      );

    const told = await answers(env);
    const untold = await answers(unset);

    expect(untold.map(([, version]) => version)).toEqual([null, null]);
    expect(untold.map(([status, , body]) => [status, body])).toEqual(told.map(([status, , body]) => [status, body]));
    expect(told.map(([, version]) => version)).toEqual(["0.9.1-test.1", "0.9.1-test.1"]);
  });

  it("is a fault when the setting is not a release's version, and only for the owner", async () => {
    const given = (authorization?: string) => ({
      request: request("/w/a/v1/receive", authorization),
      env: { ...env, HOST_VERSION: "latest" },
    });

    await expect(hostVersionFor(given(`Owner ${ownerToken()}`))).rejects.toThrow(
      "HOST_VERSION is not a release's version",
    );
    expect(await hostVersionFor(given())).toBeUndefined();
    expect(await hostVersionFor(given(`Bearer ${ownerToken()}`))).toBeUndefined();
  });

  it("takes a release's version and a pre-release's, and no build metadata, which npm drops", async () => {
    const as = async (version: string) =>
      hostVersionFor({
        request: request("/w/a/v1/receive", `Owner ${ownerToken()}`),
        env: { ...env, HOST_VERSION: version },
      }).then(
        (told) => told,
        () => "refused",
      );

    expect(await Promise.all(["0.1.0", "12.0.3", "1.0.0-rc.1", "1.0.0-0", "1.0.0-0a.10", "1.0.0-x-y"].map(as))).toEqual(
      ["0.1.0", "12.0.3", "1.0.0-rc.1", "1.0.0-0", "1.0.0-0a.10", "1.0.0-x-y"],
    );
    expect(
      await Promise.all(
        [
          "",
          "1.0",
          "01.0.0",
          "1.0.0+build",
          " 1.0.0",
          "1.0.0\n",
          "v1.0.0",
          "1.0.0-01",
          "1.0.0-rc.007",
          "1.0.0-rc..1",
        ].map(as),
      ),
    ).toEqual(Array(10).fill("refused"));
  });

  it("takes each number up to the largest safe integer and a version of 256 characters, and refuses one past either, as npm does", async () => {
    const as = async (version: string) =>
      hostVersionFor({
        request: request("/w/a/v1/receive", `Owner ${ownerToken()}`),
        env: { ...env, HOST_VERSION: version },
      }).then(
        (told) => told,
        () => "refused",
      );
    const safe = String(Number.MAX_SAFE_INTEGER);
    const past = "9007199254740992";
    const longest = `1.0.0-${"a".repeat(250)}`;
    expect(longest).toHaveLength(256);
    const atBounds = [`${safe}.0.0`, `0.${safe}.0`, `0.0.${safe}`, longest];

    expect(await Promise.all(atBounds.map(as))).toEqual(atBounds);
    expect(await Promise.all([`${past}.0.0`, `0.${past}.0`, `0.0.${past}`, `${longest}a`].map(as))).toEqual(
      Array(4).fill("refused"),
    );
  });
});

describe("a fault in telling it", () => {
  it("is answered 500 by the Worker with the fixed body, logged with no secret, and stores nothing", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const workspace = "version-gamma";
    const apply = (path: string) =>
      new Request(`${ORIGIN}/w/${workspace}/v1/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Owner ${ownerToken()}` },
        body: JSON.stringify({}),
      });

    const response = await worker.fetch(apply("no_such_operation"), { ...env, HOST_VERSION: "latest" });

    expect(response.status).toBe(500);
    expect(response.headers.has(HOST_VERSION_HEADER)).toBe(false);
    expect(await response.json()).toEqual({ error: { code: "fault" } });
    expect(logged).toHaveBeenCalledTimes(1);
    const line = logged.mock.calls[0]?.map(String).join(" ") ?? "";
    expect(line).toContain("HOST_VERSION is not a release's version");
    expect(line).toContain(FAULT_POINTER);
    // Every part of each secret, not only its start: a log that held the end of one would pass a search for the start.
    const text = `${line} ${JSON.stringify(logged.mock.calls)}`;
    for (const secret of [ownerToken(), deploymentSecret()]) {
      for (let at = 0; at + 16 <= secret.length; at += 1) expect(text).not.toContain(secret.slice(at, at + 16));
    }
    // The owner's request never reached the object, so the workspace was
    // never opened: a stranger's request there is still the Worker's 404.
    const stranger = await exports.default.fetch(request(`/w/${workspace}/v1/receive`));
    expect(stranger.status).toBe(404);
    expect(await stranger.json()).toEqual({ error: { code: "route_unknown" } });
  });

  it("is not met for an owner set-up that identifies nobody: the request is answered as it was before, logged by nobody here", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const broken of [
      { OWNER_TOKEN: "too-short" },
      { OWNER_TOKEN: `${ownerToken()}\n` },
      { OWNER_PERSON_ID: "not a person id" },
    ]) {
      const response = await worker.fetch(request("/elsewhere", "Owner x"), {
        ...env,
        HOST_VERSION: "1.2.0",
        ...broken,
      });

      expect(response.status).toBe(404);
      expect(response.headers.has(HOST_VERSION_HEADER)).toBe(false);
      expect(await response.json()).toEqual({ error: { code: "route_unknown" } });
    }
    expect(logged).not.toHaveBeenCalled();
  });
});
