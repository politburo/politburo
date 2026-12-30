import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addPersonRequest,
  isPersonName,
  listPeopleRequest,
  previewRemovalRequest,
  type RemovalAnswer,
  removePersonRequest,
  renewPersonRequest,
  setAllowanceRequest,
} from "@politburo/core";
import {
  type Interception,
  type LoopbackServer,
  loopbackServer,
  type SeenRequest,
} from "@politburo/core/test-support/http-server";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT } from "../exit-code/exit-code.ts";
import type { Io } from "../io/io.ts";
import { thisMachine } from "../machine/machine.ts";
import { run } from "../run/run.ts";
import { visibleLine } from "../visible/visible.ts";
import { ALLOWANCE_MEANING, PEOPLE_SENTENCES } from "./people.ts";

// `person add`, `person list` and `person renew` against the deployment's own
// routes, which the loopback server does not serve: each test's interception
// answers `/d/v1/add_person`, `/d/v1/list_people` and `/d/v1/renew_person` as
// the host's route does, from
// a directory of its own, so the CLI's side of the wire is what is tested.
// The host's own tests cover the route behind it.

const OWNER_TOKEN = "deployment-owner-token-for-tests-only-4e1a9c";
// The form a CLI run through npx names itself in, which its output writes for each `politburo ` before a word.
const NPX = "npx -y @politburo/cli@0.21.0";
/** A person token, which the deployment's routes answer as a route the server lacks. */
const GUEST_TOKEN =
  "pbp1.p-00000000-0000-4000-8000-000000000001.1.6b1f0e4c2a9d8e7f3c5b1a0d9e8f7c6b5a4d3e2f1c0b9a8d7e6f5c4b3a2d1e0f";

// Every byte written but the standard output of `person add` and `person
// renew`, which holds the token on purpose, and every token, for the search
// at the end.
const written: string[] = [];
const secrets = new Set<string>([OWNER_TOKEN, GUEST_TOKEN]);

let server: LoopbackServer;
let root: string;
let interceptions: ((seen: SeenRequest, count: number) => Interception | undefined)[];

beforeEach(async () => {
  interceptions = [];
  server = await loopbackServer({
    intercept: (seen, count) => interceptions.map((intercept) => intercept(seen, count)).find(Boolean),
  });
  root = mkdtempSync(join(tmpdir(), "politburo-people-"));
});
afterEach(async () => {
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

type Ran = { readonly exit: number; readonly stdout: string; readonly stderr: string };

let ids = 0;

async function cli(
  argv: readonly string[],
  given: {
    readonly env?: Readonly<Record<string, string>>;
    readonly stdoutClosed?: boolean;
    readonly stdin?: string;
    readonly stdinIsTerminal?: boolean;
    readonly cli?: string;
  } = {},
): Promise<Ran> {
  let stdout = "";
  let stderr = "";
  const searched = !(argv[0] === "person" && (argv[1] === "add" || argv[1] === "renew"));
  const io: Io = {
    argv,
    env: {
      POLITBURO_URL: server.url,
      POLITBURO_WORKSPACE: "acme",
      POLITBURO_HOME: join(root, "home"),
      POLITBURO_OWNER_TOKEN: OWNER_TOKEN,
      ...given.env,
    },
    stdinIsTerminal: given.stdinIsTerminal ?? false,
    stdin: () => Promise.resolve(new TextEncoder().encode(given.stdin ?? "")),
    stdout: (text) => {
      stdout += text;
      if (searched) written.push(text);
    },
    print: (text) => {
      if (given.stdoutClosed === true) return Promise.resolve({ unwritten: "EPIPE" });
      io.stdout(text);
      return Promise.resolve("written");
    },
    stderr: (text) => {
      stderr += text;
      written.push(text);
    },
    home: join(root, "user-home"),
    cwd: join(root, "user-home"),
    sleep: () => Promise.resolve(),
    now: () => 10_000,
    interrupt: new AbortController().signal,
    cli: given.cli ?? "politburo",
    machine: thisMachine(),
    startDetached: () => {
      throw new Error("Only a hook starts a process of its own");
    },
    newCommandId: () => {
      ids += 1;
      return `command-${ids}`;
    },
  };
  const exit = await run(io, "0.0.0-test");
  return { exit, stdout, stderr };
}

/**
 * A deployment's directory as its routes answer: the owner token alone
 * reaches it, every other caller is answered as a route the server lacks,
 * and a command id given again gives back the person it made, token and all.
 */
function directory(): {
  readonly people: Map<string, { readonly person: string; readonly name: string; readonly token: string }>;
  readonly renewals: Map<string, { readonly person: string; readonly name: string; readonly token: string }>;
  readonly removed: Set<string>;
  readonly allowances: Map<string, { readonly workspaces: number; readonly raisesLimits: "yes" | "no" }>;
} {
  const allowances = new Map<string, { readonly workspaces: number; readonly raisesLimits: "yes" | "no" }>();
  const allowed = new Map<string, string>();
  const people = new Map<string, { readonly person: string; readonly name: string; readonly token: string }>();
  const renewals = new Map<string, { readonly person: string; readonly name: string; readonly token: string }>();
  const generations = new Map<string, number>();
  const removed = new Set<string>();
  interceptions.push((seen) => {
    if (!seen.path.startsWith("/d/v1/")) return undefined;
    if (seen.headers.authorization !== `Owner ${OWNER_TOKEN}`) return answer(404, { error: { code: "route_unknown" } });
    if (seen.path === "/d/v1/add_person") {
      const request = addPersonRequest.parse(JSON.parse(seen.body));
      const made = people.get(request.commandId) ?? personNumbered(people.size + 1, request.name);
      const sent = { workspaces: request.workspaces ?? 0, raisesLimits: request.raisesLimits ?? "no" } as const;
      const first = allowed.get(`add:${request.commandId}`);
      if (first !== undefined && first !== JSON.stringify(sent)) {
        return answer(409, { error: { code: "command_id_reused" } });
      }
      allowed.set(`add:${request.commandId}`, JSON.stringify(sent));
      if (!people.has(request.commandId)) allowances.set(made.person, sent);
      people.set(request.commandId, made);
      return answer(200, { result: made });
    }
    if (seen.path === "/d/v1/renew_person") {
      const request = renewPersonRequest.parse(JSON.parse(seen.body));
      const earlier = renewals.get(request.commandId);
      if (earlier !== undefined) return answer(200, { result: earlier });
      const held = [...people.values()].find(({ person }) => person === request.person);
      if (held === undefined) return answer(404, { error: { code: "person_unknown" } });
      if (removed.has(held.person)) return answer(409, { error: { code: "person_removed" } });
      const generation = (generations.get(held.person) ?? 1) + 1;
      generations.set(held.person, generation);
      const made = { ...held, token: tokenOf(held.person, generation) };
      renewals.set(request.commandId, made);
      return answer(200, { result: made });
    }
    if (seen.path === "/d/v1/set_allowance") {
      const request = setAllowanceRequest.parse(JSON.parse(seen.body));
      const held = [...people.values()].find(({ person }) => person === request.person);
      const key = JSON.stringify({ person: request.person, w: request.workspaces, r: request.raisesLimits });
      const first = allowed.get(`set:${request.commandId}`);
      if (first !== undefined && first !== key) return answer(409, { error: { code: "command_id_reused" } });
      if (held === undefined) return answer(404, { error: { code: "person_unknown" } });
      if (removed.has(held.person)) return answer(409, { error: { code: "person_removed" } });
      const now = allowances.get(held.person) ?? { workspaces: 0, raisesLimits: "no" };
      const next =
        first === undefined
          ? {
              workspaces: request.workspaces ?? now.workspaces,
              raisesLimits: request.raisesLimits ?? now.raisesLimits,
            }
          : now;
      allowed.set(`set:${request.commandId}`, key);
      allowances.set(held.person, next);
      return answer(200, { result: { person: held.person, name: held.name, ...next } });
    }
    if (seen.path === "/d/v1/list_people") {
      listPeopleRequest.parse(JSON.parse(seen.body));
      return answer(200, {
        result: {
          people: [...people.values()].map(({ person, name }) => ({
            person,
            name,
            removed: false,
            ...(allowances.get(person) ?? { workspaces: 0, raisesLimits: "no" }),
          })),
          workspaces: [],
        },
      });
    }
    return answer(404, { error: { code: "route_unknown" } });
  });
  return { people, renewals, removed, allowances };
}

function personNumbered(
  n: number,
  name: string,
): { readonly person: string; readonly name: string; readonly token: string } {
  const person = `p-00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  return { person, name, token: tokenOf(person, 1) };
}

/** A token as the host signs one, made up here from the person and the generation, and kept for the search at the end. */
function tokenOf(person: string, generation: number): string {
  const n = Number.parseInt(person.slice(-12), 10);
  const token = `pbp1.${person}.${generation}.${(n * 16 + generation).toString(16).padStart(4, "0").repeat(16)}`;
  secrets.add(token);
  return token;
}

function answer(status: number, body: unknown): Interception {
  return { kind: "answer", status, body: JSON.stringify(body) };
}

function deploymentCalls(operation: string): readonly SeenRequest[] {
  return server.seen.filter((seen) => seen.path === `/d/v1/${operation}`);
}

describe("person add", () => {
  it("adds a person and prints their token once, with what to hand them, on standard output alone", async () => {
    const { people } = directory();

    const ran = await cli(["person", "add", "Bea Smith"]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    const made = people.get(`command-${String(ids)}`);
    expect(made?.name).toBe("Bea Smith");
    const token = made?.token ?? "";
    expect(ran.stdout.split(token).length).toBe(2);
    expect(ran.stdout).toBe(
      [
        `Added Bea Smith as person ${made?.person}.`,
        "",
        `Their token. Nothing keeps it: only politburo person add --command-id command-${ids} --workspace acme -- 'Bea Smith' shows it again:`,
        token,
        "",
        "Hand Bea Smith the token, by a way only they read, with where to use it:",
        `  POLITBURO_URL=${server.url}`,
        "  POLITBURO_WORKSPACE=acme",
        "  POLITBURO_OWNER_TOKEN=<the token above>",
        "",
        "Until an owner of a topology binds a role to their id, they can do nothing in a workspace another made, and every call of theirs there but an apply is answered as if the workspace were not there; where they are allowed workspaces of their own, they may still make one, by applying a topology in a name no one has opened. A role is bound so:",
        `  politburo bind-role --workspace acme --person ${made?.person} --topology <topology>`,
        "",
        "Politburo's page for a guest, docs/guest.md in its repository, says what you can see of their work. Pass it on with the token.",
        "",
      ].join("\n"),
    );
    // The name goes to the server as given, under the command id the CLI made.
    expect(JSON.parse(deploymentCalls("add_person")[0]?.body ?? "")).toEqual({
      name: "Bea Smith",
      commandId: `command-${ids}`,
    });
  });

  it("names the workspace it was given, and the server where one was given, in the bind-role line, whatever the shell names", async () => {
    const { people } = directory();

    const ran = await cli(["person", "add", "Bea", "--workspace", "guests", "--url", server.url], {
      env: { POLITBURO_WORKSPACE: "acme", POLITBURO_URL: "http://127.0.0.1:1" },
    });

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    const made = [...people.values()][0];
    expect(ran.stdout).toContain("  POLITBURO_WORKSPACE=guests\n");
    expect(ran.stdout).toContain(
      `  politburo bind-role --workspace guests --url ${server.url} --person ${made?.person} --topology <topology>\n`,
    );
  });

  it("names a command to run again when every answer was lost, which, run as printed in another shell, adds no second person", async () => {
    const { people } = directory();
    let lose = true;
    interceptions.unshift((seen) => {
      if (seen.path !== "/d/v1/add_person" || !lose) return undefined;
      const request = addPersonRequest.parse(JSON.parse(seen.body));
      if (!people.has(request.commandId)) people.set(request.commandId, personNumbered(people.size + 1, request.name));
      return { kind: "drop" };
    });

    const lost = await cli(["person", "add", "--workspace", "guests", "--url", server.url, "--", "Bea O'Neil"]);
    const lostJson = await cli(["person", "add", "Cy", "--json"]);

    expect([lost.exit, lost.stdout]).toEqual([EXIT.fault, ""]);
    const first = `command-${ids - 1}`;
    expect(lost.stderr).toContain(
      `The person may have been added: run politburo person add --command-id ${first} --workspace guests --url ${server.url} -- 'Bea O'"'"'Neil', which gives back that person if they were, since a run without the same --command-id adds a second person.`,
    );
    expect(lost.stderr).not.toContain("Running the command again is safe");
    expect(JSON.parse(lostJson.stderr).error).toMatchObject({ code: "network", commandId: `command-${ids}` });

    lose = false;
    const printed = shellWords(/run (.+), which gives back/.exec(lost.stderr)?.[1] ?? "");
    const again = await cli(printed.slice(1), {
      env: { POLITBURO_WORKSPACE: "elsewhere", POLITBURO_URL: "http://127.0.0.1:1" },
    });

    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    expect(people.size).toBe(2);
    expect(again.stdout).toContain(`\n${people.get(first)?.token}\n`);
  });

  it("prints the command to run again as built, so a workspace and a name holding politburo stay as they are, under npx", async () => {
    directory();
    interceptions.unshift((seen) => (seen.path === "/d/v1/add_person" ? { kind: "drop" } : undefined));

    const lost = await cli(["person", "add", "politburo bot"], { cli: NPX, env: { POLITBURO_WORKSPACE: "politburo" } });

    expect(lost.exit).toBe(EXIT.fault);
    expect(lost.stderr).toContain(
      `run ${NPX} person add --command-id command-${ids} --workspace politburo -- 'politburo bot', which gives back`,
    );
  });

  it("says a run again is safe, and names no --command-id, when every answer was a fault that stored nothing", async () => {
    interceptions.push((seen) =>
      seen.path === "/d/v1/add_person" ? answer(503, { error: { code: "topology_start_unknown" } }) : undefined,
    );

    const ran = await cli(["person", "add", "Bea"]);

    expect([ran.exit, ran.stdout]).toEqual([EXIT.fault, ""]);
    expect(ran.stderr).toContain("this answer stored nothing");
    expect(ran.stderr).toContain("Running the command again is safe.");
    expect(ran.stderr).not.toContain("--command-id");
    expect(deploymentCalls("add_person").length).toBeGreaterThan(1);
  });

  it("refuses, printing no token, a used --command-id that added someone by another name", async () => {
    const { people } = directory();
    await cli(["person", "add", "Bea", "--command-id", "one"]);

    const text = await cli(["person", "add", "Cy", "--command-id", "one"]);
    const json = await cli(["person", "add", "Cy", "--command-id", "one", "--json"]);

    const bea = people.get("one");
    expect(people.size).toBe(1);
    expect([text.exit, text.stdout, json.exit, json.stdout]).toEqual([EXIT.refused, "", EXIT.refused, ""]);
    expect(text.stderr).toBe(
      `politburo: refused: command_id_reused\nThat --command-id added person ${bea?.person} as Bea, by another name, so it added no one now and prints no token. If that is who you meant, see their token with politburo person add --command-id one --workspace acme -- Bea; if not, run person add again without --command-id to add this person.\n`,
    );
    expect(JSON.parse(json.stderr)).toEqual({ error: { code: "command_id_reused", person: bea?.person, name: "Bea" } });
  });

  // A name a shell would read as more than one word, or as a command, and one a parser would read as an option.
  for (const name of ["Bea O'Neil; echo $HOME `id`", "-Bea", "--url=http://127.0.0.1:1"]) {
    it(`prints a command that, run as printed, shows the same person and token, for the name ${JSON.stringify(name)}`, async () => {
      const { people } = directory();

      const first = await cli(["person", "add", "--workspace", "guests", "--url", server.url, "--", name]);
      const printed = /only (.+) shows it again:/.exec(first.stdout)?.[1] ?? "";
      const words = shellWords(printed);
      const again = await cli(words.slice(1), {
        env: { POLITBURO_WORKSPACE: "elsewhere", POLITBURO_URL: "http://127.0.0.1:1" },
      });

      expect(first.exit).toBe(EXIT.ok);
      expect(words.slice(-2)).toEqual(["--", name]);
      expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
      expect(again.stdout).toBe(first.stdout);
      expect(people.size).toBe(1);
    });
  }

  it("takes in a name every character the CLI prints as it is, and no other", () => {
    const differ: string[] = [];
    for (let point = 0; point <= 0x10ffff; point += 1) {
      if (point >= 0xd800 && point <= 0xdfff) continue;
      const name = `Bea${String.fromCodePoint(point)}`;
      if (isPersonName(name) !== (visibleLine(name) === name)) differ.push(point.toString(16));
    }
    expect(differ).toEqual([]);
  });

  it("refuses a name with a character a reader cannot see, so no printed name differs from the one kept", async () => {
    directory();

    const ran = await cli(["person", "add", "Bea\u200bSmith"]);

    expect(ran.exit).toBe(EXIT.usage);
    expect(ran.stderr).toContain("none a reader cannot see");
    expect(deploymentCalls("add_person")).toEqual([]);
  });

  it("names, to a name typed another way under a used --command-id, the command that shows that person's token", async () => {
    const { people } = directory();
    await cli(["person", "add", "Bea Smith", "--command-id", "add-bea"]);

    const typed = await cli(["person", "add", "bea smith", "--command-id", "add-bea"]);
    const told = /see their token with (.+); if not/.exec(typed.stderr)?.[1] ?? "";
    const again = await cli(shellWords(told).slice(1));

    expect([typed.exit, typed.stdout]).toEqual([EXIT.refused, ""]);
    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    expect(again.stdout).toContain(`\n${people.get("add-bea")?.token}\n`);
    expect(people.size).toBe(1);
  });

  it("gives a working token after the first answer was lost, since the retry carries the same command id", async () => {
    const { people } = directory();
    // The first call is taken, and its answer lost on the way back.
    interceptions.unshift((seen, count) => {
      if (seen.path !== "/d/v1/add_person" || count !== 1) return undefined;
      const request = addPersonRequest.parse(JSON.parse(seen.body));
      people.set(request.commandId, personNumbered(people.size + 1, request.name));
      // The loopback server serves no deployment route, so the connection is cut once the person is stored here.
      return { kind: "drop" };
    });

    const ran = await cli(["person", "add", "Bea"]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    const calls = deploymentCalls("add_person");
    expect(calls).toHaveLength(2);
    expect(calls[1]?.body).toBe(calls[0]?.body);
    expect(people.size).toBe(1);
    expect(ran.stdout).toContain(`\n${[...people.values()][0]?.token}\n`);
  });

  it("prints the same person and token run again with the same --command-id, and adds another person without one", async () => {
    const { people } = directory();

    const first = await cli(["person", "add", "Bea", "--command-id", "add-bea"]);
    const again = await cli(["person", "add", "Bea", "--command-id", "add-bea"]);
    const other = await cli(["person", "add", "Bea"]);

    expect([first.exit, again.exit, other.exit]).toEqual([EXIT.ok, EXIT.ok, EXIT.ok]);
    expect(again.stdout).toBe(first.stdout);
    expect(other.stdout).not.toBe(first.stdout);
    expect(people.size).toBe(2);
  });

  it("says, when the token could not be written, how to see it again, and never prints it elsewhere", async () => {
    directory();

    const ran = await cli(["person", "add", "Bea"], { stdoutClosed: true });

    expect([ran.exit, ran.stdout]).toEqual([EXIT.fault, ""]);
    expect(ran.stderr).toBe(
      `politburo: person p-00000000-0000-4000-8000-000000000001 was added, but their token could not be written to standard output (EPIPE). Run politburo person add --command-id command-${ids} --workspace acme -- Bea to see it.\n`,
    );
  });

  it("quotes a --url that a shell would cut, in each line it prints to run", async () => {
    const url = `${server.url}/p;a=1`;
    interceptions.push((seen) =>
      seen.path === "/p;a=1/d/v1/add_person" ? answer(200, { result: personNumbered(9, "Bea") }) : undefined,
    );

    const ran = await cli(["person", "add", "Bea", "--workspace", "guests", "--url", url]);

    expect(ran.exit).toBe(EXIT.ok);
    const bind = ran.stdout.split("\n").find((line) => line.includes(" bind-role ")) ?? "";
    const words = shellWords(bind.trim().replace("<topology>", "build"));
    expect(words[words.indexOf("--url") + 1]).toBe(url);
    const again = /only (.+) shows it again:/.exec(ran.stdout)?.[1] ?? "";
    expect(shellWords(again)).toContain(url);
    const assignment = ran.stdout.split("\n").find((line) => line.trim().startsWith("POLITBURO_URL=")) ?? "";
    expect(shellWords(assignment.trim())).toEqual([`POLITBURO_URL=${url}`]);
  });

  it("escapes a name the server gave back that a terminal would act on, where it prints it", async () => {
    // The CLI sends no such name, so only a used --command-id brings one back, from a server that kept it.
    interceptions.push((seen) =>
      seen.path === "/d/v1/add_person"
        ? answer(200, { result: { ...personNumbered(9, "Bea\u202e"), name: "Bea\u202e" } })
        : undefined,
    );

    const ran = await cli(["person", "add", "Bea", "--command-id", "one"]);

    expect([ran.exit, ran.stdout]).toEqual([EXIT.refused, ""]);
    expect(ran.stderr).not.toContain("\u202e");
    expect(ran.stderr).toContain("as Bea\\u202e, by another name");
    expect(ran.stderr).toContain("-- 'Bea\\u202e';");
  });

  it("prints the token in --json with the person, the server, the workspace and the command id that shows it again", async () => {
    const { people } = directory();

    const ran = await cli(["person", "add", "Bea", "--json"]);

    expect(ran.exit).toBe(EXIT.ok);
    const made = [...people.values()][0];
    expect(JSON.parse(ran.stdout)).toEqual({
      ...made,
      server: server.url,
      workspace: "acme",
      commandId: `command-${ids}`,
    });
  });

  it("refuses a name it cannot send before any call, without repeating it", async () => {
    directory();
    for (const name of ["   ", "a".repeat(101), "Bea\u0007"]) {
      const ran = await cli(["person", "add", name]);
      expect([ran.exit, ran.stdout]).toEqual([EXIT.usage, ""]);
      expect(ran.stderr).toContain("A person's name is 1 to 100 characters");
      if (name.trim() !== "") expect(ran.stderr).not.toContain(name);
    }
    expect(deploymentCalls("add_person")).toHaveLength(0);
    // At the bound, the name is sent.
    expect((await cli(["person", "add", "a".repeat(100)])).exit).toBe(EXIT.ok);
  });

  it("takes one name, and says so without repeating what was given", async () => {
    const none = await cli(["person", "add"]);
    const two = await cli(["person", "add", "Bea", "pasted-secret-by-mistake"]);
    for (const ran of [none, two]) {
      expect(ran.exit).toBe(EXIT.usage);
      expect(ran.stderr).toContain("takes one argument, the person's name");
    }
    expect(two.stderr).not.toContain("pasted-secret-by-mistake");
  });

  it("says that only the deployment's owner reaches its people when the server answers a guest's token so", async () => {
    directory();

    const ran = await cli(["person", "add", "Bea"], { env: { POLITBURO_OWNER_TOKEN: GUEST_TOKEN } });

    expect([ran.exit, ran.stdout]).toEqual([EXIT.refused, ""]);
    expect(ran.stderr).toBe(`politburo: refused: route_unknown\n${PEOPLE_SENTENCES.route_unknown}\n`);
  });

  it("says once, without asking again, that the deployment has no directory", async () => {
    interceptions.push((seen) =>
      seen.path.startsWith("/d/v1/")
        ? answer(409, { error: { code: "directory_missing", message: "The deployment names no directory." } })
        : undefined,
    );

    const ran = await cli(["person", "add", "Bea"]);

    expect([ran.exit, ran.stdout]).toEqual([EXIT.refused, ""]);
    expect(deploymentCalls("add_person")).toHaveLength(1);
    expect(ran.stderr).toBe(
      `politburo: refused: directory_missing {"message":"The deployment names no directory."}\n${PEOPLE_SENTENCES.directory_missing}\n`,
    );
  });
});

describe("person list", () => {
  it("lists the people and each workspace another made, with what it uses", async () => {
    interceptions.push((seen) =>
      seen.path === "/d/v1/list_people"
        ? answer(200, {
            result: {
              people: [
                { person: "p-00000000-0000-4000-8000-000000000001", name: "Bea", removed: false },
                { person: "p-00000000-0000-4000-8000-000000000002", name: "Cy", removed: true },
              ],
              workspaces: [
                {
                  workspace: "bea-work",
                  maker: "p-00000000-0000-4000-8000-000000000001",
                  opened: true,
                  usage: { positionsHeard: 1, writtenInDay: 12 },
                },
                { workspace: "bea-slow", maker: "p-00000000-0000-4000-8000-000000000001", opened: true },
                { workspace: "bea-old", maker: "p-00000000-0000-4000-8000-000000000001", opened: false },
              ],
              stoppedShort: { asked: 2, of: 3 },
            },
          })
        : undefined,
    );

    const ran = await cli(["person", "list"]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(ran.stdout).toBe(
      [
        "p-00000000-0000-4000-8000-000000000001 Bea",
        "p-00000000-0000-4000-8000-000000000002 Cy (removed)",
        "",
        "Workspaces others made:",
        "  bea-work made by p-00000000-0000-4000-8000-000000000001, open: 1 position heard from, 12 events written in the last day",
        "  bea-slow made by p-00000000-0000-4000-8000-000000000001, open: did not answer",
        "  bea-old made by p-00000000-0000-4000-8000-000000000001, not open: not asked",
        "Only the first 2 of 3 workspaces were asked what they use.",
        "",
      ].join("\n"),
    );
    expect(JSON.parse(deploymentCalls("list_people")[0]?.body ?? "")).toEqual({});
  });

  it("says so when no one else is in the deployment", async () => {
    directory();

    const ran = await cli(["person", "list"]);

    expect(ran.stdout).toBe(
      "No one but you has been added.\n\nWorkspaces others made:\nNo one else has made a workspace.\n",
    );
  });

  it("takes no --command-id, since it changes nothing", async () => {
    const ran = await cli(["person", "list", "--command-id", "x"]);
    expect(ran.exit).toBe(EXIT.usage);
    expect(server.seen).toHaveLength(0);
  });
});

const RAE = "p-00000000-0000-4000-8000-0000000000a1";

/**
 * A deployment's removal routes as the host answers them: the preview and the
 * removal each give `moves`, and the removal marks the person removed, after
 * which a removal gives no move again. Each request is parsed as the host
 * parses it.
 */
function removals(given: { readonly moves: RemovalAnswer; readonly known?: boolean }): {
  readonly removed: () => boolean;
} {
  let removed = false;
  interceptions.push((seen) => {
    if (!seen.path.startsWith("/d/v1/")) return undefined;
    if (seen.headers.authorization !== `Owner ${OWNER_TOKEN}`) return answer(404, { error: { code: "route_unknown" } });
    if (given.known === false && (seen.path === "/d/v1/preview_removal" || seen.path === "/d/v1/remove_person")) {
      return answer(404, { error: { code: "person_unknown", message: "No such person." } });
    }
    if (seen.path === "/d/v1/preview_removal") {
      previewRemovalRequest.parse(JSON.parse(seen.body));
      return answer(200, { result: removed ? { ...given.moves, workspaces: [] } : given.moves });
    }
    if (seen.path === "/d/v1/remove_person") {
      removePersonRequest.parse(JSON.parse(seen.body));
      const first = !removed;
      removed = true;
      return answer(200, { result: first ? given.moves : { ...given.moves, workspaces: [] } });
    }
    return undefined;
  });
  return { removed: () => removed };
}

const MOVES: RemovalAnswer = {
  person: RAE,
  name: "Rae",
  workspaces: [
    { workspace: "acme", takeOvers: [{ topology: "build", from: RAE, reason: "removed" }] },
    { workspace: "bolt", takeOvers: [] },
  ],
  unanswered: [],
};

describe("person remove", () => {
  it("names each binding left and who can unbind it before asking for confirmation", async () => {
    const world = removals({
      moves: {
        ...MOVES,
        workspaces: [
          {
            workspace: "acme",
            takeOvers: [],
            bindingsLeft: [
              { topology: "build", role: "admin", owners: ["bea", "cal\u001b[2J"] },
              { topology: "docs", role: "owner", owners: [] },
            ],
          },
        ],
      },
    });
    const ran = await cli(["person", "remove", RAE], { stdin: "no\n" });
    expect(ran.stdout).toContain("The owners listed can unbind them:");
    expect(ran.stdout).toContain("workspace acme, topology build, admin: bea, cal\\x1b[2J");
    expect(ran.stdout).toContain("workspace acme, topology docs, owner: no owner can sign in");
    expect(world.removed()).toBe(false);
  });

  it("shows a takeover's previous owner without terminal escapes", async () => {
    removals({
      moves: {
        ...MOVES,
        workspaces: [
          { workspace: "acme", takeOvers: [{ topology: "build", from: "ada\u001b[2J", reason: "removed" }] },
        ],
      },
    });
    const ran = await cli(["person", "remove", RAE], { stdin: "no\n" });
    expect(ran.stdout).toContain("topology build: from ada\\x1b[2J, who is removed");
  });

  it("shows a future role safely alongside known roles and still asks for confirmation", async () => {
    const world = removals({
      moves: {
        ...MOVES,
        workspaces: [
          {
            workspace: "acme",
            takeOvers: [],
            bindingsLeft: [
              { topology: "docs", role: "watcher\u001b[2J", owners: ["bea"] },
              { topology: "build", role: "admin", owners: ["cal"] },
            ],
          },
        ],
      },
    });
    const ran = await cli(["person", "remove", RAE], { stdin: "no\n" });
    expect(ran.stdout).toContain("workspace acme, topology docs, watcher\\x1b[2J: bea");
    expect(ran.stdout).toContain("workspace acme, topology build, admin: cal");
    expect(ran.stderr).toContain("yes removes them");
    expect(world.removed()).toBe(false);
  });

  it("shows what removing a person would move, and on a plain yes removes them and says what moved", async () => {
    const world = removals({ moves: MOVES });

    const ran = await cli(["person", "remove", RAE], { stdin: "yes\n" });

    expect(ran.exit).toBe(EXIT.ok);
    expect(ran.stdout).toBe(
      [
        `Removing Rae (${RAE}) stops their token at once.`,
        "The server's owner would take the binding of these topologies, where no topology owner who can sign in would be left:",
        `  workspace acme, topology build: from ${RAE}, who is removed`,
        `Removed Rae (${RAE}): their token no longer works.`,
        "The server's owner took the binding of these topologies, where no topology owner who can sign in was left:",
        `  workspace acme, topology build: from ${RAE}, who is removed`,
        "",
      ].join("\n"),
    );
    expect(ran.stderr).toContain("yes removes them, anything else removes no one");
    expect(world.removed()).toBe(true);
    expect(deploymentCalls("preview_removal").map((seen) => JSON.parse(seen.body))).toEqual([{ person: RAE }]);
    expect(deploymentCalls("remove_person").map((seen) => JSON.parse(seen.body))).toEqual([
      { person: RAE, commandId: expect.stringMatching(/^command-/) },
    ]);
  });

  it("removes a person kept under a name person add now refuses, and prints that name escaped", async () => {
    // A name kept before the check, or by another client: the removal must still reach the person.
    const name = "Rae\u200b\u202e";
    expect(isPersonName(name)).toBe(false);
    const world = removals({ moves: { ...MOVES, name } });

    const ran = await cli(["person", "remove", RAE], { stdin: "yes\n" });

    expect(ran.exit).toBe(EXIT.ok);
    expect(world.removed()).toBe(true);
    expect(ran.stdout).not.toContain("\u202e");
    expect(ran.stdout).toContain(`Removed Rae\\u200b\\u202e (${RAE}): their token no longer works.`);
  });

  it.each([
    ["y", "y\n"],
    ["no", "no\n"],
    ["an empty line", "\n"],
    ["the end of input at once", ""],
    ["yes with more after it", "yes\nno\n"],
  ])("removes no one on %s, and says so", async (_what, stdin) => {
    const world = removals({ moves: MOVES });

    const ran = await cli(["person", "remove", RAE], { stdin });

    expect(ran.exit).toBe(EXIT.refused);
    expect(ran.stdout).toContain("would take the binding");
    expect(ran.stderr).toContain("The answer was not yes, so no one was removed.");
    expect(world.removed()).toBe(false);
    expect(deploymentCalls("remove_person")).toEqual([]);
  });

  it("takes yes with spaces around it, as a person types it at a terminal, where it says to end the input", async () => {
    const world = removals({ moves: MOVES });

    const ran = await cli(["person", "remove", RAE], { stdin: "  yes  \n", stdinIsTerminal: true });

    expect(ran.exit).toBe(EXIT.ok);
    expect(ran.stderr).toContain("Type yes and end the input (Ctrl-D)");
    expect(world.removed()).toBe(true);
  });

  it("names each workspace the person made that the removal would close and closed, with its positions heard from, beside the takeovers (#470 part 3)", async () => {
    removals({
      moves: {
        ...MOVES,
        workspaces: [
          { workspace: "\u001b[2Jmade", takeOvers: [], closes: { positionsHeard: 2 } },
          { workspace: "quiet", takeOvers: [], closes: { positionsHeard: 0 } },
          { workspace: "acme", takeOvers: [{ topology: "build", from: RAE, reason: "removed" }] },
        ],
      },
    });

    const ran = await cli(["person", "remove", RAE], { stdin: "yes\n" });

    expect(ran.exit).toBe(EXIT.ok);
    expect(ran.stdout).toBe(
      [
        `Removing Rae (${RAE}) stops their token at once.`,
        "These workspaces they made would close, as no topology there would keep an owner who can sign in; `workspace open` opens one again:",
        "  workspace \\x1b[2Jmade: 2 positions with a session heard from in the last day",
        "  workspace quiet: no position has a session heard from in the last day",
        "The server's owner would take the binding of these topologies, where no topology owner who can sign in would be left:",
        `  workspace acme, topology build: from ${RAE}, who is removed`,
        `Removed Rae (${RAE}): their token no longer works.`,
        "These workspaces they made are closed, as no topology there kept an owner who can sign in; `workspace open` opens one again:",
        "  workspace \\x1b[2Jmade: 2 positions with a session heard from in the last day",
        "  workspace quiet: no position has a session heard from in the last day",
        "The server's owner took the binding of these topologies, where no topology owner who can sign in was left:",
        `  workspace acme, topology build: from ${RAE}, who is removed`,
        "",
      ].join("\n"),
    );
  });

  it("says no other topology moves where the removal only closes, and counts one position heard as one", async () => {
    removals({
      moves: { ...MOVES, workspaces: [{ workspace: "made", takeOvers: [], closes: { positionsHeard: 1 } }] },
    });

    const ran = await cli(["person", "remove", RAE], { stdin: "yes\n" });

    expect(ran.exit).toBe(EXIT.ok);
    expect(ran.stdout).toContain("  workspace made: 1 position with a session heard from in the last day\n");
    expect(ran.stdout).toContain("No other topology moves.\n");
    expect(ran.stdout).toContain("No other topology moved.\n");
    expect(ran.stdout).not.toContain("each one they own has another owner");
  });

  it("says no topology moves where each has another owner, and names workspaces that did not answer, to run again for", async () => {
    removals({
      moves: { ...MOVES, workspaces: [{ workspace: "acme", takeOvers: [] }], unanswered: ["bolt", "\u001b[2Jcrane"] },
    });

    const ran = await cli(["person", "remove", RAE], { stdin: "yes" });

    expect(ran.exit).toBe(EXIT.fault);
    expect(ran.stderr).toContain(
      `politburo: the removal is not finished: bolt, \\x1b[2Jcrane did not answer. Run politburo person remove ${RAE} again to finish there; it moves nothing twice.`,
    );
    expect(ran.stderr).not.toContain("\u001b");
    expect(ran.stdout).toContain("No topology moves: each one they own has another owner who can sign in.");
    expect(ran.stdout).toContain("No topology moved.");
    expect(ran.stdout).toContain("These workspaces did not answer, and may hold more: bolt, \\x1b[2Jcrane.");
    expect(ran.stdout).toContain("Run person remove again to finish there.");
    expect(ran.stdout).not.toContain("\u001b");
  });

  /** A deployment's removal routes that answer in two pages, the second after acme, and a third if `third` is given. */
  function paged(third?: RemovalAnswer): void {
    interceptions.push((seen) => {
      if (seen.path !== "/d/v1/preview_removal" && seen.path !== "/d/v1/remove_person") return undefined;
      const body: unknown = JSON.parse(seen.body);
      const { after } =
        seen.path === "/d/v1/preview_removal" ? previewRemovalRequest.parse(body) : removePersonRequest.parse(body);
      const page: RemovalAnswer =
        after === undefined
          ? { ...MOVES, workspaces: [{ workspace: "acme", takeOvers: [] }], next: "acme" }
          : after === "acme"
            ? {
                ...MOVES,
                workspaces: [{ workspace: "bolt", takeOvers: [{ topology: "ship", from: RAE, reason: "removed" }] }],
                unanswered: ["crane"],
                ...(third === undefined ? {} : { next: "crane" }),
              }
            : (third ?? MOVES);
      return answer(200, { result: page });
    });
  }

  it("asks every page of workspaces, each after the last the page before asked, in the preview and the removal", async () => {
    paged();

    const ran = await cli(["person", "remove", RAE], { stdin: "yes" });

    // crane did not answer, so the removal is not finished.
    expect(ran.exit).toBe(EXIT.fault);
    expect(ran.stdout).toContain(`  workspace bolt, topology ship: from ${RAE}, who is removed`);
    expect(ran.stdout).toContain("These workspaces did not answer, and may hold more: crane.");
    expect(deploymentCalls("preview_removal").map((seen) => JSON.parse(seen.body))).toEqual([
      { person: RAE },
      { person: RAE, after: "acme" },
    ]);
    expect(deploymentCalls("remove_person").map((seen) => JSON.parse(seen.body).after)).toEqual([undefined, "acme"]);
  });

  it("stops with a fault, and removes no one, where a page names a next that does not come after the last", async () => {
    paged({ ...MOVES, next: "acme" });

    const ran = await cli(["person", "remove", RAE], { stdin: "yes" });

    expect(ran.exit).toBe(EXIT.fault);
    expect(ran.stderr).toContain("the server named a next page that does not come after the last");
    expect(deploymentCalls("preview_removal")).toHaveLength(3);
    expect(deploymentCalls("remove_person")).toEqual([]);
  });

  it("ends with a fault and says which workspaces are left in --json where some did not answer", async () => {
    removals({ moves: { ...MOVES, unanswered: ["bolt"] } });

    const ran = await cli(["person", "remove", RAE, "--json"], { stdin: "yes" });

    expect(ran.exit).toBe(EXIT.fault);
    expect(ran.stderr).toContain(
      `${JSON.stringify({ error: { code: "removal_unfinished", unanswered: ["bolt"] } })}\n`,
    );
  });

  it("names the npx command to run again when the removal answer is lost", async () => {
    removals({ moves: MOVES });
    interceptions.unshift((seen) => (seen.path === "/d/v1/remove_person" ? { kind: "drop" } : undefined));

    const lost = await cli(["person", "remove", RAE], {
      cli: NPX,
      env: { POLITBURO_WORKSPACE: "politburo" },
      stdin: "yes",
    });

    expect(lost.exit).toBe(EXIT.fault);
    expect(lost.stderr).toContain(`run ${NPX} person remove again, which finishes a removal that was cut off`);
  });

  it("finishes when run again, moving nothing twice", async () => {
    removals({ moves: MOVES });
    await cli(["person", "remove", RAE], { stdin: "yes" });

    const again = await cli(["person", "remove", RAE], { stdin: "yes" });

    expect(again.exit).toBe(EXIT.ok);
    expect(again.stdout).toContain("No topology moved.");
  });

  it("prints the preview and the removal as JSON lines with --json", async () => {
    removals({ moves: MOVES });

    const ran = await cli(["person", "remove", RAE, "--json"], { stdin: "yes" });

    expect(ran.exit).toBe(EXIT.ok);
    expect(
      ran.stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    ).toEqual([{ preview: MOVES }, { removed: MOVES }]);
    expect(ran.stderr).toBe("");

    const declined = await cli(["person", "remove", RAE, "--json"], { stdin: "no" });
    expect(declined.exit).toBe(EXIT.refused);
    expect(JSON.parse(declined.stderr)).toEqual({ error: { code: "not_confirmed" } });
  });

  it("says the directory never gave a person it does not know, and removes no one", async () => {
    removals({ moves: MOVES, known: false });

    const ran = await cli(["person", "remove", RAE], { stdin: "yes" });

    expect(ran.exit).toBe(EXIT.refused);
    expect(ran.stderr).toContain(PEOPLE_SENTENCES.person_unknown);
    expect(deploymentCalls("remove_person")).toEqual([]);
  });

  it("removes no one, and asks nothing, where the preview could not be written", async () => {
    const world = removals({ moves: MOVES });

    const ran = await cli(["person", "remove", RAE], { stdin: "yes", stdoutClosed: true });

    expect(ran.exit).toBe(EXIT.fault);
    expect(ran.stderr).toContain("so no one was removed");
    expect(world.removed()).toBe(false);
  });

  it("takes the token from the environment alone, since standard input carries the answer", async () => {
    removals({ moves: MOVES });

    const ran = await cli(["person", "remove", RAE], { env: { POLITBURO_OWNER_TOKEN: "" }, stdin: OWNER_TOKEN });

    expect(ran.exit).toBe(EXIT.usage);
    expect(ran.stderr).toContain("takes the owner token from POLITBURO_OWNER_TOKEN alone");
    expect(server.seen).toEqual([]);
  });

  it("refuses an id that is not a person's, or none, before any call, without repeating it", async () => {
    for (const args of [["pasted-secret-by-mistake"], [], [RAE, RAE]]) {
      const ran = await cli(["person", "remove", ...args], { stdin: "yes" });
      expect(ran.exit).toBe(EXIT.usage);
      expect(ran.stderr).not.toContain("pasted-secret-by-mistake");
    }
    expect(server.seen).toEqual([]);
  });

  it("says that only the deployment's owner reaches its people when the server answers a guest's token so", async () => {
    removals({ moves: MOVES });

    const ran = await cli(["person", "remove", RAE], { env: { POLITBURO_OWNER_TOKEN: GUEST_TOKEN }, stdin: "yes" });

    expect(ran.exit).toBe(EXIT.refused);
    expect(ran.stderr).toContain(PEOPLE_SENTENCES.route_unknown);
  });
});

describe("person renew", () => {
  it("prints the person's new token once, on standard output alone, and says every earlier one now reads as nobody", async () => {
    const { people } = directory();
    await cli(["person", "add", "Bea"]);
    const bea = [...people.values()][0];
    if (bea === undefined) throw new Error("Bea was not added");

    const ran = await cli(["person", "renew", bea.person]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    const token = tokenOf(bea.person, 2);
    expect(ran.stdout.split(token).length).toBe(2);
    expect(ran.stdout).not.toContain(bea.token);
    expect(ran.stdout).toBe(
      [
        `Renewed the token of Bea, person ${bea.person}. Every token of theirs from before now reads as nobody.`,
        "",
        `Their new token. Nothing keeps it: only politburo person renew --command-id command-${ids} --workspace acme ${bea.person} shows it again:`,
        token,
        "",
        "Hand Bea the new token, by a way only they read, with where to use it, as before:",
        `  POLITBURO_URL=${server.url}`,
        "  POLITBURO_WORKSPACE=acme",
        "  POLITBURO_OWNER_TOKEN=<the token above>",
        "",
        "Their roles, mail and workspaces are as they were: only the token changed.",
        "",
      ].join("\n"),
    );
    expect(deploymentCalls("renew_person").map((seen) => JSON.parse(seen.body))).toEqual([
      { person: bea.person, commandId: `command-${ids}` },
    ]);
  });

  it("gives the token the first call made after its answer was lost, and renews once, since the retry carries the same command id", async () => {
    const { people, renewals } = directory();
    await cli(["person", "add", "Bea"]);
    const bea = [...people.values()][0];
    if (bea === undefined) throw new Error("Bea was not added");
    let lost = false;
    interceptions.unshift((seen) => {
      if (seen.path !== "/d/v1/renew_person" || lost) return undefined;
      lost = true;
      const request = renewPersonRequest.parse(JSON.parse(seen.body));
      renewals.set(request.commandId, { ...bea, token: tokenOf(bea.person, 2) });
      return { kind: "drop" };
    });

    const ran = await cli(["person", "renew", bea.person]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    const calls = deploymentCalls("renew_person");
    expect(calls).toHaveLength(2);
    expect(calls[1]?.body).toBe(calls[0]?.body);
    expect(ran.stdout).toContain(`\n${tokenOf(bea.person, 2)}\n`);
  });

  it("names a command to run again when every answer was lost, which, run as printed in another shell, gives the token the lost renewal made", async () => {
    const { people, renewals } = directory();
    await cli(["person", "add", "Bea"]);
    const bea = [...people.values()][0];
    if (bea === undefined) throw new Error("Bea was not added");
    let lose = true;
    interceptions.unshift((seen) => {
      if (seen.path !== "/d/v1/renew_person" || !lose) return undefined;
      const request = renewPersonRequest.parse(JSON.parse(seen.body));
      if (!renewals.has(request.commandId)) renewals.set(request.commandId, { ...bea, token: tokenOf(bea.person, 2) });
      return { kind: "drop" };
    });

    const lost = await cli(["person", "renew", bea.person, "--workspace", "guests", "--url", server.url]);
    const first = `command-${ids}`;
    const lostJson = await cli(["person", "renew", bea.person, "--json"]);

    expect([lost.exit, lost.stdout]).toEqual([EXIT.fault, ""]);
    expect(lost.stderr).toContain(
      `The token may have been renewed, which ends every earlier one of theirs: run politburo person renew --command-id ${first} --workspace guests --url ${server.url} ${bea.person} to see the new one if it was, since a run without the same --command-id renews again.`,
    );
    expect(lost.stderr).not.toContain("Running the command again is safe");
    expect(JSON.parse(lostJson.stderr).error).toMatchObject({ code: "network", commandId: `command-${ids}` });

    lose = false;
    const printed = shellWords(/run (.+) to see the new one/.exec(lost.stderr)?.[1] ?? "");
    const again = await cli(printed.slice(1), {
      env: { POLITBURO_WORKSPACE: "elsewhere", POLITBURO_URL: "http://127.0.0.1:1" },
    });

    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    expect(again.stdout).toContain(`\n${tokenOf(bea.person, 2)}\n`);
  });

  it("prints the command to see the token again as built, so a workspace named politburo stays as it is, under npx", async () => {
    const { people } = directory();
    await cli(["person", "add", "Bea"]);
    const bea = [...people.values()][0];
    if (bea === undefined) throw new Error("Bea was not added");
    interceptions.unshift((seen) => (seen.path === "/d/v1/renew_person" ? { kind: "drop" } : undefined));

    const lost = await cli(["person", "renew", bea.person], { cli: NPX, env: { POLITBURO_WORKSPACE: "politburo" } });

    expect(lost.exit).toBe(EXIT.fault);
    expect(lost.stderr).toContain(
      `run ${NPX} person renew --command-id command-${ids} --workspace politburo ${bea.person} to see the new one`,
    );
  });

  it("prints the token in --json with the person, the server, the workspace and the command id that shows it again", async () => {
    const { people } = directory();
    await cli(["person", "add", "Bea"]);
    const bea = [...people.values()][0];
    if (bea === undefined) throw new Error("Bea was not added");

    const ran = await cli(["person", "renew", bea.person, "--json", "--command-id", "renew-bea-json"]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(JSON.parse(ran.stdout)).toEqual({
      person: bea.person,
      name: "Bea",
      token: tokenOf(bea.person, 2),
      server: server.url,
      workspace: "acme",
      commandId: "renew-bea-json",
    });
  });

  it("prints the same token run again with the same --command-id, and renews again without one", async () => {
    const { people } = directory();
    await cli(["person", "add", "Bea"]);
    const bea = [...people.values()][0];
    if (bea === undefined) throw new Error("Bea was not added");

    const first = await cli(["person", "renew", bea.person, "--command-id", "renew-bea"]);
    const again = await cli(["person", "renew", bea.person, "--command-id", "renew-bea"]);
    const other = await cli(["person", "renew", bea.person]);

    expect([first.exit, again.exit, other.exit]).toEqual([EXIT.ok, EXIT.ok, EXIT.ok]);
    expect(again.stdout).toBe(first.stdout);
    expect(first.stdout).toContain(tokenOf(bea.person, 2));
    expect(other.stdout).toContain(tokenOf(bea.person, 3));
  });

  it("quotes a --url that a shell would cut, in each line it prints to run", async () => {
    const url = `${server.url}/p;a=1`;
    const person = personNumbered(9, "Bea").person;
    interceptions.push((seen) =>
      seen.path === "/p;a=1/d/v1/renew_person"
        ? answer(200, { result: { ...personNumbered(9, "Bea"), token: tokenOf(person, 2) } })
        : undefined,
    );

    const ran = await cli(["person", "renew", person, "--url", url, "--command-id", "renew-bea"]);

    expect(ran.exit).toBe(EXIT.ok);
    const again = shellWords(/only (.+) shows it again:/.exec(ran.stdout)?.[1] ?? "");
    expect(again.slice(-8)).toEqual([
      "renew",
      "--command-id",
      "renew-bea",
      "--workspace",
      "acme",
      "--url",
      url,
      person,
    ]);
    const assignment = ran.stdout.split("\n").find((line) => line.trim().startsWith("POLITBURO_URL=")) ?? "";
    expect(shellWords(assignment.trim())).toEqual([`POLITBURO_URL=${url}`]);
  });

  it("renews a person by their id whatever name the directory keeps, and escapes that name where it prints it", async () => {
    // A name kept before the rule on names changed, or one a terminal would act on, is the directory's to give back.
    const person = personNumbered(9, "Bea").person;
    interceptions.push((seen) =>
      seen.path === "/d/v1/renew_person"
        ? answer(200, { result: { person, name: "Bea\u202e", token: tokenOf(person, 2) } })
        : undefined,
    );

    const ran = await cli(["person", "renew", person]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(ran.stdout).not.toContain("\u202e");
    expect(ran.stdout).toContain(`Renewed the token of Bea\\u202e, person ${person}.`);
    expect(ran.stdout).toContain(`\n${tokenOf(person, 2)}\n`);
  });

  it("says why it renewed nothing for a person removed, one the directory does not hold, and a command id used for another", async () => {
    const { people, removed } = directory();
    await cli(["person", "add", "Bea"]);
    await cli(["person", "add", "Cy"]);
    const [bea, cy] = [...people.values()];
    if (bea === undefined || cy === undefined) throw new Error("Bea and Cy were not added");
    interceptions.unshift((seen) => {
      if (seen.path !== "/d/v1/renew_person") return undefined;
      const request = renewPersonRequest.parse(JSON.parse(seen.body));
      return request.commandId === "used" ? answer(409, { error: { code: "command_id_reused" } }) : undefined;
    });
    removed.add(bea.person);

    const ofRemoved = await cli(["person", "renew", bea.person]);
    const unknown = await cli(["person", "renew", "p-00000000-0000-4000-8000-00000000dead"]);
    const reused = await cli(["person", "renew", cy.person, "--command-id", "used"]);

    for (const [ran, code] of [
      [ofRemoved, "person_removed"],
      [unknown, "person_unknown"],
      [reused, "command_id_reused"],
    ] as const) {
      expect({ code, exit: ran.exit, stdout: ran.stdout, stderr: ran.stderr }).toEqual({
        code,
        exit: EXIT.refused,
        stdout: "",
        stderr: `politburo: refused: ${code}\n${PEOPLE_SENTENCES[code]}\n`,
      });
    }
  });

  it("refuses an id that is not a person's before any call, without repeating it", async () => {
    directory();

    const ran = await cli(["person", "renew", GUEST_TOKEN]);

    expect([ran.exit, ran.stdout]).toEqual([EXIT.usage, ""]);
    expect(ran.stderr).toContain("A person's id is p- and a UUID");
    expect(ran.stderr).not.toContain(GUEST_TOKEN.slice(5, 20));
    expect(deploymentCalls("renew_person")).toHaveLength(0);
  });

  it("says, when the token could not be written, how to see it again, and never prints it elsewhere", async () => {
    const { people } = directory();
    await cli(["person", "add", "Bea"]);
    const bea = [...people.values()][0];
    if (bea === undefined) throw new Error("Bea was not added");

    const ran = await cli(["person", "renew", bea.person], { stdoutClosed: true });

    expect([ran.exit, ran.stdout]).toEqual([EXIT.fault, ""]);
    expect(ran.stderr).toBe(
      `politburo: the token of person ${bea.person} was renewed, but the new one could not be written to standard output (EPIPE). Run politburo person renew --command-id command-${ids} --workspace acme ${bea.person} to see it.\n`,
    );
  });

  it("says that only the deployment's owner reaches its people when the server answers a guest's token so", async () => {
    directory();

    const ran = await cli(["person", "renew", "p-00000000-0000-4000-8000-000000000001"], {
      env: { POLITBURO_OWNER_TOKEN: GUEST_TOKEN },
    });

    expect([ran.exit, ran.stdout]).toEqual([EXIT.refused, ""]);
    expect(ran.stderr).toBe(`politburo: refused: route_unknown\n${PEOPLE_SENTENCES.route_unknown}\n`);
  });
});

describe("a person's allowance (#470 parts 4 and 5)", () => {
  const BEA = "p-00000000-0000-4000-8000-000000000001";

  it("adds a person with an allowance, sends it as given, and says what it means", async () => {
    const { allowances } = directory();

    const ran = await cli(["person", "add", "--workspaces", "3", "--raise-limits", "yes", "Bea"]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(JSON.parse(deploymentCalls("add_person")[0]?.body ?? "")).toEqual({
      name: "Bea",
      commandId: `command-${ids}`,
      workspaces: 3,
      raisesLimits: "yes",
    });
    expect(allowances.get(BEA)).toEqual({ workspaces: 3, raisesLimits: "yes" });
    expect(ran.stdout).toContain(
      `only politburo person add --command-id command-${ids} --workspace acme --workspaces 3 --raise-limits yes -- Bea shows it again:`,
    );
    expect(
      ran.stdout.endsWith(
        [
          "This run was sent with 3 workspaces of their own, and raising the limits in them: yes. person list shows their allowance as it is now.",
          ALLOWANCE_MEANING,
          "",
        ].join("\n"),
      ),
    ).toBe(true);
  });

  it("sends no allowance, and says nothing of one, where none was given, so an older server still adds the person", async () => {
    directory();

    const ran = await cli(["person", "add", "Bea"]);

    expect(JSON.parse(deploymentCalls("add_person")[0]?.body ?? "")).toEqual({
      name: "Bea",
      commandId: `command-${ids}`,
    });
    expect(ran.stdout).not.toContain("allowance");
    expect(ran.stdout).not.toContain("Kept for later");
  });

  it("sends only the value given, and fills the other with its default where it shows the allowance", async () => {
    directory();

    const ran = await cli(["person", "add", "--raise-limits", "no", "Bea"]);

    expect(JSON.parse(deploymentCalls("add_person")[0]?.body ?? "")).toEqual({
      name: "Bea",
      commandId: `command-${ids}`,
      raisesLimits: "no",
    });
    expect(ran.stdout).toContain(`--workspace acme --raise-limits no -- Bea shows it again:`);
    expect(ran.stdout).toContain(
      "This run was sent with 0 workspaces of their own, and raising the limits in them: no. person list shows their allowance as it is now.",
    );
  });

  it("says, run again after a person allow, what the run was sent with, and not that it is their allowance now", async () => {
    const { allowances } = directory();
    const add = ["person", "add", "--command-id", "add-bea", "--workspaces", "3", "--raise-limits", "yes", "Bea"];
    await cli(add);
    await cli(["person", "allow", "--workspaces", "0", "--raise-limits", "no", BEA]);

    const again = await cli(add);

    expect(allowances.get(BEA)).toEqual({ workspaces: 0, raisesLimits: "no" });
    expect(again.stdout).toContain("This run was sent with 3 workspaces of their own");
    expect(again.stdout).not.toContain("Their allowance:");
  });

  it("names an older server where an add sent with an allowance is refused request_invalid, and keeps the plain sentence for one sent with none", async () => {
    interceptions.push((seen) =>
      seen.path === "/d/v1/add_person" ? answer(400, { error: { code: "request_invalid" } }) : undefined,
    );

    const allowed = await cli(["person", "add", "--workspaces", "1", "Bea"]);
    const plain = await cli(["person", "add", "Bea"]);

    expect(allowed.stderr).toContain("from before person add took --workspaces and --raise-limits");
    expect(plain.stderr).not.toContain("from before person add took");
    expect(plain.stderr).toMatch(/^politburo: refused: request_invalid\n/);
  });

  it("takes a number of workspaces at the bound, and refuses one past it, before any call, without repeating it", async () => {
    directory();
    expect((await cli(["person", "add", "--workspaces", "100", "Bea"])).exit).toBe(EXIT.ok);
    expect((await cli(["person", "add", "--workspaces", "0", "Cy"])).exit).toBe(EXIT.ok);
    const before = server.seen.length;

    for (const workspaces of ["101", "-1", "1.5", "1e2", "", "0x10", "pasted-secret"]) {
      const ran = await cli(["person", "add", `--workspaces=${workspaces}`, "Bea"]);
      expect([ran.exit, ran.stderr]).toEqual([
        EXIT.usage,
        "politburo: --workspaces is a whole number from 0 to 100.\n",
      ]);
    }
    for (const raise of ["Yes", "true", "", "pasted-secret"]) {
      const ran = await cli(["person", "allow", "--raise-limits", raise, BEA]);
      expect([ran.exit, ran.stderr]).toEqual([EXIT.usage, "politburo: --raise-limits is yes or no.\n"]);
    }
    expect(server.seen).toHaveLength(before);
  });

  it("refuses, printing no token, a used --command-id whose add was sent with another allowance, and names how to run it again", async () => {
    directory();
    const first = await cli(["person", "add", "--command-id", "add-bea", "--workspaces", "2", "Bea"]);
    expect(first.exit).toBe(EXIT.ok);

    const ran = await cli(["person", "add", "--command-id", "add-bea", "--workspaces", "3", "Bea"]);

    expect(ran.exit).toBe(EXIT.refused);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toContain("That --command-id added a person with another --workspaces or --raise-limits");
    // Run with the options its first run printed, it gives the person back.
    const again = await cli([
      "person",
      "add",
      "--command-id",
      "add-bea",
      "--workspace",
      "acme",
      "--workspaces",
      "2",
      "--",
      "Bea",
    ]);
    expect(again.stdout).toBe(first.stdout);
  });

  it("names, when every answer was lost, an add to run again that carries the allowance as it was sent", async () => {
    directory();
    interceptions.unshift((seen) => (seen.path === "/d/v1/add_person" ? { kind: "drop" } : undefined));

    const ran = await cli([
      "person",
      "add",
      "--command-id",
      "lost-add",
      "--workspaces",
      "4",
      "--raise-limits",
      "no",
      "Bea",
    ]);

    expect(ran.exit).toBe(EXIT.fault);
    expect(ran.stderr).toContain(
      "politburo person add --command-id lost-add --workspace acme --workspaces 4 --raise-limits no -- Bea",
    );
  });

  it("sets a person's allowance, changing only what it names, and says what it means", async () => {
    const { allowances } = directory();
    await cli(["person", "add", "--workspaces", "2", "--raise-limits", "yes", "Bea"]);

    const ran = await cli(["person", "allow", "--workspaces", "5", BEA]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(JSON.parse(deploymentCalls("set_allowance")[0]?.body ?? "")).toEqual({
      person: BEA,
      commandId: `command-${ids}`,
      workspaces: 5,
    });
    expect(allowances.get(BEA)).toEqual({ workspaces: 5, raisesLimits: "yes" });
    expect(ran.stdout).toBe(
      [
        `Set the allowance of Bea, person ${BEA}.`,
        "Their allowance: 5 workspaces of their own, and raising the limits in them: yes.",
        ALLOWANCE_MEANING,
        "",
      ].join("\n"),
    );
  });

  it("says, where it takes a yes back, that it holds from the next plan or apply, and only then", async () => {
    directory();
    await cli(["person", "add", "--raise-limits", "yes", "Bea"]);

    const no = await cli(["person", "allow", "--raise-limits", "no", BEA]);
    const yes = await cli(["person", "allow", "--raise-limits", "yes", BEA]);
    const number = await cli(["person", "allow", "--workspaces", "1", BEA]);

    const tookBack = "taking it back holds from the next plan or apply in a workspace they made";
    expect(no.stdout).toContain(tookBack);
    expect(yes.stdout).not.toContain(tookBack);
    expect(number.stdout).not.toContain(tookBack);
  });

  it("says, run again under an earlier id after a later allow, that it changed nothing, and takes no yes back that holds", async () => {
    directory();
    await cli(["person", "add", "--raise-limits", "yes", "Bea"]);
    const first = ["person", "allow", "--command-id", "allow-no", "--raise-limits", "no", BEA];
    await cli(first);
    await cli(["person", "allow", "--raise-limits", "yes", BEA]);

    const again = await cli(first);

    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    expect(again.stdout).toBe(
      [
        `That --command-id set the allowance of Bea, person ${BEA}, before, and a later person allow changed it since, so this run changed nothing. It now holds:`,
        "Their allowance: 0 workspaces of their own, and raising the limits in them: yes.",
        ALLOWANCE_MEANING,
        "",
      ].join("\n"),
    );
  });

  it("prints the allowance in --json with the command id that sends it again", async () => {
    directory();
    await cli(["person", "add", "Bea"]);

    const ran = await cli(["person", "allow", "--json", "--command-id", "allow-bea", "--workspaces", "1", BEA]);

    expect(JSON.parse(ran.stdout)).toEqual({
      person: BEA,
      name: "Bea",
      workspaces: 1,
      raisesLimits: "no",
      commandId: "allow-bea",
    });
  });

  it("needs a value to set, and refuses an id that is not a person's, before any call, without repeating it", async () => {
    const none = await cli(["person", "allow", BEA]);
    expect([none.exit, none.stderr]).toEqual([
      EXIT.usage,
      "politburo: Name what to allow: --workspaces <n>, --raise-limits yes|no, or both.\n",
    ]);
    const bad = await cli(["person", "allow", "--workspaces", "1", "pasted-secret-by-mistake"]);
    expect(bad.exit).toBe(EXIT.usage);
    expect(bad.stderr).not.toContain("pasted-secret-by-mistake");
    expect(server.seen).toHaveLength(0);
  });

  it("names, when every answer was lost, the allow to run again, and to run it only where no later allow was made", async () => {
    directory();
    interceptions.unshift((seen) => (seen.path === "/d/v1/set_allowance" ? { kind: "drop" } : undefined));

    const ran = await cli([
      "person",
      "allow",
      "--command-id",
      "lost",
      "--workspaces",
      "2",
      "--raise-limits",
      "yes",
      BEA,
    ]);

    expect(ran.exit).toBe(EXIT.fault);
    expect(ran.stderr).toContain(
      `run politburo person allow --command-id lost --workspace acme --workspaces 2 --raise-limits yes ${BEA}, which changes nothing more if it was, but only if no person allow was made for them since`,
    );
  });

  it("changes nothing more run again under the same --command-id, even after a later allow", async () => {
    const { allowances } = directory();
    await cli(["person", "add", "Bea"]);
    await cli(["person", "allow", "--command-id", "first", "--workspaces", "2", BEA]);
    await cli(["person", "allow", "--command-id", "second", "--workspaces", "7", BEA]);

    const ran = await cli(["person", "allow", "--command-id", "first", "--workspaces", "2", BEA]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(allowances.get(BEA)).toEqual({ workspaces: 7, raisesLimits: "no" });
  });

  it("says why it set nothing for a person the directory does not hold, one removed, and a command id used for another", async () => {
    const { removed } = directory();
    await cli(["person", "add", "Bea"]);
    await cli(["person", "add", "Cy"]);
    removed.add("p-00000000-0000-4000-8000-000000000002");

    const unknown = await cli(["person", "allow", "--workspaces", "1", "p-00000000-0000-4000-8000-000000000009"]);
    const gone = await cli(["person", "allow", "--workspaces", "1", "p-00000000-0000-4000-8000-000000000002"]);
    await cli(["person", "allow", "--command-id", "used", "--workspaces", "1", BEA]);
    const reused = await cli(["person", "allow", "--command-id", "used", "--workspaces", "4", BEA]);

    expect([unknown.exit, gone.exit, reused.exit]).toEqual([EXIT.refused, EXIT.refused, EXIT.refused]);
    expect(unknown.stderr).toContain(PEOPLE_SENTENCES.person_unknown);
    expect(gone.stderr).toContain("That person was removed, so nothing of theirs could use an allowance");
    expect(reused.stderr).toContain("That --command-id set an allowance for another person, or other values");
    expect([unknown.stdout, gone.stdout, reused.stdout]).toEqual(["", "", ""]);
  });

  it("says that only the deployment's owner reaches its people, or the server is older, when a guest's token is answered so", async () => {
    directory();
    const ran = await cli(["person", "allow", "--workspaces", "1", BEA], {
      env: { POLITBURO_OWNER_TOKEN: GUEST_TOKEN },
    });
    expect(ran.exit).toBe(EXIT.refused);
    expect(ran.stderr).toContain("Only the server's owner token reaches its people");
    expect(ran.stderr).toContain("from before person allow");
  });

  it("lists each person's allowance with how many workspaces they made, counting only those open", async () => {
    interceptions.push((seen) =>
      seen.path === "/d/v1/list_people"
        ? answer(200, {
            result: {
              people: [
                { person: BEA, name: "Bea", removed: false, workspaces: 3, raisesLimits: "yes" },
                {
                  person: "p-00000000-0000-4000-8000-000000000002",
                  name: "Cy",
                  removed: true,
                  workspaces: 1,
                  raisesLimits: "no",
                },
              ],
              // A name whose first apply has not landed yet, which is no workspace made.
              workspaces: [
                { workspace: "bea-try", maker: BEA, opened: false },
                { workspace: "bea-work", maker: BEA, opened: true },
              ],
            },
          })
        : undefined,
    );

    const ran = await cli(["person", "list"]);

    expect(ran.stdout).toBe(
      [
        `${BEA} Bea: made 1 of 3 workspaces, raising the limits yes`,
        "p-00000000-0000-4000-8000-000000000002 Cy (removed): made 0 of 1 workspace, raising the limits no",
        ALLOWANCE_MEANING,
        "",
        "Workspaces others made:",
        `  bea-try made by ${BEA}, not open: did not answer`,
        `  bea-work made by ${BEA}, open: did not answer`,
        "",
      ].join("\n"),
    );
  });

  it("says how a person makes a workspace, in what person add, person allow and person list print, and what an older server does (#470 part 5)", async () => {
    directory();
    const added = await cli(["person", "add", "--workspaces", "3", "--raise-limits", "yes", "Bea"]);
    const allowed = await cli(["person", "allow", "--workspaces", "4", BEA]);
    const listed = await cli(["person", "list"]);

    for (const ran of [added, allowed, listed]) {
      expect(ran.stdout).toContain(ALLOWANCE_MEANING);
      expect(ran.stdout).not.toMatch(/kept for later/i);
    }
    expect(ALLOWANCE_MEANING).toContain("applying a topology in a name no one has opened");
    expect(ALLOWANCE_MEANING).toContain("A server from before #470 part 5 lets only the server's owner make one.");
  });

  it("is refused by person list, person renew and person remove, which set no allowance", async () => {
    for (const argv of [
      ["person", "list", "--workspaces", "1"],
      ["person", "renew", "--raise-limits", "yes", BEA],
      ["person", "remove", "--workspaces", "1", BEA],
    ]) {
      const ran = await cli(argv);
      expect(ran.exit).toBe(EXIT.usage);
      expect(ran.stderr).toContain(
        "sets no allowance: --workspaces and --raise-limits go with person add or person allow.",
      );
    }
    expect(server.seen).toHaveLength(0);
  });
});

describe("person", () => {
  it("names what it does when given none of add, allow, list, renew and remove, without repeating what it was given", async () => {
    const ran = await cli(["person", "pasted-secret-by-mistake"]);
    expect(ran.exit).toBe(EXIT.usage);
    expect(ran.stderr).toContain(
      "person add <name>, person allow <person>, person list, person renew <person>, or person remove <person>",
    );
    expect(ran.stderr).not.toContain("pasted-secret-by-mistake");
  });
});

// The search covers every byte every test above wrote to either stream, but
// what person add and person renew printed to standard output on purpose, the token it hands
// over, which the tests above check is there once and only there. Every token
// the directory signed is in it, with the owner's and a guest's, and so is
// every run of 16 hex digits of their codes.
afterAll(() => {
  const everything = written.join("");
  expect(secrets.size).toBeGreaterThan(3);
  for (const secret of secrets) {
    expect(everything).not.toContain(secret);
    const mac = secret.slice(secret.lastIndexOf(".") + 1);
    for (let start = 0; start + 16 <= mac.length; start += 1) {
      expect(everything).not.toContain(mac.slice(start, start + 16));
    }
  }
});

/**
 * The words a POSIX shell makes of a command, from the shell itself, which
 * prints each word it would pass; the names the tests print hold nothing
 * that does more than print if a quote were wrong.
 */
function shellWords(command: string): readonly string[] {
  return execFileSync("sh", ["-c", `printf '%s\\0' ${command}`], { encoding: "utf8" })
    .split("\0")
    .slice(0, -1);
}
