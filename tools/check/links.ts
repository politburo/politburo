import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";

/** A link that leads nowhere: its file, its line, the target as written and why. */
export type BrokenLink = {
  readonly file: string;
  readonly line: number;
  readonly target: string;
  readonly problem: string;
};

// A link to this repository's own files on GitHub's default branch is checked as a relative one,
// since a published readme names the design by such a link.
const OWN_BLOB = /^https:\/\/github\.com\/politburo\/politburo\/blob\/main\/([^#?]*)(#.*)?$/;
const LINK = /\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;

/**
 * The anchors GitHub gives a Markdown file's headings: the heading's text lower-cased, with
 * what is not a letter, a digit, a mark, a connector, a space or a hyphen dropped, and each
 * space a hyphen; a repeated slug takes `-1`, `-2` and so on. An `id` written in HTML counts too.
 */
export function anchorsOf(markdown: string): ReadonlySet<string> {
  const anchors = new Set<string>();
  const seen = new Map<string, number>();
  for (const line of outsideFences(markdown)) {
    for (const id of line.text.matchAll(/\b(?:id|name)="([^"]+)"/g)) {
      if (id[1] !== undefined) anchors.add(id[1]);
    }
    const heading = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line.text);
    if (heading?.[1] === undefined) continue;
    const slug = slugOf(heading[1]);
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    anchors.add(count === 0 ? slug : `${slug}-${count}`);
  }
  return anchors;
}

function slugOf(heading: string): string {
  const text = heading
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/[`*]/g, "");
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");
}

type Line = { readonly number: number; readonly text: string };

function outsideFences(markdown: string): readonly Line[] {
  const lines: Line[] = [];
  let fence: string | undefined;
  markdown.split("\n").forEach((text, index) => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(text)?.[1];
    if (marker !== undefined) {
      if (fence === undefined) fence = marker;
      else if (marker.startsWith(fence)) fence = undefined;
      return;
    }
    if (fence === undefined) lines.push({ number: index + 1, text });
  });
  return lines;
}

/**
 * Every link in the given Markdown files, read against the files under `root`, that names a
 * file that is not there, or a heading its Markdown file does not have. Links to other sites
 * are not followed; inline code and fenced blocks are passed over.
 */
export function checkLinks(root: string, files: readonly string[]): readonly BrokenLink[] {
  const broken: BrokenLink[] = [];
  const anchorCache = new Map<string, ReadonlySet<string>>();
  const anchorsIn = (path: string): ReadonlySet<string> => {
    const known = anchorCache.get(path);
    if (known !== undefined) return known;
    const anchors = anchorsOf(readFileSync(join(root, path), "utf8"));
    anchorCache.set(path, anchors);
    return anchors;
  };
  for (const file of files) {
    for (const line of outsideFences(readFileSync(join(root, file), "utf8"))) {
      const prose = line.text.replace(/`[^`]*`/g, "");
      for (const match of prose.matchAll(LINK)) {
        const target = match[1];
        if (target === undefined) continue;
        const problem = problemOf({ root, file, target, anchorsIn });
        if (problem !== undefined) broken.push({ file, line: line.number, target, problem });
      }
    }
  }
  return broken;
}

function problemOf(link: {
  readonly root: string;
  readonly file: string;
  readonly target: string;
  readonly anchorsIn: (path: string) => ReadonlySet<string>;
}): string | undefined {
  const own = OWN_BLOB.exec(link.target);
  let path: string;
  let anchor: string | undefined;
  if (own !== null) {
    path = normalize(own[1] ?? "");
    anchor = own[2]?.slice(1);
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(link.target)) {
    return undefined;
  } else {
    const hash = link.target.indexOf("#");
    const written = hash === -1 ? link.target : link.target.slice(0, hash);
    anchor = hash === -1 ? undefined : link.target.slice(hash + 1);
    if (written === "") {
      path = link.file;
    } else {
      const decoded = decodedBy(written.split("?")[0] ?? "", decodeURI);
      if (decoded === undefined) return `a malformed escape in ${written}`;
      path = relative(".", normalize(join(dirname(link.file), decoded)));
    }
  }
  if (path.startsWith("..")) return "leaves the repository";
  if (!existsSync(join(link.root, path))) return `no file ${path}`;
  if (anchor === undefined || anchor === "" || !path.endsWith(".md") || statSync(join(link.root, path)).isDirectory()) {
    return undefined;
  }
  if (/^L\d+/.test(anchor)) return undefined;
  const heading = decodedBy(anchor, decodeURIComponent);
  if (heading === undefined) return `a malformed escape in #${anchor}`;
  return link.anchorsIn(path).has(heading.toLowerCase()) ? undefined : `no heading #${anchor} in ${path}`;
}

/** A link's escapes decoded, or nothing when one is malformed, which `decodeURI` and `decodeURIComponent` throw on. */
function decodedBy(text: string, decode: (text: string) => string): string | undefined {
  try {
    return decode(text);
  } catch (error) {
    if (error instanceof URIError) return undefined;
    throw error;
  }
}
