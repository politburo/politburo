import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../../test-support/harness.ts";
import { DOCUMENT, type HttpWorld, httpWorld } from "../../test-support/http/http-world.ts";
import { GIVEN_AT } from "../../test-support/topology/topology-world.ts";
import { SCHEMA_STEPS } from "../event-store/schema.ts";
import { migrate } from "../storage/migrations.ts";

// Given a workspace's storage, when the core is asked whether a topology was
// applied there, then its answer, and what the storage holds after.

const workspace = () => import("./workspace.ts");
const TABLES = "SELECT name FROM sqlite_schema WHERE type = 'table'";

let harness: Harness | undefined;
let world: HttpWorld | undefined;
afterEach(() => {
  harness?.dispose();
  world?.dispose();
  harness = undefined;
  world = undefined;
});

it("upgrades a workspace with no groups from step 29 and prevents rollback even there", async () => {
  harness = createHarness();
  await harness.call(workspace, async (loaded, { storage }) => {
    const earlier = { steps: SCHEMA_STEPS.slice(0, 29), at: GIVEN_AT };
    await migrate(storage, earlier);
    const tables = () =>
      storage.transaction((tx) => tx.query("SELECT name FROM sqlite_schema WHERE name = 'group_positions'", []));
    expect(await tables()).toEqual([]);
    await loaded.openWorkspace(storage, { at: GIVEN_AT });
    expect(await tables()).toEqual([{ name: "group_positions" }]);
    await expect(migrate(storage, earlier)).rejects.toThrow(/code holds 29/);
    await loaded.openWorkspace(storage, { at: GIVEN_AT });
  });
});

describe("whether a topology was applied", () => {
  it("answers no for storage nobody opened, and leaves it with no table", async () => {
    harness = createHarness();

    const { applied, tables } = await harness.call(workspace, async (loaded, host) => ({
      applied: await loaded.topologyApplied(host.storage),
      tables: await host.storage.transaction((tx) => tx.query(TABLES, [])),
    }));

    expect(applied).toBe(false);
    expect(tables).toEqual([]);
  });

  it("answers no for a workspace opened where no topology was applied", async () => {
    world = httpWorld();

    expect(await world.core((loaded, host) => loaded.topologyApplied(host.storage))).toBe(false);
  });

  it("answers no where only an apply that was refused was made", async () => {
    world = httpWorld();
    world.host.identity.signIn("ada-credential", "ada");
    await world.post(
      "apply_topology",
      { commandId: "a", topology: "build", baseVersion: 3, document: DOCUMENT },
      {
        person: "ada-credential",
      },
    );

    expect(await world.core((loaded, host) => loaded.topologyApplied(host.storage))).toBe(false);
  });

  it("answers yes once a topology was applied", async () => {
    world = httpWorld();
    world.host.identity.signIn("ada-credential", "ada");
    await world.post(
      "apply_topology",
      { commandId: "a", topology: "build", baseVersion: 0, document: DOCUMENT },
      {
        person: "ada-credential",
      },
    );

    expect(await world.core((loaded, host) => loaded.topologyApplied(host.storage))).toBe(true);
  });
});

it("propagates storage errors from the named table probe", async () => {
  const loaded = await workspace();
  const failure = new Error("Read failed");
  await expect(
    loaded.topologyApplied({
      transaction: async (work) =>
        work({
          query: async () => {
            throw failure;
          },
          exec: async () => {
            throw new Error("Probe wrote storage");
          },
        }),
    }),
  ).rejects.toBe(failure);
});
