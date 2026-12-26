import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Answer, type HttpWorld, httpWorld } from "../../test-support/http/http-world.ts";
import { command, made } from "../../test-support/topology/topology-world.ts";
import { parsePositionKey, topologyName } from "../topology-document/topology-names.ts";

// Given an owner's apply refused for what its document or its keys to
// terminate name, when the refusal is stored, then `command_outcomes` keeps a
// digest in place of the paths or the key, which are the owner's own text,
// and the first answer and a retry of the same command still name them
// (#413).

let world: HttpWorld;
beforeEach(() => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
});
afterEach(() => world.dispose());

const ADA = { person: "ada-credential" } as const;

// A name the owner gave that nothing checked: a token pasted into a file is one, since an authentication code has
// the shape of a name.
const PASTED = "5d2f8a1c3e7b9d4f6a0c2e4b8d1f3a5c7e9b0d2f4a6c8e1b3d5f7a9c0e2b4d6f";

const builders = (count: number) => ({
  topology: "build",
  teams: { politburo: { lead: { role: "lead" }, builders: { role: "worker", count } } },
});
// A file whose fault's path holds PASTED: a position given a role that is not a name.
const pastedFault = { topology: "build", teams: { politburo: { [PASTED]: { role: 42 } } } };
const otherFault = { topology: "build", teams: { politburo: { lead: { role: 42 } } } };

function apply(commandId: string, body: object): Promise<Answer> {
  return world.post("apply_topology", { commandId, topology: "build", ...body }, ADA);
}

/** Every 16 characters of `text`, which a search for it looks for, as the CLI's search for a token does. */
function piecesOf(text: string): readonly string[] {
  return Array.from({ length: text.length - 15 }, (_, start) => text.slice(start, start + 16));
}

async function holdsAnyPiece(text: string): Promise<boolean> {
  const values = await world.everyValue();
  return values.some((value) => typeof value === "string" && piecesOf(text).some((piece) => value.includes(piece)));
}

function applyDirect(id: string, document: unknown, terminate?: readonly string[]) {
  return world.core((core, host, context) =>
    core.applyTopology(host, {
      command: {
        commandId: command(id),
        topology: made(topologyName("build")),
        baseVersion: 1,
        document,
        appliedBy: { kind: "person", id: "ada" },
        ...(terminate === undefined ? {} : { terminate: terminate.map((key) => made(parsePositionKey(key))) }),
      },
      context,
    }),
  );
}

async function storedOutcome(id: string): Promise<unknown> {
  const rows = await world.core((_core, host) =>
    host.storage.transaction((tx) => tx.query("SELECT outcome FROM command_outcomes WHERE command_id = ?", [id])),
  );
  return JSON.parse(String(rows[0]?.outcome));
}

async function storeOutcome(id: string, error: object): Promise<void> {
  await world.core((_core, host) =>
    host.storage.transaction((tx) =>
      tx.exec("INSERT INTO command_outcomes (command_id, command_name, outcome, recorded_at) VALUES (?, ?, ?, ?)", [
        id,
        "ApplyTopology",
        JSON.stringify({ kind: "error", error }),
        7_000,
      ]),
    ),
  );
}

beforeEach(async () => {
  expect(await apply("first", { baseVersion: 0, document: builders(3) })).toMatchObject({ status: 200 });
});

describe("an apply refused as topology_invalid", () => {
  it("names each fault's path in its answer, and keeps no part of them", async () => {
    const answer = await apply("invalid", { baseVersion: 1, document: pastedFault });

    expect({ status: answer.status, body: answer.body }).toEqual({
      status: 422,
      body: {
        error: {
          code: "topology_invalid",
          issues: [{ code: "not_string", path: ["teams", "politburo", PASTED, "role"] }],
        },
      },
    });
    // The search can find what it looks for: the refusal is stored with its fault's code.
    expect(await holdsAnyPiece(`{"code":"topology_invalid"`)).toBe(true);
    expect(await holdsAnyPiece(`[{"code":"not_string"}]`)).toBe(true);
    expect(await holdsAnyPiece(PASTED)).toBe(false);
  });

  it("answers a retry of the same file as the first call, and appends nothing", async () => {
    const first = await apply("invalid", { baseVersion: 1, document: pastedFault });
    const log = await world.log();

    expect((await apply("invalid", { baseVersion: 1, document: pastedFault })).body).toEqual(first.body);
    expect(await world.log()).toEqual(log);
  });

  it("answers the codes alone to a retry under the same id that sends another file", async () => {
    await apply("invalid", { baseVersion: 1, document: pastedFault });

    for (const document of [otherFault, builders(2)]) {
      const answer = await apply("invalid", { baseVersion: 1, document });
      expect({ status: answer.status, body: answer.body }).toEqual({
        status: 422,
        body: { error: { code: "topology_invalid", issues: [{ code: "not_string" }] } },
      });
    }
  });

  it("keeps the digest of the text `issues:` and the faults as JSON, as a value written out", async () => {
    await applyDirect("invalid", pastedFault);

    // The SHA-256 of `issues:` and the faults' JSON, from `sha256sum`, not from the code under test: hashing other
    // text would answer the retry of every refusal already stored with the codes alone.
    expect(await storedOutcome("invalid")).toEqual({
      kind: "error",
      error: {
        code: "topology_invalid",
        issues: [{ code: "not_string" }],
        issuesDigest: "b6cb54941fc182cbcb9da640e93bbe698a5ee18cb8ea6bfd033658334d227d36",
      },
    });
  });

  it("answers a retry of a refusal stored before #413, which keeps the paths, as before", async () => {
    const kept = { code: "topology_invalid", issues: [{ code: "not_string", path: ["teams", "politburo", "kept"] }] };
    await storeOutcome("invalid", kept);
    const log = await world.log();

    for (const document of [pastedFault, builders(2)]) {
      expect(await applyDirect("invalid", document)).toEqual({ ok: false, error: kept });
    }
    expect(await world.log()).toEqual(log);
  });
});

describe("an apply refused as topology_terminate_not_removed", () => {
  const unremoved = "politburo/builders-2";
  const unknown = `politburo/${PASTED.slice(0, 40)}`;

  it("names the key in its answer, and keeps no part of it", async () => {
    const answer = await apply("drop", { baseVersion: 1, document: builders(2), terminate: [unknown] });

    expect({ status: answer.status, body: answer.body }).toEqual({
      status: 422,
      body: { error: { code: "topology_terminate_not_removed", key: unknown } },
    });
    expect(await holdsAnyPiece(`{"code":"topology_terminate_not_removed"`)).toBe(true);
    expect(await holdsAnyPiece(unknown)).toBe(false);
  });

  it("answers a retry naming the same keys as the first call, and the code alone to one naming others", async () => {
    const terminate = ["politburo/builders-3", unremoved];
    const first = await apply("drop", { baseVersion: 1, document: builders(2), terminate });
    expect(first.body).toEqual({ error: { code: "topology_terminate_not_removed", key: unremoved } });
    const log = await world.log();

    expect((await apply("drop", { baseVersion: 1, document: builders(2), terminate })).body).toEqual(first.body);
    for (const other of ["removed", ["politburo/builders-3"], ["politburo/lead"]]) {
      const answer = await apply("drop", { baseVersion: 1, document: builders(2), terminate: other });
      expect({ status: answer.status, body: answer.body }).toEqual({
        status: 422,
        body: { error: { code: "topology_terminate_not_removed" } },
      });
    }
    expect(await world.log()).toEqual(log);
  });

  it("keeps the digest of the text `key:<key>`, as a value written out", async () => {
    await applyDirect("drop", builders(2), [unremoved]);

    // The SHA-256 of `key:politburo/builders-2`, from `sha256sum`.
    expect(await storedOutcome("drop")).toEqual({
      kind: "error",
      error: {
        code: "topology_terminate_not_removed",
        keyDigest: "a87cb9e54f7ba10d36c8454c02a2bf1e59ac084d96f03f6424c0d7eb8c32a767",
      },
    });
  });

  // A digest that is not 64 lowercase hex digits is no SHA-256 the core wrote: read as one, every retry would be
  // answered with the codes alone, so the read throws.
  it.each([
    ["63 digits", "a".repeat(63)],
    ["65 digits", "a".repeat(65)],
    ["upper case", "A".repeat(64)],
    ["a letter past f", `${"a".repeat(63)}g`],
  ])("throws on a retry when the kept digest has %s", async (_name, digest) => {
    await storeOutcome("invalid", { code: "topology_invalid", issues: [{ code: "not_string" }], issuesDigest: digest });
    await storeOutcome("drop", { code: "topology_terminate_not_removed", keyDigest: digest });

    await expect(applyDirect("invalid", pastedFault)).rejects.toThrow();
    await expect(applyDirect("drop", builders(2), [unremoved])).rejects.toThrow();
  });

  it("reads a kept digest of 64 lowercase hex digits", async () => {
    // The control for the throws above: the same rows with a digest of the right shape read, and answer the codes.
    const digest = "a".repeat(64);
    await storeOutcome("invalid", { code: "topology_invalid", issues: [{ code: "not_string" }], issuesDigest: digest });
    await storeOutcome("drop", { code: "topology_terminate_not_removed", keyDigest: digest });

    expect(await applyDirect("invalid", pastedFault)).toEqual({
      ok: false,
      error: { code: "topology_invalid", issues: [{ code: "not_string" }] },
    });
    expect(await applyDirect("drop", builders(2), [unremoved])).toEqual({
      ok: false,
      error: { code: "topology_terminate_not_removed" },
    });
  });

  it("answers a retry of a refusal stored before #413, which keeps the key, as before", async () => {
    const kept = { code: "topology_terminate_not_removed", key: "politburo/kept" };
    await storeOutcome("drop", kept);

    for (const terminate of [[unremoved], ["politburo/builders-3"]]) {
      expect(await applyDirect("drop", builders(2), terminate)).toEqual({ ok: false, error: kept });
    }
  });
});
