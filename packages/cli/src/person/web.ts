import { parseOptions } from "../arguments/arguments.ts";
import { browserLink } from "../client/client.ts";
import { serverBase } from "../configuration/configuration.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failUsage } from "../failure/failure.ts";
import type { PrintingIo } from "../io/io.ts";
import { personCredential } from "./owner.ts";

export const WEB_OPTIONS = { url: { type: "string" } } as const;

export async function web(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const usage = (message: string) => failUsage(io, { json: false, message });
  const options = parseOptions(args, WEB_OPTIONS);
  if (!options.ok) return usage(options.error.message);
  const base = serverBase({ env: io.env, url: options.value.url });
  if (!base.ok) return usage(base.error.message);
  const { origin, href } = base.value;
  if (href !== `${origin}/`) return usage("Browser sign-in needs the server origin without a path.");
  const credential = await personCredential(io);
  if (!credential.ok) return usage(credential.error.message);
  const link = await browserLink(origin, credential.value);
  if (link === "refused") {
    io.stderr("politburo: Sign-in refused. Check the owner or person token.\n");
    return EXIT.refused;
  }
  if (link === "fault") {
    io.stderr("politburo: Could not get a sign-in link. Check the server and try again.\n");
    return EXIT.fault;
  }
  try {
    if (await io.openBrowser?.(link)) return EXIT.ok;
  } catch {
    // Launcher errors may contain the entire command, including the link.
  }
  io.stderr("politburo: Could not open the browser. Run this command again on a machine with a default browser.\n");
  return EXIT.fault;
}
