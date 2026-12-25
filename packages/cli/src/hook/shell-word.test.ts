import { describe, expect, it } from "vitest";
import { cliCommand, shellWord } from "./shell-word.ts";

describe("cliCommand", () => {
  it("runs the published package by its version through npx when this CLI was installed from it", () => {
    expect(
      cliCommand({ main: "/home/ada/.npm/_npx/1a2b/node_modules/@politburo/cli/src/main.ts", version: "1.2.3" }),
    ).toBe("npx -y @politburo/cli@1.2.3");
    expect(cliCommand({ main: "C:\\npm\\node_modules\\@politburo\\cli\\src\\main.ts", version: "1.2.3-rc.1" })).toBe(
      "npx -y @politburo/cli@1.2.3-rc.1",
    );
  });

  it("runs the folder's own installed copy when it is this very version, and npx for any other (#288)", () => {
    const main = "/home/ada/.npm/_npx/1a2b/node_modules/@politburo/cli/src/main.ts";
    expect(cliCommand({ main, version: "1.2.3", installedHere: "1.2.3" })).toBe("./node_modules/.bin/politburo");
    expect(
      cliCommand({ main: "/repo/node_modules/@politburo/cli/src/main.ts", version: "1.2.3", installedHere: "1.2.3" }),
    ).toBe("./node_modules/.bin/politburo");
    expect(cliCommand({ main, version: "1.2.3", installedHere: "1.2.4" })).toBe("npx -y @politburo/cli@1.2.3");
  });

  it("runs plain politburo when the first on the PATH is this very copy, after the folder's own copy (#354)", () => {
    const main = "/usr/local/lib/node_modules/@politburo/cli/dist/main.js";
    expect(cliCommand({ main, version: "1.2.3", onPath: "this version" })).toBe("politburo");
    expect(cliCommand({ main, version: "1.2.3", installedHere: "1.2.3", onPath: "this version" })).toBe(
      "./node_modules/.bin/politburo",
    );
    expect(cliCommand({ main, version: "1.2.3", installedHere: "1.2.4", onPath: "this version" })).toBe("politburo");
    expect(cliCommand({ main, version: "1.2.3" })).toBe("npx -y @politburo/cli@1.2.3");
  });

  it("runs Node on a checkout's entry point, whatever the folder installs", () => {
    expect(
      cliCommand({ main: "/home/ada/politburo/packages/cli/src/main.ts", version: "0.0.0", installedHere: "0.0.0" }),
    ).toBe("node /home/ada/politburo/packages/cli/src/main.ts");
    // A checkout linked onto the PATH, as npm link does, still prints Node on its entry point.
    expect(
      cliCommand({ main: "/home/ada/politburo/packages/cli/src/main.ts", version: "0.0.0", onPath: "this version" }),
    ).toBe("node /home/ada/politburo/packages/cli/src/main.ts");
  });

  it("runs Node on the entry point of a checkout, as one shell word", () => {
    expect(cliCommand({ main: "/home/ada/politburo/packages/cli/src/main.ts", version: "0.0.0" })).toBe(
      "node /home/ada/politburo/packages/cli/src/main.ts",
    );
    expect(cliCommand({ main: "/home/ada/my politburo/packages/cli/src/main.ts", version: "0.0.0" })).toBe(
      `node ${shellWord("/home/ada/my politburo/packages/cli/src/main.ts")}`,
    );
    // A folder of another package's, named like the CLI's, is not where the CLI was installed from.
    expect(cliCommand({ main: "/srv/node_modules/@politburo/cli-tools/main.ts", version: "1.2.3" })).toBe(
      "node /srv/node_modules/@politburo/cli-tools/main.ts",
    );
  });
});
