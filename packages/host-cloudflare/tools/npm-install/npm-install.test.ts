import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { deprecationPrinted, npmDeprecated, versionsPrinted } from "./npm-install.ts";

describe("the versions npm printed", () => {
  test("reads a list, pre-releases kept as npm printed them", () => {
    expect(versionsPrinted('[\n  "0.1.0",\n  "0.2.0-rc.1",\n  "0.2.0"\n]\n')).toEqual(["0.1.0", "0.2.0-rc.1", "0.2.0"]);
  });

  test("reads one version, which npm prints as a string", () => {
    expect(versionsPrinted('"0.1.0"\n')).toEqual(["0.1.0"]);
  });

  test("reads an empty list as no version", () => {
    expect(versionsPrinted("[]\n")).toEqual([]);
  });

  test.each([
    ["an object", '{"error":{"code":"E404"}}'],
    ["a list holding other than strings", '["0.1.0", 2]'],
    ["a number", "1"],
    ["text that is no JSON", "npm warn something\n"],
    ["nothing", ""],
  ])("refuses %s, naming what npm printed", (_, printed) => {
    expect(() => versionsPrinted(printed)).toThrow(`npm printed no list of versions: ${printed.trim()}`);
  });
});

describe("the deprecation npm printed for one version", () => {
  test("reads the text npm prints for a version it marks deprecated", () => {
    expect(deprecationPrinted('"broken, use 0.1.1"\n')).toBe("broken, use 0.1.1");
  });

  test("reads nothing printed, as for a version not deprecated, as none", () => {
    expect(deprecationPrinted("")).toBeUndefined();
    expect(deprecationPrinted("\n")).toBeUndefined();
  });

  test("reads an empty text, which is how a deprecation is undone, as none", () => {
    expect(deprecationPrinted('""\n')).toBeUndefined();
  });

  test.each([
    ["a deprecation that is not text", "true"],
    ["an object", '{"deprecated":"broken"}'],
    ["a list", '["broken"]'],
    ["text that is no JSON", "npm warn something"],
  ])("refuses %s, naming what npm printed", (_, printed) => {
    expect(() => deprecationPrinted(printed)).toThrow(`npm printed no deprecation: ${printed}`);
  });
});

/**
 * A registry on the loopback that serves one package's document, as npm's
 * registry does, for the pinned npm to read: a test of what npm itself prints,
 * which the parser's tests, whose input is written by hand, cannot see.
 */
async function withRegistry(
  versions: Readonly<Record<string, string | undefined>>,
  latest: string,
  body: (registry: string, home: string) => Promise<void>,
): Promise<void> {
  const document = {
    name: "probe",
    "dist-tags": { latest },
    versions: Object.fromEntries(
      Object.entries(versions).map(([version, deprecated]) => [
        version,
        {
          name: "probe",
          version,
          dist: { tarball: `http://127.0.0.1/probe-${version}.tgz`, shasum: "0".repeat(40) },
          ...(deprecated === undefined ? {} : { deprecated }),
        },
      ]),
    ),
  };
  const server = createServer((request, response) => {
    if (request.url !== "/probe") {
      response.writeHead(404).end("{}");
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(document));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const home = mkdtempSync(join(tmpdir(), "npm-deprecated-"));
  try {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("the registry has no port");
    await body(`http://127.0.0.1:${address.port}/`, home);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  }
}

describe("the deprecation the pinned npm reads from a registry", () => {
  // Each is a case where reading `<name>@*`, or a range, missed a deprecated release (second review of PR #537).
  test.each([
    {
      case: "two broken releases in a row",
      versions: { "0.1.0": undefined, "0.2.0": "broken", "0.2.1": "broken too" },
      latest: "0.2.1",
    },
    {
      case: "a broken release on an older line",
      versions: { "0.1.0": undefined, "0.1.1": "broken", "0.2.0": undefined },
      latest: "0.2.0",
    },
    {
      case: "a broken release above the one latest was moved back to",
      versions: { "0.1.0": undefined, "0.2.0": "broken" },
      latest: "0.1.0",
    },
  ])(
    "reads each version's own deprecation with $case",
    async ({ versions, latest }) => {
      await withRegistry(versions, latest, async (registry, home) => {
        for (const [version, deprecated] of Object.entries(versions))
          expect([version, await npmDeprecated({ name: "probe", version, home, registry })]).toEqual([
            version,
            deprecated !== undefined,
          ]);
      });
    },
    60_000,
  );

  test("reads a deprecation undone with an empty text as none", async () => {
    await withRegistry({ "0.1.0": undefined, "0.2.0": "" }, "0.2.0", async (registry, home) => {
      expect(await npmDeprecated({ name: "probe", version: "0.2.0", home, registry })).toBe(false);
    });
  }, 30_000);
});
