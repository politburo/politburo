import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../../test-support/harness.ts";
import { DOCUMENT, type HttpWorld, httpWorld } from "../../test-support/http/http-world.ts";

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
