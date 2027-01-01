import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { buildSync } from "esbuild";

/** Bundle registration and sign-in. Stimulus shares its immutable URL with the inbox. */
export function passkeyAssets(stimulus: string): { readonly body: string; readonly notice: string } {
  const host = join(import.meta.dirname, "../..");
  const require = createRequire(join(host, "package.json"));
  const root = dirname(dirname(require.resolve("@simplewebauthn/browser")));
  const metadata: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const version = Reflect.get(Object(metadata), "version");
  if (typeof version !== "string") throw new Error("Missing SimpleWebAuthn version");
  const licence = readFileSync(join(root, "LICENSE.md"), "utf8").trimEnd();
  const source = readFileSync(join(host, "../web/src/passkeys/passkeys-controller.js"), "utf8");
  const build = buildSync({
    stdin: {
      contents: source.replace("./webauthn.js", "@simplewebauthn/browser").replace("./stimulus.js", stimulus),
      resolveDir: host,
    },
    bundle: true,
    write: false,
    external: [stimulus],
    format: "esm",
    platform: "browser",
    minify: true,
  });
  const body = build.outputFiles[0]?.text;
  if (!body) throw new Error("Missing passkey controller");
  return { body, notice: `@simplewebauthn/browser ${version}\n\n${licence}\n` };
}
