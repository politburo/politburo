import { readFileSync } from "node:fs";
import { join } from "node:path";

// docs/your-own.md, the page for a team of one's own, deploys the server with this package's command, at a version it
// pins (#443). The page's own test is the CLI's, which runs the page's other commands against a loopback server and
// cannot run this package, so the host's tests that run the command take the page's lines from here and compare what
// it prints with what the page shows.

const PAGE = readFileSync(join(import.meta.dirname, "..", "..", "..", "..", "docs", "your-own.md"), "utf8");
const PACKAGE = "@politburo/host-cloudflare";

/** The version of this package the page names, which every mention of it there names alike but one that names a placeholder such as `<version>`. */
export function pageVersion(): string {
  const named = new Set([...PAGE.matchAll(/@politburo\/host-cloudflare@(\d[^\s`]*)/g)].map((match) => match[1]));
  const [version, ...others] = [...named];
  if (version === undefined || others.length > 0)
    throw new Error(`docs/your-own.md names ${named.size} versions of ${PACKAGE}, not one`);
  return version;
}

type Block = { readonly lang: string; readonly lines: readonly string[] };

function blocks(): readonly Block[] {
  const found: Block[] = [];
  const lines = PAGE.split("\n");
  for (let at = 0; at < lines.length; at += 1) {
    const open = /^```(\w*)$/.exec(lines[at] ?? "");
    if (open === null) continue;
    const body: string[] = [];
    for (at += 1; at < lines.length && lines[at] !== "```"; at += 1) body.push(lines[at] ?? "");
    found.push({ lang: open[1] ?? "", lines: body });
  }
  return found;
}

/**
 * The page's command lines that run this package's `deploy`, each as the arguments the package's command is given,
 * with what the page shows it printed: the lines of the text block right after the command's own block, or none
 * when the next block is not a text block.
 */
export function pageDeploys(): readonly { readonly args: readonly string[]; readonly shown?: readonly string[] }[] {
  const all = blocks();
  const prefix = `npx ${PACKAGE}@${pageVersion()} `;
  return all.flatMap((block, index) =>
    block.lang !== "bash"
      ? []
      : block.lines
          .filter((line) => line.startsWith(prefix))
          .map((line) => {
            const next = all[index + 1];
            const args = line.slice(prefix.length).split(" ");
            return next?.lang === "text" && block.lines.length === 1 ? { args, shown: next.lines } : { args };
          }),
  );
}
