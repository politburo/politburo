import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { isReleaseVersion } from "../../src/release-version/release-version.ts";
import { compareReleaseVersions } from "./release-order.ts";

// The host package's `deploy` command (#375, step 4): it deploys the Worker
// this package carries, with Wrangler, and keeps what a later run needs to
// upgrade it in a folder of the deployment's own, outside any repository.
// The order of a first deploy is the proposal's (issue #375): the file is
// written first, so a run that fails anywhere after it leaves something a
// second run reads; the Worker is deployed; then each secret that is not
// already set is set, the deployment secret before the owner token, whose
// file is written before the token is set, so a token the Worker holds is
// never one nobody kept.

/** The settings a deployment keeps between runs. It holds no secret. */
type Kept = {
  readonly name: string;
  readonly ownerPersonId: string;
  readonly holdLimitMs?: number;
  readonly domain?: string;
  readonly webDomain?: string;
  readonly observability: Readonly<Record<string, unknown>>;
  /** The address the Worker answers at, once a deploy has said it. */
  readonly address?: string;
  /** The version this command last deployed. */
  readonly version?: string;
  /** The owner token's file, when it was given with --owner-token-file, so a later run reads the same one. */
  readonly ownerTokenFile?: string;
};

/** Wrangler's exit code, its two streams together as it wrote them, and its standard output alone, which holds what a command asked to print as JSON. */
export type WranglerRun = { readonly code: number; readonly out: string; readonly stdout: string };

/** What the command reaches beyond its own code, so a test gives each its own. */
export type DeployIo = {
  readonly args: readonly string[];
  /** The folder deployments are kept under: `<config home>/politburo`. */
  readonly home: string;
  /** The package's folder, which holds `dist`. */
  readonly packageFolder: string;
  readonly version: string;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /**
   * Runs Wrangler with `args` in the folder `cwd`, with `input` on its standard input, and shows its output
   * as it comes only when `show` is true. Wrangler reads a configuration and `.env` files from the folder it
   * runs in, so every call runs in a folder of the deployment's own and names its settings with `--config`,
   * never the folder the command was started in.
   */
  readonly wrangler: (
    args: readonly string[],
    run: { readonly cwd: string; readonly input?: string; readonly show: boolean },
  ) => Promise<WranglerRun>;
  readonly fetch: (
    url: string,
    init: {
      readonly redirect: "manual";
      readonly headers: Readonly<Record<string, string>>;
      readonly signal: AbortSignal;
    },
  ) => Promise<Response>;
  readonly randomBytes: (count: number) => Uint8Array;
};

const OPTIONS = {
  name: { type: "string" },
  domain: { type: "string" },
  "web-domain": { type: "string" },
  "owner-person-id": { type: "string" },
  "hold-limit-ms": { type: "string" },
  "owner-token-file": { type: "string" },
  "tell-webhook-file": { type: "string" },
  "dry-run": { type: "boolean" },
  older: { type: "boolean" },
  "take-over": { type: "boolean" },
  "show-wrangler": { type: "boolean" },
  help: { type: "boolean" },
} as const;

/**
 * A line of help for each option, typed over the options parsed, so an option added without its line does
 * not compile, and the usage line and the help both follow from this table.
 */
const HELP: { readonly [Option in keyof typeof OPTIONS]: { readonly value?: string; readonly line: string } } = {
  name: { value: "<worker>", line: "The Worker's name in your account: lowercase letters, digits and hyphens." },
  domain: {
    value: "<host>",
    line: "Serve it on a domain of your own, a zone in the same account, not the account's workers.dev address.",
  },
  "web-domain": { value: "<host>", line: "Serve browser pages on a separate domain in the same account." },
  "owner-person-id": {
    value: "<id>",
    line: "The person id the owner token stands for: owner, unless you give another.",
  },
  "hold-limit-ms": { value: "<ms>", line: "How long a receive is held, from 1000 to 300000 milliseconds." },
  "owner-token-file": {
    value: "<path>",
    line: "Keep the owner token in this file, or take one kept there, instead of beside the settings.",
  },
  "tell-webhook-file": {
    value: "<path>",
    line: "Set TELL_WEBHOOK_URL from this file, a chat webhook's https: address, to tell a person of mail nobody asks for and of sends refused at a limit.",
  },
  "dry-run": { line: "Build the Worker without deploying it. Needs no account, and keeps nothing." },
  older: { line: "Deploy a version older than the one last deployed." },
  "take-over": { line: "Deploy over a Worker of that name that this machine keeps nothing of." },
  "show-wrangler": { line: "Show Wrangler's own output as it runs, not only a failed step's output and the warnings." },
  help: { line: "Print this help." },
};

const USAGE = `usage: deploy --name <worker> ${Object.entries(HELP)
  .filter(([option]) => option !== "name")
  .map(([option, { value }]) => `[--${option}${value === undefined ? "" : ` ${value}`}]`)
  .join(" ")}`;

/** The help `--help` prints: the usage line, what the command does, and each option with its line. */
function helpText(): string {
  const named = Object.entries(HELP).map(
    ([option, { value, line }]) => [`--${option}${value === undefined ? "" : ` ${value}`}`, line] as const,
  );
  const width = Math.max(...named.map(([option]) => option.length));
  return [
    USAGE,
    "",
    "Deploys the Worker this package holds to your Cloudflare account, with Wrangler, and keeps its settings",
    "in politburo/<worker> under $XDG_CONFIG_HOME when that is an absolute path, and under ~/.config otherwise.",
    "",
    ...named.map(([option, line]) => `  ${option.padEnd(width)}  ${line}`),
  ].join("\n");
}

const REDACTION_NOTICE = "Added redact_query_string: true to protect one-use browser sign-in links.";

/** Invocation logs off, as the example deployment's file explains: the platform's record of each call would keep its URL and headers. */
const OBSERVABILITY = { enabled: true, logs: { enabled: true, invocation_logs: false } } as const;

/** A Worker's name as the platform takes it: lowercase letters, digits and hyphens, neither first nor last a hyphen. */
const WORKER_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** A host name of a zone, with no scheme, port or path. */
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
/** An owner token as the Worker takes one: 32 visible ASCII characters or more. */
const OWNER_TOKEN = /^[\x21-\x7e]{32,}$/;
/** A person id as the core takes one. */
const PERSON_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** A webhook's address as the command sets one: visible ASCII, and a URL whose scheme is `https:`, which the Worker also checks before each telling. */
const WEBHOOK = /^[\x21-\x7e]+$/;
/** An address the Worker answers at, as a deploy keeps one: `https://` and a host, nothing after. */
const ADDRESS = /^https:\/\/[a-z0-9.-]+$/;
/** The bounds the Worker takes for its hold limit, `HOLD_LIMIT_MIN` and `HOLD_LIMIT_MAX` in the host's source. */
const HOLD_LIMIT = { min: 1000, max: 300_000 } as const;

/** What exists of a deployment, for the line that says what a failed run left. */
type Progress = {
  readonly file: boolean;
  /** Whether a Worker of that name exists, and whether it runs what this run deployed. */
  readonly worker: "absent" | "earlier" | "deployed";
  readonly deploymentSecret: boolean;
  readonly ownerToken: boolean;
  /**
   * Whether the address given with --tell-webhook-file is set, or none was given. `earlier` is an address set
   * before that this run has not yet replaced, which the Worker goes on using.
   */
  readonly tellWebhook: "not_given" | "unset" | "earlier" | "set";
};

/** How long the command waits for the Worker to say which version it runs. */
export const VERSION_WAIT_MS = 10_000;

/** Runs the command and returns its exit code: 0 done, 1 refused or failed, 2 a usage error. */
export async function deploy(io: DeployIo): Promise<number> {
  const parsed = parse(io.args);
  if (parsed.kind === "usage_error") {
    io.err(parsed.message);
    io.err(USAGE);
    return 2;
  }
  if (parsed.kind === "help") {
    io.out(helpText());
    return 0;
  }
  return deployWith({ io, parsed });
}

async function deployWith({ io, parsed }: { readonly io: DeployIo; readonly parsed: Options }): Promise<number> {
  // Wrangler's own output is shown as it runs only when asked for; otherwise it is kept, and printed for a
  // step that fails, with only its warnings printed for a step that works, so a run that works says its own
  // few lines and what Wrangler warned of.
  const shown = parsed.showWrangler;
  const { name } = parsed;
  const folder = join(io.home, name);
  const keptPath = join(folder, "deployment.json");
  const before = readKept(keptPath, name);
  if (typeof before === "string") {
    io.err(before);
    return 1;
  }
  const redaction = before?.observability.redact_query_string;
  if (redaction !== undefined && redaction !== true) {
    io.err(
      `Browser sign-in has a one-use query value. Set observability.redact_query_string to true in ${keptPath} or remove the setting.`,
    );
    return 1;
  }
  const ownerTokenFile = parsed.ownerTokenFile === undefined ? before?.ownerTokenFile : resolve(parsed.ownerTokenFile);
  const tokenPath = ownerTokenFile ?? join(folder, "owner-token");
  // The owner token itself, pasted where the path goes, would be the name of a file made to hold a new token,
  // and every later line and the settings would print and keep it. So a file given that does not exist, and
  // whose last part reads as an owner token, is refused before anything is done, and named by its start and
  // length alone; a new file is named and kept as any other. The name is trimmed first, since a token copied
  // with a space after it and quoted is still a token. A token that holds a slash has a last part too short
  // to read as one, so the refusals of a file given in no folder that exists name it the same way below.
  if (parsed.ownerTokenFile !== undefined && !existsSync(tokenPath) && OWNER_TOKEN.test(basename(tokenPath).trim())) {
    io.err(
      `${sentence(givenFileNamed("--owner-token-file", parsed.ownerTokenFile))} does not exist, and its name reads as an owner token, not a path. Give the path of the file to keep the token in, with a name shorter than 32 characters.`,
    );
    return 1;
  }
  const domain = parsed.domain ?? before?.domain;
  const webDomain = parsed.webDomain ?? before?.webDomain;
  if (
    webDomain !== undefined &&
    (webDomain === domain || (domain === undefined && before?.address === `https://${webDomain}`))
  ) {
    io.err("Choose a --web-domain different from the API address.");
    return 1;
  }
  const holdLimitMs = parsed.holdLimitMs ?? before?.holdLimitMs;
  // The address is kept only once a deploy to it has worked: a later run sends the owner token there, and a
  // domain whose deploy failed serves no deployment. Until then the address an earlier deploy recorded stays.
  const address = before?.address;
  const intended = domain === undefined ? before?.address : `https://${domain}`;
  const kept: Kept = {
    name,
    ownerPersonId: parsed.ownerPersonId ?? before?.ownerPersonId ?? "owner",
    ...(holdLimitMs === undefined ? {} : { holdLimitMs }),
    ...(domain === undefined ? {} : { domain }),
    ...(webDomain === undefined ? {} : { webDomain }),
    observability: { ...(before?.observability ?? OBSERVABILITY), redact_query_string: true },
    ...(address === undefined ? {} : { address }),
    ...(before?.version === undefined ? {} : { version: before.version }),
    // Kept, as the address is, only once the deploy has worked: a later run reads the token there and sends it.
    ...(before?.ownerTokenFile === undefined ? {} : { ownerTokenFile: before.ownerTokenFile }),
  };

  if (parsed.dryRun) return dryRun({ io, kept, shown, redactionAdded: redaction === undefined });

  // The token's file is read or written only once the Worker is deployed, so a file that cannot be is
  // refused here, before anything is, and not as a fault after the deploy. The deployment's own folder
  // is made before the token is written, so only a file given elsewhere needs a folder already there.
  const tokenFileNamed =
    parsed.ownerTokenFile === undefined ? tokenPath : givenFileNamed("--owner-token-file", parsed.ownerTokenFile);
  const tokenRefusal = existsSync(tokenPath)
    ? !statSync(tokenPath).isFile()
      ? `${tokenPath} is not a file, so it holds no owner token.`
      : OWNER_TOKEN.test(readFileSync(tokenPath, "utf8").trim())
        ? undefined
        : `${tokenPath} does not hold an owner token of 32 visible characters or more.`
    : dirname(tokenPath) === folder
      ? undefined
      : !existsSync(dirname(tokenPath))
        ? `${sentence(tokenFileNamed)} is in no folder that exists, so the owner token could not be kept there.`
        : statSync(dirname(tokenPath)).isDirectory()
          ? undefined
          : parsed.ownerTokenFile === undefined
            ? `${dirname(tokenPath)} is not a folder, so the owner token could not be kept in it.`
            : `${sentence(tokenFileNamed)} is under a file, not a folder, so the owner token could not be kept there.`;
  if (tokenRefusal !== undefined) {
    io.err(tokenRefusal);
    return 1;
  }
  // Read now, so a file that holds no address is refused before anything is deployed. The address is a
  // credential: it goes to Wrangler on standard input alone, and neither it nor the file's path is kept.
  const webhook = parsed.tellWebhookFile === undefined ? undefined : readWebhook(parsed.tellWebhookFile);
  if (webhook?.kind === "refused") {
    io.err(webhook.message);
    return 1;
  }

  if (before?.version !== undefined && compareReleaseVersions(io.version, before.version) < 0 && !parsed.older) {
    io.err(
      `This package is ${io.version}, older than ${before.version}, the version last deployed from ${keptPath}. A release that added a schema step, a new version of an event or a Durable Object migration cannot be undone by an earlier one: give --older only to deploy it all the same.`,
    );
    return 1;
  }

  // From the list of secrets to the last secret written, one run at a time: two first runs that overlap would
  // both find DEPLOYMENT_SECRET absent, and the later would replace a secret the other had already put to use,
  // so every credential issued under it would stop checking. A lock on this machine cannot see another's, so
  // the readme says two machines must not deploy one deployment at once.
  const lock = takeLock({ folder, name });
  if (lock.kind === "held") {
    io.err(lock.message);
    return 1;
  }
  try {
    // Wrangler takes seconds to start and to ask the platform, and from npx the run comes after minutes of
    // fetching on a slow line, so the command says what it is doing before its first call (#442).
    io.out(
      `Deploying @politburo/host-cloudflare ${io.version} as ${name}: Wrangler is asked for the Worker's secrets first.`,
    );
    const secrets = await listSecrets({ io, kept, shown });
    if (secrets.kind === "failed") {
      io.err(`Wrangler could not list the Worker's secrets, so whether a Worker named ${name} exists is unknown:`);
      if (!shown) io.err(secrets.out);
      return 1;
    }
    if (before === undefined && secrets.kind === "listed" && !parsed.takeOver) {
      io.err(
        `A Worker named ${name} already exists in the account, and ${keptPath} keeps no deployment of it. Give --take-over to deploy this package over it, keeping whichever of its two secrets are already set.`,
      );
      return 1;
    }
    // A Worker this home deployed before and that the account no longer holds was deleted, or the credential
    // reaches another account: either way a new one is made, so the person is told, not left to find out. The
    // kept file is written before the first deploy, so only its version, kept once a deploy worked, says one did.
    const gone = before?.version !== undefined && secrets.kind === "no_worker";
    if (gone) {
      io.out(
        `A Worker named ${name} was deployed from this home before, as ${keptPath} records, and is not on the account this login reaches, so a new one is made. It starts with no workspaces and a new DEPLOYMENT_SECRET, so no session of the one before can use it.`,
      );
    }
    // The address kept for a Worker made again may be another account's workers.dev address, so it is not kept
    // through this run's first write unless it is the domain's own: a deploy that fails after Wrangler made the
    // Worker would otherwise leave it for the next run, which finds the Worker listed and asks it, with the
    // owner token, or sends the person there.
    const { address: _earlier, ...unplaced } = kept;
    const keeping: Kept = gone && (domain === undefined || kept.address !== intended) ? unplaced : kept;
    const set = secrets.kind === "listed" ? secrets.names : new Set<string>();

    // Asked only at the address an earlier deploy from this machine recorded, never at one just given, which may
    // be a mistyped domain or one the Worker does not yet serve: the owner token goes with the question. So a
    // Worker taken over is not asked, and a Worker that does not exist has no version to ask and is sent no token.
    if (secrets.kind === "listed" && before?.address !== undefined && existsSync(tokenPath)) {
      // The root on a split deployment redirects to the web address. Ask an API path instead.
      const deployed = await deployedVersion({
        io,
        address: before.webDomain === undefined ? before.address : `${before.address}/d`,
        tokenPath,
      });
      if (deployed !== undefined && compareReleaseVersions(io.version, deployed) < 0 && !parsed.older) {
        io.err(
          `This package is ${io.version}, older than ${deployed}, the version the Worker says it runs. Give --older only to deploy it all the same.`,
        );
        return 1;
      }
    }

    let progress: Progress = {
      // A later run's file is kept from the start: its write goes beside it, so a write that fails leaves it whole.
      file: before !== undefined,
      worker: secrets.kind === "listed" ? "earlier" : "absent",
      deploymentSecret: set.has("DEPLOYMENT_SECRET"),
      ownerToken: set.has("OWNER_TOKEN"),
      tellWebhook: webhook === undefined ? "not_given" : set.has("TELL_WEBHOOK_URL") ? "earlier" : "unset",
    };
    const fail = (what: string, detail: string): number => {
      io.err(what);
      if (!shown && detail !== "") io.err(detail);
      io.err(leftBehind({ progress, keptPath, tokenPath }));
      return 1;
    };

    if (kept.domain === undefined && before === undefined) {
      io.out(
        `Deploying to the account's workers.dev address. Moving the deployment to another address later means every session reports in again; give --domain to serve it on a domain of your own from the start.`,
      );
    }
    // Made before anything is kept, so a run that cannot make it ends with nothing changed.
    const scratch = mkdtempSync(join(tmpdir(), "politburo-deploy-"));
    // A fault from here on, such as Wrangler that cannot be started, still says what exists before it ends the run.
    try {
      // Each step runs in a folder that holds nothing, as the list does, since Wrangler loads a `.env` from the
      // folder it runs in, and one beside the deployment setting CLOUDFLARE_ENV would send the code to another
      // Worker than the secrets. The folder is named after the Worker, since Wrangler names an account's first
      // workers.dev subdomain after the folder it runs in, and that name is the whole account's.
      const empty = join(scratch, name);
      mkdirSync(empty);
      writeKept({ folder, path: keptPath, kept: keeping });
      progress = { ...progress, file: true };
      const config = writeConfig({ io, folder, kept: keeping });
      if (redaction === undefined) io.out(REDACTION_NOTICE);
      const inFolder = { cwd: empty, show: shown };
      const deployed = await io.wrangler(["deploy", "--config", config], inFolder);
      if (deployed.code !== 0) return fail("Wrangler did not deploy the Worker:", deployed.out);
      passOnWarnings({ io, shown, step: "deploying the Worker", run: deployed });
      progress = { ...progress, worker: "deployed" };
      // A Worker made again may be in another account, whose workers.dev address differs from the one kept, so
      // its address is read from this deploy; a domain given or kept is the Worker's wherever it is.
      const at = (gone && domain === undefined ? undefined : intended) ?? workersDevAddress(deployed.out);
      writeKept({
        folder,
        path: keptPath,
        kept: {
          ...keeping,
          ...(at === undefined ? {} : { address: at }),
          version: io.version,
          // A file given that holds nothing while the token is already set is a slip, such as a mistyped
          // path: the file kept before, which may hold the token, stays kept.
          ...(ownerTokenFile === undefined || (progress.ownerToken && !existsSync(tokenPath))
            ? before?.ownerTokenFile === undefined
              ? {}
              : { ownerTokenFile: before.ownerTokenFile }
            : { ownerTokenFile }),
        },
      });

      if (!progress.deploymentSecret) {
        // 32 random bytes as hex, set from standard input, so the value is never in a file, an argument or the output.
        const secret = Buffer.from(io.randomBytes(32)).toString("hex");
        const put = await io.wrangler(["secret", "put", "DEPLOYMENT_SECRET", "--name", name, "--config", config], {
          ...inFolder,
          input: secret,
        });
        if (put.code !== 0) return fail("Wrangler did not set DEPLOYMENT_SECRET:", put.out);
        passOnWarnings({ io, shown, step: "setting DEPLOYMENT_SECRET", run: put });
        progress = { ...progress, deploymentSecret: true };
      }
      if (!progress.ownerToken) {
        const token = keptToken(io, tokenPath);
        const put = await io.wrangler(["secret", "put", "OWNER_TOKEN", "--name", name, "--config", config], {
          ...inFolder,
          input: token,
        });
        if (put.code !== 0) return fail("Wrangler did not set OWNER_TOKEN:", put.out);
        passOnWarnings({ io, shown, step: "setting OWNER_TOKEN", run: put });
        progress = { ...progress, ownerToken: true };
      } else if (!existsSync(tokenPath)) {
        io.out(
          `OWNER_TOKEN was already set, and ${tokenPath} holds no copy of it: keep the token where you kept it, or give --owner-token-file the file that holds it.`,
        );
      }
      if (webhook !== undefined) {
        // Set on every run that gives it, so a later run with another file replaces the address.
        const put = await io.wrangler(["secret", "put", "TELL_WEBHOOK_URL", "--name", name, "--config", config], {
          ...inFolder,
          input: webhook.address,
        });
        if (put.code !== 0) return fail("Wrangler did not set TELL_WEBHOOK_URL:", put.out);
        passOnWarnings({ io, shown, step: "setting TELL_WEBHOOK_URL", run: put });
        progress = { ...progress, tellWebhook: "set" };
      }

      // The token's file is named only when it holds the token: a token set before and kept elsewhere is not in it.
      const tokenKept = existsSync(tokenPath);
      io.out(`Deployed @politburo/host-cloudflare ${io.version} as ${name}${at === undefined ? "." : `, at ${at}.`}`);
      io.out(`Its settings are kept in ${keptPath}${tokenKept ? `, and the owner token in ${tokenPath}` : ""}.`);
      io.out(
        `Next, apply a topology with @politburo/cli, with POLITBURO_URL=${at ?? "<the Worker's address>"} and POLITBURO_OWNER_TOKEN holding ${tokenKept ? "the token in that file" : "the owner token"}.`,
      );
      io.out(
        webhook !== undefined
          ? "TELL_WEBHOOK_URL is set to the address in the file given with --tell-webhook-file, so a person is told in its chat channel of mail that waits with no session asking for it and of sends refused at a limit."
          : set.has("TELL_WEBHOOK_URL")
            ? "A person is told in a chat channel through the TELL_WEBHOOK_URL set before; --tell-webhook-file <path> replaces it."
            : "A person can be told in a chat channel of mail that waits with no session asking for it, and of sends refused at a limit: run again with --tell-webhook-file <path>, a file holding the channel's webhook address.",
      );
      return 0;
    } catch (error) {
      io.err(leftBehind({ progress, keptPath, tokenPath }));
      throw error;
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  } finally {
    lock.release();
  }
}

/** Who the lock says holds it, read and never checked: whether that process still runs is for the person to judge. */
function lockHolder(path: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return "though the lock records no process";
  }
  return typeof parsed === "object" &&
    parsed !== null &&
    "pid" in parsed &&
    typeof parsed.pid === "number" &&
    Number.isSafeInteger(parsed.pid) &&
    parsed.pid > 0
    ? `as process ${parsed.pid}, which the lock records`
    : "though the lock records no process";
}

/** The lock a deploy holds in the deployment's folder, made with an exclusive create, so a second run never waits on it. */
type Lock =
  | { readonly kind: "taken"; readonly release: () => void }
  | { readonly kind: "held"; readonly message: string };

function takeLock({ folder, name }: { readonly folder: string; readonly name: string }): Lock {
  const made = !existsSync(folder);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o700);
  const path = join(folder, "deploy.lock");
  try {
    writeFileSync(path, `${JSON.stringify({ pid: process.pid })}\n`, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      return {
        kind: "held",
        message: `A deploy of ${name} holds the lock ${path}. Either another deploy of it is running from this machine, ${lockHolder(path)}, or one was cut off, as Ctrl-C or a killed run leaves the lock. Run again once a running deploy has ended; if none is running, remove ${path} and run again.`,
      };
    }
    throw error;
  }
  return {
    kind: "taken",
    release: () => {
      rmSync(path, { force: true });
      // A folder this run made and left empty, as a refusal before anything was kept leaves it, goes too.
      if (made && readdirSync(folder).length === 0) rmdirSync(folder);
    },
  };
}

async function dryRun({
  redactionAdded,
  io,
  kept,
  shown,
}: {
  readonly io: DeployIo;
  readonly kept: Kept;
  readonly shown: boolean;
  readonly redactionAdded: boolean;
}): Promise<number> {
  // Nothing is kept: the settings go to a folder of their own, removed after.
  const scratch = mkdtempSync(join(tmpdir(), "politburo-deploy-"));
  try {
    const config = writeConfig({ io, folder: scratch, kept });
    // Said before Wrangler starts, which takes seconds, as a deploy says its first line (#442).
    io.out(`Building @politburo/host-cloudflare ${io.version} as ${kept.name} with Wrangler, without deploying it.`);
    if (redactionAdded) io.out(REDACTION_NOTICE);
    const built = await io.wrangler(["deploy", "--dry-run", "--config", config], { cwd: scratch, show: shown });
    if (built.code !== 0) {
      io.err("Wrangler did not build the Worker:");
      if (!shown) io.err(built.out);
      return 1;
    }
    passOnWarnings({ io, shown, step: "building the Worker", run: built });
    io.out(`Built @politburo/host-cloudflare ${io.version} as ${kept.name}, without deploying it.`);
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

type Options = {
  readonly name: string;
  readonly domain?: string;
  readonly webDomain?: string;
  readonly ownerPersonId?: string;
  readonly holdLimitMs?: number;
  readonly ownerTokenFile?: string;
  readonly tellWebhookFile?: string;
  readonly dryRun: boolean;
  readonly older: boolean;
  readonly takeOver: boolean;
  readonly showWrangler: boolean;
};

type Parsed =
  | ({ readonly kind: "options" } & Options)
  | { readonly kind: "help" }
  | { readonly kind: "usage_error"; readonly message: string };

function parse(args: readonly string[]): Parsed {
  const refused = (message: string): Parsed => ({ kind: "usage_error", message });
  // A newcomer's first try: `--help` alone, as well as `deploy --help`.
  if (args.length === 1 && args[0] === "--help") return { kind: "help" };
  if (args[0] !== "deploy") return refused("The one command is deploy.");
  let values: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; args: string[] }>>["values"];
  try {
    ({ values } = parseArgs({ args: args.slice(1), options: OPTIONS, strict: true, allowPositionals: false }));
  } catch {
    // parseArgs repeats what it was given, which may be a token pasted in the wrong place.
    return refused("The command line is not one deploy reads.");
  }
  if (values.help === true) return { kind: "help" };
  const { name, domain } = values;
  const webDomain = values["web-domain"];
  if (webDomain !== undefined && !DOMAIN.test(webDomain)) return refused("--web-domain is not a host name.");
  const person = values["owner-person-id"];
  const hold = values["hold-limit-ms"];
  const tokenFile = values["owner-token-file"];
  const webhookFile = values["tell-webhook-file"];
  if (name === undefined) return refused("Give --name, the Worker's name.");
  if (!WORKER_NAME.test(name))
    return refused("--name is not a Worker's name: lowercase letters, digits and hyphens, at most 63.");
  if (domain !== undefined && !DOMAIN.test(domain))
    return refused("--domain is not a host name, such as politburo.example.org.");
  if (person !== undefined && !PERSON_ID.test(person)) return refused("--owner-person-id is not a person id.");
  const holdLimitMs = hold === undefined ? undefined : /^\d+$/.test(hold) ? Number(hold) : Number.NaN;
  if (holdLimitMs !== undefined && !(holdLimitMs >= HOLD_LIMIT.min && holdLimitMs <= HOLD_LIMIT.max)) {
    return refused("--hold-limit-ms is a number of milliseconds from 1000 to 300000.");
  }
  if (values.older === true && values["dry-run"] === true) return refused("--older deploys; --dry-run does not.");
  if (webhookFile !== undefined && values["dry-run"] === true)
    return refused("--tell-webhook-file sets a secret; --dry-run sets none.");
  return {
    kind: "options",
    name,
    ...(domain === undefined ? {} : { domain }),
    ...(webDomain === undefined ? {} : { webDomain }),
    ...(person === undefined ? {} : { ownerPersonId: person }),
    ...(holdLimitMs === undefined ? {} : { holdLimitMs }),
    ...(tokenFile === undefined ? {} : { ownerTokenFile: tokenFile }),
    ...(webhookFile === undefined ? {} : { tellWebhookFile: webhookFile }),
    dryRun: values["dry-run"] === true,
    older: values.older === true,
    takeOver: values["take-over"] === true,
    showWrangler: values["show-wrangler"] === true,
  };
}

type Webhook =
  | { readonly kind: "address"; readonly address: string }
  | { readonly kind: "refused"; readonly message: string };

/**
 * A file given with `option`, as a line names it: its first eight characters, when they are visible ASCII,
 * and its length, never whole, since what the person has in hand, a webhook's address or an owner token, may
 * be pasted where the path goes. Made to be read mid-sentence; `sentence` begins one with it.
 */
function givenFileNamed(option: "--tell-webhook-file" | "--owner-token-file", given: string): string {
  const start = given.slice(0, 8);
  return `the file given with ${option} (${/^[\x21-\x7e]+$/.test(start) ? `starting ${start}, ` : ""}${given.length} characters)`;
}

function sentence(text: string): string {
  return `${text.slice(0, 1).toUpperCase()}${text.slice(1)}`;
}

/**
 * The webhook's address held in the file `given` names, trimmed. A refusal names neither the file whole nor
 * what it holds, which may be a credential put in the wrong file or an address cut short.
 */
function readWebhook(given: string): Webhook {
  const path = resolve(given);
  const named = sentence(givenFileNamed("--tell-webhook-file", given));
  if (!existsSync(path))
    return { kind: "refused", message: `${named} does not exist, so it holds no webhook address.` };
  if (!statSync(path).isFile())
    return { kind: "refused", message: `${named} is not a file, so it holds no webhook address.` };
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "EACCES" || error.code === "EPERM"))
      return { kind: "refused", message: `${named} cannot be read by this user, so its address cannot be set.` };
    throw error;
  }
  const address = text.trim();
  return WEBHOOK.test(address) && URL.canParse(address) && new URL(address).protocol === "https:"
    ? { kind: "address", address }
    : {
        kind: "refused",
        message: `${named} does not hold a webhook address: one line, an https: address and nothing else.`,
      };
}

/**
 * Wrangler's warnings from a step that worked, printed unless its output was shown as it ran. A deploy over a
 * Worker last changed in the dashboard warns that it overrides those edits and goes on, which matters most with
 * --take-over; a quiet run would otherwise lose it. Only the warnings are printed, not the step's whole output.
 */
function passOnWarnings({
  io,
  shown,
  step,
  run,
}: {
  readonly io: DeployIo;
  readonly shown: boolean;
  readonly step: string;
  readonly run: WranglerRun;
}): void {
  const warnings = wranglerWarnings(run.out);
  if (shown || warnings.length === 0) return;
  io.err(`Wrangler warned while ${step}:`);
  io.err(warnings.join("\n\n"));
}

/** What Wrangler says at every start where a proxy is set, which tells nothing of the step. */
const PROXY_WARNING = "Proxy environment variables detected.";

/**
 * Each warning in Wrangler's `out`: a line holding `[WARNING]` and the indented or empty lines after it, with
 * its colour codes taken out. Wrangler colours them even into a pipe, with codes inside the brackets, so the
 * marker is found only once they are out. Its warning that a proxy is set is left out.
 */
function wranglerWarnings(out: string): readonly string[] {
  const lines = stripVTControlCharacters(out).split("\n");
  const warnings: string[] = [];
  let at = 0;
  while (at < lines.length) {
    if (!(lines[at] ?? "").includes("[WARNING]")) {
      at += 1;
      continue;
    }
    let end = at + 1;
    while (end < lines.length && /^(\s|$)/.test(lines[end] ?? "x")) end += 1;
    const warning = lines.slice(at, end).join("\n").trimEnd();
    if (!warning.includes(PROXY_WARNING)) warnings.push(warning);
    at = end;
  }
  return warnings;
}

/**
 * The deployment kept at `path`, held to what the options would take, so a file edited by hand into
 * something `deploy` would have refused is refused too, before Wrangler is called.
 */
function readKept(path: string, name: string): Kept | undefined | string {
  if (!existsSync(path)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return `${path} is not JSON: put it right, or move it away to deploy afresh.`;
  }
  const refused = `${path} is not a deployment's file: put it right, or move it away to deploy afresh.`;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return refused;
  const record: Readonly<Record<string, unknown>> = Object.fromEntries(Object.entries(parsed));
  const {
    ownerPersonId,
    holdLimitMs,
    domain,
    webDomain,
    observability = { enabled: false },
    address,
    version,
    ownerTokenFile,
  } = record;
  const absent = (value: unknown, test: (value: string) => boolean) =>
    value === undefined || (typeof value === "string" && test(value));
  if (
    record.name !== name ||
    typeof ownerPersonId !== "string" ||
    !PERSON_ID.test(ownerPersonId) ||
    !(
      holdLimitMs === undefined ||
      (Number.isInteger(holdLimitMs) &&
        typeof holdLimitMs === "number" &&
        holdLimitMs >= HOLD_LIMIT.min &&
        holdLimitMs <= HOLD_LIMIT.max)
    ) ||
    !absent(webDomain, (value) => DOMAIN.test(value)) ||
    !absent(domain, (value) => DOMAIN.test(value)) ||
    !absent(address, (value) => ADDRESS.test(value)) ||
    !absent(version, isReleaseVersion) ||
    !absent(ownerTokenFile, isAbsolute) ||
    typeof observability !== "object" ||
    observability === null ||
    Array.isArray(observability)
  ) {
    return refused;
  }
  return {
    name,
    ownerPersonId,
    ...(typeof holdLimitMs === "number" ? { holdLimitMs } : {}),
    ...(typeof webDomain === "string" ? { webDomain } : {}),
    ...(typeof domain === "string" ? { domain } : {}),
    observability: Object.fromEntries(Object.entries(observability)),
    ...(typeof address === "string" ? { address } : {}),
    ...(typeof version === "string" ? { version } : {}),
    ...(typeof ownerTokenFile === "string" ? { ownerTokenFile } : {}),
  };
}

function writeKept({
  folder,
  path,
  kept,
}: {
  readonly folder: string;
  readonly path: string;
  readonly kept: Kept;
}): void {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o700);
  // Written beside and renamed over, so a run cut off midway leaves the last whole file.
  const next = `${path}.next`;
  writeFileSync(next, `${JSON.stringify(kept, null, 2)}\n`, { mode: 0o600 });
  chmodSync(next, 0o600);
  renameSync(next, path);
}

/** Writes Wrangler's settings for `kept` into `folder` and returns the file's path. They follow from the package and the kept file, so each run writes them again. */
function writeConfig({
  io,
  folder,
  kept,
}: {
  readonly io: DeployIo;
  readonly folder: string;
  readonly kept: Kept;
}): string {
  const settings: unknown = JSON.parse(readFileSync(join(io.packageFolder, "dist", "worker-settings.json"), "utf8"));
  if (typeof settings !== "object" || settings === null || Array.isArray(settings))
    throw new Error("dist/worker-settings.json is not an object");
  const own: Readonly<Record<string, unknown>> = Object.fromEntries(Object.entries(settings));
  const vars = typeof own.vars === "object" && own.vars !== null ? own.vars : {};
  const routes = [kept.domain, kept.webDomain].flatMap((pattern) =>
    pattern === undefined ? [] : [{ pattern, custom_domain: true }],
  );
  const config = {
    ...own,
    name: kept.name,
    main: join(io.packageFolder, "dist", "worker.js"),
    // The Worker is the one module the build made: Wrangler bundles nothing more, and attaches nothing beside
    // it, where it would otherwise take the licence notices and the command itself for modules.
    no_bundle: true,
    find_additional_modules: false,
    vars: {
      ...vars,
      OWNER_PERSON_ID: kept.ownerPersonId,
      ...(kept.webDomain === undefined ? {} : { WEB_ORIGIN: `https://${kept.webDomain}` }),
      ...(kept.holdLimitMs === undefined ? {} : { RECEIVE_HOLD_LIMIT_MS: String(kept.holdLimitMs) }),
    },
    observability: kept.observability,
    workers_dev: kept.domain === undefined,
    ...(routes.length === 0 ? {} : { routes }),
  };
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, "wrangler.json");
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  return path;
}

/**
 * Whether Wrangler's output says the account has no Worker named `name`. The pinned Wrangler answers a secret
 * list for a Worker the platform lacks with `✘ [ERROR] Worker "<name>" not found.` on a line of its own, coloured
 * even into a pipe, and with no number in it; the test of the command runs that Wrangler against a local server
 * to show it. Only that line for this name counts: another Worker's not-found, or any other refusal, such as an
 * account the credential cannot read, is a failure, since deploying on it would make a Worker no one asked for.
 */
function isNoWorker(out: string, name: string): boolean {
  const said = `✘ [ERROR] Worker "${name}" not found.`;
  return stripVTControlCharacters(out)
    .split("\n")
    .some((line) => line.trim() === said);
}

type Secrets =
  | { readonly kind: "listed"; readonly names: ReadonlySet<string> }
  | { readonly kind: "no_worker" }
  | { readonly kind: "failed"; readonly out: string };

/**
 * The names of the Worker's secrets, which also says whether the Worker
 * exists: the platform answers a list for a Worker it does not have with its
 * error 10007, which Wrangler takes and says in a sentence of its own that
 * names the Worker, read by `isNoWorker`. The list is asked before anything is
 * kept, so its settings go to a folder of their own, removed after, and the
 * list is read from standard output alone, where a warning Wrangler prints on
 * its error stream cannot come before it.
 */
async function listSecrets({
  io,
  kept,
  shown,
}: {
  readonly io: DeployIo;
  readonly kept: Kept;
  readonly shown: boolean;
}): Promise<Secrets> {
  const scratch = mkdtempSync(join(tmpdir(), "politburo-deploy-"));
  let listed: WranglerRun;
  try {
    const config = writeConfig({ io, folder: scratch, kept });
    listed = await io.wrangler(["secret", "list", "--name", kept.name, "--format", "json", "--config", config], {
      cwd: scratch,
      show: shown,
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  if (listed.code !== 0)
    return isNoWorker(listed.out, kept.name) ? { kind: "no_worker" } : { kind: "failed", out: listed.out };
  let parsed: unknown;
  try {
    parsed = JSON.parse(listed.stdout);
  } catch {
    return { kind: "failed", out: listed.out };
  }
  if (!Array.isArray(parsed)) return { kind: "failed", out: listed.out };
  const names = parsed.flatMap((entry: unknown) =>
    typeof entry === "object" && entry !== null && typeof Reflect.get(entry, "name") === "string"
      ? [String(Reflect.get(entry, "name"))]
      : [],
  );
  passOnWarnings({ io, shown, step: "listing the Worker's secrets", run: listed });
  return { kind: "listed", names: new Set(names) };
}

/** The version the Worker tells its owner, or nothing when it cannot be read. */
async function deployedVersion({
  io,
  address,
  tokenPath,
}: {
  readonly io: DeployIo;
  readonly address: string;
  readonly tokenPath: string;
}): Promise<string | undefined> {
  const token = readFileSync(tokenPath, "utf8").trim();
  // A Worker that never answers is taken as one that does not say, so the run goes on by the version kept.
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), VERSION_WAIT_MS);
  try {
    const answer = await io.fetch(`${address}/`, {
      headers: { authorization: `Owner ${token}` },
      signal: stop.signal,
      redirect: "manual",
    });
    await answer.body?.cancel();
    const version = answer.headers.get("politburo-host-version");
    return version !== null && isReleaseVersion(version) ? version : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** The owner token kept in `path`, made and written there first when there is none. */
function keptToken(io: DeployIo, path: string): string {
  if (existsSync(path)) {
    const token = readFileSync(path, "utf8").trim();
    if (!OWNER_TOKEN.test(token))
      throw new Error(`${path} does not hold an owner token of 32 visible characters or more`);
    return token;
  }
  const token = Buffer.from(io.randomBytes(32)).toString("base64url");
  // `wx`: a file that appeared since the look is never written over, so a token someone kept is never lost.
  writeFileSync(path, `${token}\n`, { mode: 0o600, flag: "wx" });
  chmodSync(path, 0o600);
  return token;
}

function workersDevAddress(out: string): string | undefined {
  return /https:\/\/[a-z0-9.-]+\.workers\.dev\b/.exec(out)?.[0];
}

function leftBehind({
  progress,
  keptPath,
  tokenPath,
}: {
  readonly progress: Progress;
  readonly keptPath: string;
  readonly tokenPath: string;
}): string {
  const is = (held: boolean) => (held ? "is" : "is not");
  return [
    `The deployment's file ${is(progress.file)} kept, at ${keptPath}.`,
    {
      absent: "The Worker is not deployed.",
      earlier: "This package is not deployed: the Worker runs what an earlier deploy put there.",
      deployed: "The Worker is deployed.",
    }[progress.worker],
    `DEPLOYMENT_SECRET ${is(progress.deploymentSecret)} set.`,
    `OWNER_TOKEN ${is(progress.ownerToken)} set${existsSync(tokenPath) ? `, and its token is kept in ${tokenPath}` : ""}.`,
    ...{
      not_given: [],
      unset: ["TELL_WEBHOOK_URL is not set."],
      earlier: [
        "TELL_WEBHOOK_URL is not replaced: the address set before is still in place, and the Worker still uses it.",
      ],
      set: ["TELL_WEBHOOK_URL is set."],
    }[progress.tellWebhook],
    "Run the same command again to finish.",
  ].join(" ");
}

export function configHome(env: NodeJS.ProcessEnv, home: string): string {
  const xdg = env.XDG_CONFIG_HOME;
  return join(xdg !== undefined && isAbsolute(xdg) ? xdg : join(home, ".config"), "politburo");
}
