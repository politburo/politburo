import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { type LoopbackServer, loopbackServer } from "@politburo/core/test-support/http-server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Io, utf8Text } from "./io/io.ts";
import { thisMachine } from "./machine/machine.ts";
import { run } from "./run/run.ts";

// docs/your-own.md, run (issue #378). The page takes a stranger from nothing to
// a team of three sessions. This test reads the page's fenced blocks in order,
// runs each owner's command it shows against the core over real HTTP on the
// loopback, does between them what the page says a session does (join from
// its invite, arm its listener, read its mail, inform the owners), and compares
// each text block the page shows with what the run printed. Only what differs
// from run to run is made neutral on both sides: ids, times, ages, cursors, the
// version, the server's address, the repository's folder, binding claims and
// invites. So a line of the page that changes, or a message of the code that
// does, fails this test.

const PAGE_FILE = new URL("../../../docs/your-own.md", import.meta.url);
/** The version of the CLI the page was checked with, which this run reports as its own; set from the page. */
let version = "";
/** The workspace the owner is signed in to, which the page must export. */
const WORKSPACE = "my-team";
const OWNER_TOKEN = "owner-token-for-the-your-own-page-7c2e9a4b1d";
const MINUTE = 60_000;
/** 25 Dec 2026, 12:00 UTC: when the page's run was made, near enough. */
const START = Date.UTC(2026, 11, 25, 12, 0, 0);
/** How long the server holds a waiting receive at most, in real time. */
const HOLD_LIMIT = 2_000;

/**
 * Lines of the page's shell blocks that the test does not run, each with why.
 * A line in neither this list nor a form the test runs fails the test, so a
 * command added to the page is either run or given a reason here.
 */
const NOT_RUN: readonly { readonly starts: string; readonly why: string }[] = [
  {
    starts: "npx @politburo/host-cloudflare@",
    why:
      "deploying needs Cloudflare and the host's package, which the CLI does not depend on; the loopback server stands in " +
      "for the Worker. The host's own tests run these lines and compare what they print with the page: the dry run on the " +
      "package as built, in tools/build/build.test.ts, and each deploy with the pinned Wrangler against a local server, " +
      "in tools/deploy/wrangler-answers.test.ts",
  },
  {
    starts: "npx --package @politburo/host-cloudflare@",
    why: "signing Wrangler in to Cloudflare is the person's, in a browser",
  },
  { starts: "npm install -g @politburo/cli@", why: "the test runs the CLI from source, at the version it reports" },
  { starts: "mkdir -m 700 ~/politburo-invites", why: "the invites' folder is the test's own temporary folder" },
  {
    starts: "cd ~/politburo-invites",
    why: "the test runs each block in the folder the page means, its own temporary one",
  },
];

/**
 * Lines the CLI from source prints otherwise than the version the page pins
 * and installs, each in the form the pinned version prints, with why. The page
 * shows what its pinned CLI prints, so the test turns the run's line into the
 * pinned one before comparing; an entry no line of the run matches fails the
 * test. The page's output and its pin move together, in one change, once the
 * next CLI is published, and that change empties this list but for a line
 * the source has come to print otherwise since that release (#374).
 *
 * Nothing here catches a line the source and the page agree on and the pinned
 * version prints otherwise, since the test runs the source: an entry missing
 * from this list passes. A change to a line the page shows is checked by hand
 * against the pinned tag's source, as `git diff cli-v0.20.0..HEAD --
 * packages/cli/src` shows it.
 */
const PINNED_PRINTS: readonly { readonly source: RegExp; readonly pinned: string; readonly why: string }[] = [
  {
    source: / under the Monitor tool, once you have read and acked each notice listed below\./g,
    pinned: " under the Monitor tool.",
    why: "issue #538 had join's arm line say to read and ack each notice it listed first, after 0.20.0 was tagged",
  },
  {
    source: / {2}(no deliveries|\d+ deliver(y|ies)) sent in the last day(?= {2})/g,
    pinned: "",
    why: "#453 added the owner's count of a day's deliveries to each row of `positions --as-person` after 0.20.0 was tagged",
  },
  {
    source:
      /where an owner token or a person token is in its environment or in a file it can read, so keep both kinds out of/g,
    pinned: "where an owner token is in its environment or in a file it can read, so keep an owner token out of",
    why: "part 3d of #420 named a person token beside the owner token in init's warning after 0.20.0 was tagged",
  },
  {
    source: /end-drain, standing-invites, revoke-invite, workspace and init\./g,
    pinned: "end-drain, workspace and init.",
    why: "issue #491 added the standing-invites and revoke-invite commands, which init names among those its rules never allow, after 0.20.0 was tagged",
  },
  {
    source: /end-drain, workspace and init\./g,
    pinned: "end-drain and init.",
    why: "part 3 of #455 added the workspace command, which init names among those its rules never allow, after 0.20.0 was tagged",
  },
  {
    source: /bind-role, unbind-role, person, end-drain and init\./g,
    pinned: "bind-role, unbind-role, end-drain and init.",
    why: "part 2 of #462 added the person command, which init names among those its rules never allow, after 0.20.0 was tagged",
  },
  {
    source: /They never allow the commands that change the team, the deployment's people or settings:/g,
    pinned: "They never allow the commands that change the team or write settings:",
    why: "part 2 of #462 named the deployment's people among what init's never-allowed commands change, after 0.20.0 was tagged",
  },
];

type Block = { readonly lang: string; readonly text: string; readonly line: number };

/** The page's fenced blocks, in order. */
function blocksOf(page: string): readonly Block[] {
  const blocks: Block[] = [];
  const lines = page.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const open = /^```(\w*)$/.exec(lines[i] ?? "");
    if (open === null) continue;
    const start = i;
    const body: string[] = [];
    for (i += 1; i < lines.length && lines[i] !== "```"; i += 1) body.push(lines[i] ?? "");
    blocks.push({ lang: open[1] ?? "", text: body.join("\n"), line: start + 1 });
  }
  return blocks;
}

/** What may differ between the page's run and this one, made neutral, ids numbered by their first appearance. */
function neutral(
  text: string,
  swaps: readonly (readonly [string, string])[],
  ids: Map<string, string> = new Map(),
): string {
  let out = text;
  for (const [from, to] of swaps) out = out.split(from).join(to);
  // An invite holds a code, whose subject is an id, so it goes first.
  out = out.replace(/pb1\.\S+/g, "pb1.…");
  // The page's ids are a deployed server's UUIDs; the loopback server's world numbers its own, `id-1` and on.
  out = out.replace(ID, (id) => {
    const named = ids.get(id) ?? `<id ${ids.size + 1}>`;
    ids.set(id, named);
    return named;
  });
  return out
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, "<time>")
    .replace(/\b\d+[smhd] ago\b/g, "<age> ago")
    .replace(/binding claim [0-9a-f]{32}/g, "binding claim <claim>")
    .replace(/(<id \d+> <id \d+>) \d+$/gm, "$1 <cursor>")
    .replace(/next cursor \d+: run (.*) --after \d+ /g, "next cursor <cursor>: run $1 --after <cursor> ");
}

const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\bid-\d+\b/g;

/** The distinct ids in a text, in order of first appearance, leaving out those an invite holds. */
function idsIn(text: string): readonly string[] {
  return [...new Set(text.replace(/pb1\.\S+/g, "").match(ID) ?? [])];
}

type Ran = { readonly exit: number; readonly stdout: string; readonly stderr: string };

let server: LoopbackServer;
let root: string;
let now: number;
let commands: number;
/** The authorization of each receive the server has held, in order; a mailbox token begins with its position's id. */
let holds: string[];
/** The listeners a test started, stopped after it, whatever its ending. */
let started: { readonly stop: AbortController; readonly ran: Promise<unknown> }[];

beforeEach(async () => {
  now = START;
  commands = 0;
  holds = [];
  started = [];
  server = await loopbackServer({
    hold: {
      limit: (longest) => setTimeout(Math.min(longest, HOLD_LIMIT)),
      held: (request) => {
        holds.push(request.headers.authorization ?? "");
      },
    },
    now: () => now,
  });
  server.world(WORKSPACE).host.identity.signIn(OWNER_TOKEN, "owner");
  root = mkdtempSync(join(tmpdir(), "politburo-your-own-"));
});
afterEach(async () => {
  // A listener left running by a failed step would ask a closed server again and again.
  for (const listener of started) listener.stop.abort();
  await Promise.allSettled(started.map((listener) => listener.ran));
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

type Given = {
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly stdin?: string;
  readonly interrupt?: AbortSignal;
  /** Told each piece of standard output as it is printed, for a listener that is still running. */
  readonly printing?: (text: string) => void;
};

/** Runs the CLI in-process, as `politburo` on the PATH, as step 2's install puts it. */
async function cli(argv: readonly string[], given: Given): Promise<Ran> {
  let stdout = "";
  let stderr = "";
  const io: Io = {
    argv,
    env: given.env,
    stdinIsTerminal: false,
    stdin: () => Promise.resolve(new TextEncoder().encode(given.stdin ?? "")),
    stdout: (text) => {
      stdout += text;
    },
    print: (text) => {
      stdout += text;
      given.printing?.(text);
      return Promise.resolve("written");
    },
    stderr: (text) => {
      stderr += text;
    },
    home: join(root, "home"),
    cwd: given.cwd,
    sleep: () => Promise.resolve(),
    now: () => now,
    interrupt: given.interrupt ?? new AbortController().signal,
    cli: "politburo",
    machine: thisMachine(),
    startDetached: () => "not_started",
    newCommandId: () => {
      commands += 1;
      return `00000000-0000-4000-8000-${String(commands).padStart(12, "0")}`;
    },
  };
  const exit = await run(io, version);
  return { exit, stdout, stderr };
}

const state = (folder: string): boolean => existsSync(folder);

/** The words of a shell line, for the simple lines the page's commands are: double quotes, and no expansion at all. */
function wordsOf(line: string): readonly string[] {
  const words: string[] = [];
  for (const match of line.matchAll(/"([^"]*)"|(\S+)/g)) words.push(match[1] ?? match[2] ?? "");
  return words;
}

describe("docs/your-own.md", () => {
  it("runs as the page says, and prints what the page shows", { timeout: 120_000 }, async () => {
    const page = utf8Text(readFileSync(PAGE_FILE));
    if (page === undefined) throw new Error("docs/your-own.md is not UTF-8");
    const blocks = blocksOf(page).filter((block) => block.lang !== "mermaid");
    const named = /@politburo\/cli@(\d+\.\d+\.\d+)/.exec(page)?.[1];
    if (named === undefined) throw new Error("The page names no version of the CLI");
    version = named;
    const pageUrl = /export POLITBURO_URL=(\S+)/.exec(page)?.[1];
    if (pageUrl === undefined) throw new Error("The page exports no POLITBURO_URL");
    const repo = join(root, "my-app");
    const invites = join(root, "politburo-invites");
    const team = join(root, "team");
    const stateFolder = join(root, "home", ".politburo");
    for (const folder of [join(repo, ".git"), invites, team]) mkdirSync(folder, { recursive: true });
    const pageRepo = /wrote the session kit's hooks to (\S+)\/\.claude\/settings\.json/.exec(page)?.[1];
    if (pageRepo === undefined) throw new Error("The page shows no repository folder");

    const swapsOfRun: readonly (readonly [string, string])[] = [
      [server.url, pageUrl],
      [repo, pageRepo],
    ];
    const swapsOfPage: readonly (readonly [string, string])[] = [];

    /** The entries of NOT_RUN some line of the page matched. */
    const skippedLines = new Set<string>();
    /** The entries of PINNED_PRINTS some line of the run matched. */
    const pinnedUsed = new Set<string>();
    /** The run's ids, by the page's, paired as each block compares. */
    const runIds = new Map<string, string>();
    let next = 0;
    const take = (lang: string): Block => {
      const block = blocks[next];
      if (block === undefined) throw new Error(`The page has no more blocks; the test wanted ${lang}`);
      if (block.lang !== lang)
        throw new Error(`Line ${block.line} of the page is a ${block.lang} block; the test wanted ${lang}`);
      next += 1;
      return block;
    };
    /** The neutral name of each of the run's ids, shared by every block, so a block that names another position than the run's fails. */
    const names = new Map<string, string>();
    /** Compares the next text block with what a run printed, whole or only its beginning. */
    const shows = (ranSource: string, how: "whole" | "begins" | "line" = "whole"): void => {
      let printed = ranSource;
      for (const each of PINNED_PRINTS) {
        const pinned = printed.replace(each.source, each.pinned);
        if (pinned !== printed) pinnedUsed.add(each.pinned);
        printed = pinned;
      }
      const block = take("text");
      const where = `the text block at line ${block.line} of docs/your-own.md`;
      // A block that is the whole run, or its beginning, pairs its ids with the run's in order of first appearance; a pair
      // that differs from one made before is a block naming another id than the run's, so a later command of the page that
      // names one runs with the run's, and the page's ids are compared as the run's.
      if (how !== "line") {
        const ranIds = idsIn(printed);
        for (const [index, pageId] of idsIn(block.text).entries()) {
          const ranId = ranIds[index];
          if (ranId === undefined) continue;
          const before = runIds.get(pageId);
          if (before !== undefined && before !== ranId)
            throw new Error(`${where} names ${pageId} where the run's id differs from before`);
          for (const [otherPage, otherRun] of runIds)
            if (otherRun === ranId && otherPage !== pageId)
              throw new Error(`${where} names ${pageId} where the page named ${otherPage} before`);
          runIds.set(pageId, ranId);
        }
      }
      let paged = block.text;
      for (const [pageId, runId] of runIds) paged = paged.split(pageId).join(runId);
      const expected = neutral(paged, swapsOfPage, names);
      const actual = neutral(printed.replace(/\n$/, ""), swapsOfRun, names);
      if (how === "whole") expect(actual, where).toBe(expected);
      else if (how === "line") expect(actual.split("\n"), where).toContain(expected);
      else {
        expect(actual.slice(0, expected.length), where).toBe(expected);
      }
    };

    // The owner's shell, as step 2 sets it: its exports, and the token `read` takes.
    const owner: Record<string, string> = { HOME: join(root, "home") };
    const files = new Map<string, string>();
    /** Runs one shell block of the page as the owner, and gives what each command printed. */
    const runs = async (cwd: string): Promise<readonly { readonly line: string; readonly ran: Ran }[]> => {
      const block = take("bash");
      const ran: { line: string; ran: Ran }[] = [];
      for (const line of block.text.split("\n")) {
        const skipped = NOT_RUN.find((each) => line.startsWith(each.starts));
        if (skipped !== undefined) {
          skippedLines.add(skipped.starts);
          continue;
        }
        const exported = /^export (\w+)=(\S+)$/.exec(line);
        if (exported !== null) {
          const [, name = "", value = ""] = exported;
          if (name === "POLITBURO_WORKSPACE" && value !== WORKSPACE)
            throw new Error(`The page exports the workspace ${value}; the test signs the owner in to ${WORKSPACE}`);
          owner[name] = name === "POLITBURO_URL" ? server.url : value;
          continue;
        }
        if (line === "read -rs POLITBURO_OWNER_TOKEN && export POLITBURO_OWNER_TOKEN") {
          owner.POLITBURO_OWNER_TOKEN = OWNER_TOKEN;
          continue;
        }
        // The page's commands name its own run's positions; this run names its own.
        let ours = line;
        for (const [pageId, runId] of runIds) ours = ours.split(pageId).join(runId);
        // apply and send --body-file read a file from the process's own folder, not from Io's; the page names only
        // apply's. Only that word names a file, so a message or another argument that happens to name one runs as the
        // page wrote it, and an apply line of another shape fails here, saying so, rather than reading the wrong place.
        let words = wordsOf(ours);
        if (words.includes("--body-file"))
          throw new Error(`Line ${block.line} of the page: the test maps no --body-file`);
        if (words[1] === "apply") {
          const file = words[2];
          if (words.length !== 3 || file === undefined || file.startsWith("-"))
            throw new Error(
              `Line ${block.line} of the page: the test maps only \`politburo apply <file>\`, not \`${line}\``,
            );
          words = [...words.slice(0, 2), join(cwd, file)];
        }
        if (words[0] !== "politburo")
          throw new Error(`Line ${block.line} of the page: the test cannot run \`${line}\``);
        const redirect = words.indexOf(">");
        const argv = redirect === -1 ? words.slice(1) : words.slice(1, redirect);
        const result = await cli(argv, { env: owner, cwd });
        expect(result.exit, `\`${line}\`: ${result.stderr}`).toBe(0);
        if (redirect !== -1) files.set(words[redirect + 1] ?? "", result.stdout);
        ran.push({ line, ran: result });
      }
      return ran;
    };
    const only = (ran: readonly { readonly ran: Ran }[]): Ran => {
      const [first, ...rest] = ran;
      if (first === undefined || rest.length > 0) throw new Error(`Expected one command, ran ${ran.length}`);
      return first.ran;
    };

    // 1. Deploy: the loopback server stands in for the Worker, so no block is run here and no output compared; the host's
    // own tests compare them (NOT_RUN says where). The dry run, the login, the deploy with a domain and the one without.
    expect(await runs(invites)).toEqual([]);
    take("text");
    expect(await runs(invites)).toEqual([]);
    expect(await runs(invites)).toEqual([]);
    take("text");
    expect(await runs(invites)).toEqual([]);
    take("text");

    // 2. Point the CLI at the server.
    expect(await runs(team)).toEqual([]);

    // 3. Apply a first topology.
    writeFileSync(join(team, "team.yaml"), `${take("yaml").text}\n`);
    const applied = only(await runs(team));
    shows(applied.stdout);
    const ids = [...applied.stdout.matchAll(/^(\S+) (app\/\S+)$/gm)].map(([, id = "", key = ""]) => ({ id, key }));
    const idOf = (key: string): string => {
      const found = ids.find((position) => position.key === key);
      if (found === undefined) throw new Error(`No position ${key}`);
      return found.id;
    };
    for (const [, pageId = "", key = ""] of (blocks[next - 1]?.text ?? "").matchAll(/^(\S+) (app\/\S+)$/gm)) {
      runIds.set(pageId, idOf(key));
    }
    shows(only(await runs(team)).stdout);

    // 4. The session kit.
    const kit = only(await runs(repo));
    shows(kit.stderr + kit.stdout);

    // 5. An invite for each position, each written to its file.
    const issued = await runs(invites);
    expect(issued.length).toBe(3);
    shows(issued[0]?.ran.stderr ?? "");
    const prompt = (file: string): string => {
      const text = files.get(file);
      if (text === undefined) throw new Error(`No ${file} was written`);
      return text;
    };
    shows(prompt("lead-prompt.txt"), "begins");
    const inviteOf = (file: string): string => {
      const invite = /^(pb1\.\S+)$/m.exec(prompt(file))?.[1];
      if (invite === undefined) throw new Error(`${file} holds no invite`);
      return invite;
    };

    // 6. The three sessions join from a shell with none of step 2's variables, sharing one state folder.
    const session = { HOME: join(root, "home") };
    const joins = async (file: string): Promise<Ran> => {
      const joined = await cli(["join", "-"], { env: session, cwd: repo, stdin: inviteOf(file) });
      expect(joined.exit, joined.stderr).toBe(0);
      return joined;
    };
    const lead = idOf("app/lead");
    const workers1 = idOf("app/workers-1");
    const workers2 = idOf("app/workers-2");
    shows((await joins("lead-prompt.txt")).stdout, "begins");
    await joins("workers-1-prompt.txt");
    now += 8 * 1000;
    await joins("workers-2-prompt.txt");
    // The lead and workers-1 arm their listeners; workers-2 has not yet.
    type Listener = {
      readonly stop: AbortController;
      readonly ran: Promise<Ran>;
      readonly printed: () => string;
      readonly ended: () => Ran | undefined;
    };
    const listens = (position: string): Listener => {
      const stop = new AbortController();
      let printed = "";
      let ended: Ran | undefined;
      const ran = cli(["listen", "--position", position], {
        env: session,
        cwd: repo,
        interrupt: stop.signal,
        printing: (text) => {
          printed += text;
        },
      }).then((result) => {
        ended = result;
        return result;
      });
      started.push({ stop, ran });
      return { stop, ran, printed: () => printed, ended: () => ended };
    };
    /** Waits until `done`, failing with a listener's ending if one ends first. */
    const until = async (done: () => boolean, listeners: readonly Listener[]): Promise<void> => {
      while (!done()) {
        for (const listener of listeners) {
          const ended = listener.ended();
          if (ended !== undefined)
            throw new Error(`A listener ended with ${ended.exit} before the test went on: ${ended.stderr}`);
        }
        await setTimeout(10);
      }
    };
    // A mailbox token is its position, generation and end, then its MAC: a position is the token's first part, and an id
    // found elsewhere in the header, such as inside a longer id or the MAC, is not its.
    const heldFor = (position: string): number =>
      holds.filter((authorization) => authorization.startsWith(`Bearer ${position}.`)).length;
    /** What a listener prints next, once it has printed a whole line. */
    const noticeOf = async (listener: Listener, after: number): Promise<string> => {
      await until(() => listener.printed().slice(after).includes("\n"), [listener]);
      return listener.printed().slice(after).split("\n")[0] ?? "";
    };
    const asSession = async (position: string, argv: readonly string[]): Promise<Ran> => {
      const ran = await cli([...argv, "--position", position], { env: session, cwd: repo });
      expect(ran.exit, `${argv.join(" ")}: ${ran.stderr}`).toBe(0);
      return ran;
    };
    // Each listener's own hold, by the position its token names: the lead's asks again every hold, so a count of all
    // holds could rise by two before workers-1 held at all.
    const leadHeld = heldFor(lead);
    const workersHeld = heldFor(workers1);
    const leadListens = listens(lead);
    const workersListens = listens(workers1);
    await until(() => heldFor(lead) > leadHeld && heldFor(workers1) > workersHeld, [leadListens, workersListens]);
    now += 15 * 1000;
    shows(only(await runs(team)).stdout);
    expect(state(stateFolder)).toBe(true);

    // 7. The first message: the owner directs the lead, whose listener prints a notice, and the lead reads it with --ack.
    const leadPrinted = leadListens.printed().length;
    shows(only(await runs(team)).stdout);
    const notice = await noticeOf(leadListens, leadPrinted);
    shows(notice);
    const [delivery = ""] = notice.split(" ");
    shows((await asSession(lead, ["read", delivery, "--ack"])).stdout);
    // The lead tells the owners the work is under way, as the page says; its command is the lead's, which the page does not show.
    await asSession(lead, [
      "send",
      "--to-owners",
      "--kind",
      "inform",
      "--body",
      "Issue 1 is under way: workers-1 has the first half.",
    ]);
    // The inbox's note of the next cursor goes to standard error, which a terminal shows after the list.
    const inbox = only(await runs(team));
    shows(inbox.stdout + inbox.stderr);
    shows(only(await runs(team)).stdout);
    shows(only(await runs(team)).stdout);

    // 8. A session that has no hooks prints its session again. Run while its join's binding claim waits, which no hook
    // took, since the page's session has none, join --again binds nothing and prints the page's second block of the step
    // before the lines of the first but the claim's. It is resumed later than the claim lasts, five minutes, for the
    // first block. The ten minutes are the test's clock, which the CLI reads through Io, so nothing waits.
    const early = await cli(["join", "--again", "--position", workers2], { env: session, cwd: repo });
    expect(early.exit, early.stderr).toBe(0);
    now += 10 * MINUTE;
    const late = only(await runs(repo)).stdout;
    shows(late, "begins");
    const [refusal = "", ...joined] = early.stdout.split("\n\n");
    shows(refusal);
    expect(joined.join("\n\n")).toBe(late.slice(late.indexOf("\n") + 1));
    // A session gone for good: a new invite for workers-1, joined by a new session, which replaces the old one and ends its listener.
    const again = await cli(["issue-code", workers1], { env: owner, cwd: invites });
    expect(again.exit, again.stderr).toBe(0);
    const rejoined = await cli(["join", "-"], {
      env: session,
      cwd: repo,
      stdin: /^(pb1\.\S+)$/m.exec(again.stdout)?.[1] ?? "",
    });
    expect(rejoined.exit, rejoined.stderr).toBe(0);
    shows(rejoined.stdout, "line");
    const replaced = await workersListens.ran;
    expect([replaced.exit, replaced.stderr]).toEqual([3, expect.stringContaining("session_replaced")]);
    // Mail nobody reads: none yet, then a message to workers-2, which has never listened, once it has waited seventeen minutes.
    const none = await cli(["positions", "--as-person", "--waiting"], { env: owner, cwd: team });
    expect(none.exit, none.stderr).toBe(0);
    const waits = await cli(
      ["send", "--as-person", "--to", workers2, "--body", "Please pick up the second half of issue 1."],
      { env: owner, cwd: team },
    );
    expect(waits.exit, waits.stderr).toBe(0);
    now += 17 * MINUTE;
    shows(only(await runs(team)).stdout);
    // The page shows the empty list after the one that lists, as its words come after.
    shows(none.stdout);

    leadListens.stop.abort();
    expect((await leadListens.ran).exit).toBe(0);
    expect(blocks.slice(next)).toEqual([]);
    // An entry no line matches any more gives a reason for nothing: take it out.
    expect(NOT_RUN.map((each) => each.starts).filter((starts) => !skippedLines.has(starts))).toEqual([]);
    expect(PINNED_PRINTS.map((each) => each.pinned).filter((pinned) => !pinnedUsed.has(pinned))).toEqual([]);
  });
});
