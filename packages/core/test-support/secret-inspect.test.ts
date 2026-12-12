// Here, not beside secret.ts, because this test imports node:util and lint
// bans node: imports everywhere under the core's src, tests included.
import { format, inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { Secret } from "../src/secret/secret.ts";

const TOKEN = "tok-4f9a";

describe("Secret, printed by Node", () => {
  it("prints as redacted through util.inspect", () => {
    expect(inspect(new Secret(TOKEN))).toBe("redacted");
  });

  it("prints as redacted inside an inspected object", () => {
    expect(inspect({ token: new Secret(TOKEN), list: [new Secret(TOKEN)] })).toBe(
      "{ token: redacted, list: [ redacted ] }",
    );
  });

  it("prints as redacted with hidden properties shown", () => {
    expect(inspect(new Secret(TOKEN), { showHidden: true, depth: null })).toBe("redacted");
  });

  it("prints as redacted through the formatting console.log uses", () => {
    expect(format("%s %o %O", new Secret(TOKEN), new Secret(TOKEN), new Secret(TOKEN))).not.toContain(TOKEN);
    expect(format(new Secret(TOKEN))).toBe("redacted");
  });
});
