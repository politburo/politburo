import { thisMachine } from "../../../packages/cli/src/machine/machine.ts";
import { run } from "../../../packages/cli/src/run/run.ts";

// Drive the real command. Substitute only the desktop handoff: the test
// runner opens its own Chromium tab and never prints the generated URL.
export async function webCommand(origin: string, token: string): Promise<string> {
  let opened = "";
  let printed = false;
  const output = () => {
    printed = true;
  };
  const exit = await run(
    {
      argv: ["web"],
      env: { POLITBURO_URL: origin, POLITBURO_OWNER_TOKEN: token },
      stdinIsTerminal: true,
      stdin: async () => new Uint8Array(),
      stdout: output,
      stderr: output,
      print: async () => {
        output();
        return "written";
      },
      home: "/unused",
      cwd: "/unused",
      sleep: async () => {},
      now: Date.now,
      interrupt: new AbortController().signal,
      cli: "politburo",
      machine: thisMachine(),
      startDetached: () => "not_started",
      newCommandId: () => "unused",
      openBrowser: async (link) => {
        opened = link.reveal();
        return true;
      },
    },
    "test",
  );
  if (exit !== 0 || printed || !opened.startsWith(`${origin}/sign-in?token=`) || opened.includes(token))
    throw new Error("Expected a private sign-in link from the CLI");
  return opened.slice(origin.length);
}
