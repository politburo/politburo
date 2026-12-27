import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import type { PrintingIo } from "../io/io.ts";
import { visibleJson } from "../visible/visible.ts";

/**
 * What the server took, told when the answer could not be written, so a
 * person can tell the command went through: a sentence for a person, and the
 * fields a script reads under `--json`, the answer's own where they say what was done. A read took nothing, and names none.
 */
export type Taken = {
  readonly said: string;
  /** Plain values, or a list of records of text, such as the topologies an opening took over. */
  readonly fields: Readonly<Record<string, string | number | boolean | readonly Readonly<Record<string, string>>[]>>;
};

/**
 * Prints a command's answer through `print`, and gives the code the command
 * ends with. When the text did not leave the process, its reader gone or its
 * disk full, it says so on standard error, with what the server took, and
 * ends with 4, as #239 ends a closed output: without it Node ends the
 * process with 1, which says the server refused, and a script reading that
 * would run a send or an apply again (#285). An empty answer prints nothing,
 * as a plain write of it did, so a closed output loses nothing there.
 */
export async function printAnswer(
  io: PrintingIo,
  answer: { readonly text: string; readonly json: boolean; readonly taken?: Taken },
): Promise<ExitCode> {
  if (answer.text === "") return EXIT.ok;
  const written = await io.print(answer.text);
  if (written === "written") return EXIT.ok;
  const reason = written.unwritten;
  if (answer.json) {
    io.stderr(`${visibleJson({ error: { ...answer.taken?.fields, code: "output_closed", reason } })}\n`);
  } else {
    io.stderr(
      answer.taken === undefined
        ? `politburo: the answer could not be written to standard output (${reason}). Run the command again to print it.\n`
        : `politburo: ${answer.taken.said} Its answer could not be written to standard output (${reason}).\n`,
    );
  }
  return EXIT.fault;
}
